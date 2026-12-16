-- A phone is a destination, and a push is a delivery to it (docs/ADR-0006).
--
-- The field app is packaged for iOS and Android. A rep's phone should buzz when something lands
-- in their inbox — a transfer waiting to be accepted, a write the ERP refused — without the rep
-- having to open the app to find out. Two tables carry that, and a trigger joins them to the
-- one place every signal already passes through.
--
-- `crm.push_device` IS A REGISTRATION, NOT A CONFIGURATION. It is the app telling the server
-- "this rep, on this installation, can be reached at this FCM token". The rep registers their
-- own device after signing in and revokes it on signing out; nobody chooses it on their behalf,
-- which is why it is not under 0061's attribution (an administrator setting it would be the
-- odd case, and there is no route for that). What it does need, and gets, is a record of HOW a
-- registration ended: `revoked_reason` says whether the rep signed out, the token rotated,
-- another rep signed in on the same phone, or FCM told us the token is dead.
--
-- ONE ACTIVE ROW PER TOKEN, per tenant. A shared phone is ordinary in a field force — a
-- territory's spare handset passes between reps — and FCM issues the token to the INSTALLATION,
-- not to the person. When rep B signs in on the phone rep A used, B's registration takes the
-- token and A's row is revoked as `reassigned`; without that, A's signals would keep arriving
-- on a phone A no longer holds. The partial unique index below is what makes "the token is
-- B's now" a fact the database guarantees rather than a step the route must not forget.
--
-- `crm.push_delivery` IS ONE PUSH TO ONE DEVICE. Not `crm.notification_delivery`, and the
-- reason is the shape of the thing: that table pairs a signal with a tenant-configured
-- ENDPOINT (a webhook, a mailbox), its channel set is a CHECK four migrations have tuned, and
-- its retention rules are 0046's. A push is per DEVICE, there are as many as the rep has
-- phones, and it is only worth anything while it is still news — so it expires after a day
-- rather than being held as evidence for months. The sender behind it is still a
-- `ChannelSender` (@crm/notify's seam); only the queue is its own.
--
-- THE PUSH CARRIES NO CONTENT, and the table is shaped so it cannot. There is no subject, no
-- body, no payload column: the delivery holds the notification's id and its KIND, and the
-- sender maps the kind to a short fixed title in the device's language. A push travels through
-- Google's and Apple's servers and is shown on a lock screen; a subject line such as "Dr Salem
-- has not signed for lot L-221" is an HCP's name and a regulated movement on somebody's
-- lock screen. The app opens the notification by id over the authenticated API instead.
--
-- NO FOREIGN KEY TO `crm.notification`, deliberately, for 0046's and 0072's reasons: that table
-- has no `(tenant_id, id)` key any more (0072 dropped it as unreferenced), and a push queued for
-- a notification that is then pruned or erased should be SKIPPED rather than block the prune.
-- The dispatcher checks the notification is still there, and still unread, before sending.

-- ---------------------------------------------------------------------------
-- 1. Where a rep can be reached.
-- ---------------------------------------------------------------------------
CREATE TABLE crm.push_device (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL,
  rep_profile_id   uuid NOT NULL,

  -- Minted by the app on first launch and kept on the device, so a re-registration after a
  -- token refresh is recognised as the same installation rather than a second phone. Shaped
  -- like the device-minted ids elsewhere: no spaces, no punctuation a log line would mangle.
  installation_id  text NOT NULL CHECK (installation_id ~ '^[A-Za-z0-9_-]{8,64}$'),

  platform         text NOT NULL CHECK (platform IN ('android', 'ios')),

  -- The FCM registration token. FCM documents no maximum; observed tokens are ~160
  -- characters. 4096 is a ceiling against garbage, not a prediction.
  token            text NOT NULL CHECK (length(token) BETWEEN 20 AND 4096 AND token !~ '[[:space:]]'),

  -- The language the push title is written in. The server does not otherwise know which
  -- language a rep reads, and a title in the wrong script is a title nobody reads.
  locale           text NOT NULL DEFAULT 'en' CHECK (locale IN ('en', 'ar')),

  app_version      text CHECK (app_version IS NULL OR length(app_version) BETWEEN 1 AND 40),

  registered_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at     timestamptz NOT NULL DEFAULT now(),
  last_push_at     timestamptz,

  revoked_at       timestamptz,
  revoked_reason   text CHECK (revoked_reason IN
                     ('signed_out', 'token_rotated', 'reassigned', 'unregistered', 'rejected')),
  CONSTRAINT push_device_revocation_pairs
    CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)),

  -- Referenced compositely by `crm.push_delivery`, 0035's rule.
  CONSTRAINT push_device_tenant_id_id_key UNIQUE (tenant_id, id),

  -- CASCADE, like `crm.rep_notify_address` (0065): this is a current fact about a person, not
  -- an audit record, and a rep who is removed has no phone to reach.
  CONSTRAINT push_device_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE CASCADE,

  -- Every tenant-scoped table references the registry, RESTRICT (0075): a device for a tenant
  -- the registry has never heard of would be unscanned, unserved and unerasable.
  CONSTRAINT push_device_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

-- One live registration per token: see the header on shared phones.
CREATE UNIQUE INDEX uq_push_device_live_token
  ON crm.push_device (tenant_id, token) WHERE revoked_at IS NULL;

-- One live registration per (rep, installation): a refreshed token replaces the old one.
CREATE UNIQUE INDEX uq_push_device_live_installation
  ON crm.push_device (tenant_id, rep_profile_id, installation_id) WHERE revoked_at IS NULL;

SELECT crm.apply_tenant_isolation('crm.push_device');

COMMENT ON TABLE crm.push_device IS
  'A rep''s phone, as an FCM registration token they registered themselves after signing in (docs/ADR-0006). One live row per token and per (rep, installation); revoked rather than deleted, with the reason.';

-- ---------------------------------------------------------------------------
-- 2. One push to one device.
-- ---------------------------------------------------------------------------
CREATE TABLE crm.push_delivery (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL,
  -- Insert order, for the reason 0046 gives on `crm.notification_delivery.seq`: a fan-out
  -- writes many rows in one transaction and `now()` ties them all.
  seq              bigint GENERATED ALWAYS AS IDENTITY,

  notification_id  uuid NOT NULL,
  device_id        uuid NOT NULL,

  -- The notification's kind, copied: it is what the title is chosen by, and all the push may
  -- carry. Shape only, not 0029's list — that CHECK is the notification table's to maintain.
  kind             text NOT NULL CHECK (kind ~ '^[a-z][a-z0-9_]{2,62}$'),

  state            text NOT NULL DEFAULT 'pending'
                     CHECK (state IN ('pending', 'in_flight', 'delivered', 'dead', 'expired', 'skipped')),
  attempts         integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  created_at       timestamptz NOT NULL DEFAULT now(),
  settled_at       timestamptz,
  last_status      integer,
  last_error       text CHECK (last_error IS NULL OR length(last_error) <= 2000),

  CONSTRAINT push_delivery_settled_pairs
    CHECK ((state IN ('pending', 'in_flight')) = (settled_at IS NULL)),

  CONSTRAINT push_delivery_once UNIQUE (tenant_id, notification_id, device_id),

  CONSTRAINT push_delivery_device_id_fkey
    FOREIGN KEY (tenant_id, device_id) REFERENCES crm.push_device (tenant_id, id) ON DELETE CASCADE,

  -- 0075's rule, as on `crm.push_device`.
  CONSTRAINT push_delivery_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_push_delivery_due
  ON crm.push_delivery (tenant_id, next_attempt_at, seq) WHERE state IN ('pending', 'in_flight');
CREATE INDEX idx_push_delivery_device ON crm.push_delivery (tenant_id, device_id);

SELECT crm.apply_tenant_isolation('crm.push_delivery');

COMMENT ON TABLE crm.push_delivery IS
  'One push of one notification to one registered device (docs/ADR-0006). Holds the notification id and kind and nothing else from it — a push is shown on a lock screen. Expires after a day; settled rows are pruned after a week.';

-- ---------------------------------------------------------------------------
-- 3. Every signal also goes to the recipient's phones.
-- ---------------------------------------------------------------------------
/**
 * Queues a push for each of the recipient's live devices, in the transaction that raised the
 * notification.
 *
 * A trigger rather than a line in `raiseNotification`, because "a notification that reached the
 * inbox also reaches the phone" is a property of the inbox row, not of one code path that
 * writes it: every raise — a route, a sweep, the approvals catch-up — inserts here, and none of
 * them should be able to forget. In the same transaction for 0021's reason: no state where a
 * signal exists and its push does not, nor a push for a signal that rolled back.
 *
 * Runs under the caller's tenant context and RLS, so it can only ever see this tenant's devices.
 */
CREATE OR REPLACE FUNCTION crm.push_fan_out()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO crm.push_delivery (tenant_id, notification_id, device_id, kind)
  SELECT NEW.tenant_id, NEW.id, d.id, NEW.kind
    FROM crm.push_device d
   WHERE d.tenant_id = NEW.tenant_id
     AND d.rep_profile_id = NEW.recipient_rep_profile_id
     AND d.revoked_at IS NULL
  ON CONFLICT (tenant_id, notification_id, device_id) DO NOTHING;
  RETURN NULL;
END
$$;

CREATE TRIGGER notification_push_fan_out
  AFTER INSERT ON crm.notification
  FOR EACH ROW EXECUTE FUNCTION crm.push_fan_out();

-- ---------------------------------------------------------------------------
-- 4. What a tenant erasure does with them.
-- ---------------------------------------------------------------------------
-- Both erased: a registration is a current fact about a person, and a queued push is
-- transient by design. Neither is a record anybody is obliged to keep.
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('push_device', 'erase', NULL, NULL, NULL, NULL, 'crm:0090', now()),
       ('push_delivery', 'erase', NULL, NULL, NULL, NULL, 'crm:0090', now())
ON CONFLICT (table_name) DO NOTHING;
