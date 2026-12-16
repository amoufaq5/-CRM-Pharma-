-- 0093_what_an_agent_can_see_of_its_tenant.sql
--
-- What the CRM's ERP agent can observe about its own tenant's lifecycle, and what the CRM does
-- about it (docs/ADR-0004, "ERP tenant retirement and deletion").
--
-- WHAT WAS BROKEN. 0050 watches for an ERP tenant deletion by reading the deletion's receipt at
-- `GET /v1/platform/tenants/{id}/tombstones` — a platform route, which the ERP refuses to every
-- agent (`agent_person_only`) and which the shipped compose does not mount. ADR-0002 moved the
-- CRM onto an agent key, so on a shipped ERP the CRM could not observe a deletion at all. What it
-- met instead, measured against the ERP's source:
--
--   * a tenant SUSPENDED, ARCHIVED or QUEUED FOR DELETION (`pending_deletion`): every write the
--     relay attempts is refused `403` by the ERP's tenant-status gate, with a body naming the
--     state (`tenantStatus`) — and the relay classified a 403 as `forbidden: the service
--     credential lacks the required role` and DEAD-LETTERED the write, raising an urgent
--     `erp_write_failed` at the rep, once per queued write;
--   * a tenant ERASED: the ERP's Article 17 erasure deletes `meta.agents`, so the agent key
--     stops authenticating — a 401 byte-identical to a revoked or rotated key. The relay retried
--     it as transient until the attempt cap, then dead-lettered every queued write.
--
-- WHAT THE CRM DOES NOW. It records its tenant's STANDING in the ERP here, from evidence the
-- agent can actually obtain, and holds the outbox — rather than killing it — while the ERP will
-- not take writes:
--
--   open            the ERP took a write, or answered the write probe past its tenant gate
--   writes_blocked  the ERP said so, naming the state (suspended / archived / pending_deletion)
--   reads_blocked   the ERP said the tenant is `deleted` and refuses even reads
--   key_refused     the agent key is not accepted (401) and nothing says why
--   presumed_erased the ERP first said `pending_deletion` and then stopped accepting the key —
--                   the sequence an Article 17 erasure produces. PRESUMED, deliberately: a
--                   revocation after a deletion request looks the same from here.
--   unknown         the probe could not get an answer (network, a 5xx, the gate's own 503)
--
-- THE PROBE is a write that writes nothing: `POST /v1/agent/proposals` with an empty body. The
-- ERP's tenant-status gate wraps that route (it wraps every gateway handler but `platform.*`),
-- so a blocked tenant answers `403 tenant_writes_blocked` naming its state, and an open one
-- answers `400 invalid_request` from the handler's body parse, before anything is stored.
--
-- WHAT THIS DOES NOT DO: mark `crm.tenant.status = 'erp_deleted'`. 0050 makes that mark terminal
-- and refuses it without the deletion's tombstone receipt, and an agent cannot read the receipt.
-- `presumed_erased` stops the relay and tells the administrators; stopping the tenant's whole
-- data processing (and settling its queue `abandoned`, 0068) still needs the receipt, which needs
-- an ERP change. ADR-0004 states the change.

CREATE TABLE crm.erp_tenant_standing (
  tenant_id      uuid PRIMARY KEY,
  state          text NOT NULL
                   CHECK (state IN ('open', 'writes_blocked', 'reads_blocked', 'key_refused', 'presumed_erased', 'unknown')),
  -- The ERP's own word for its tenant's state, when the ERP said one (`tenantStatus` on its 403).
  erp_status     text CHECK (erp_status IS NULL
                             OR erp_status IN ('active', 'suspended', 'archived', 'pending_deletion', 'deleted')),
  -- The ERP's refusal code or our classification of what we saw.
  reason         text CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 100),
  detail         text CHECK (detail IS NULL OR length(detail) BETWEEN 1 AND 500),
  -- When the state last CHANGED, which is what "how long has this been going on" reads.
  since          timestamptz NOT NULL DEFAULT now(),
  observed_at    timestamptz NOT NULL DEFAULT now(),
  -- When the probe should next ask. A held tenant is probed more often than an open one,
  -- because a reactivation should release the queue promptly.
  next_probe_at  timestamptz NOT NULL DEFAULT now(),
  -- The state the administrators were last told about, so a flapping probe does not notify on
  -- every tick and a state nobody was told about is visible in a query.
  notified_state text,
  updated_at     timestamptz NOT NULL DEFAULT now(),
  -- Which states a reading of `erp_status` may accompany. A `writes_blocked` names the state that
  -- blocks writes, and `reads_blocked` is the one the ERP calls deleted.
  CONSTRAINT erp_tenant_standing_status_shape CHECK (
    (state <> 'writes_blocked' OR erp_status IN ('suspended', 'archived', 'pending_deletion'))
    AND (state <> 'reads_blocked' OR erp_status = 'deleted')
    -- `presumed_erased` keeps the status the gate last named (the inference rests on it); every
    -- other state was not told one, so carrying a stale one would mislabel the row.
    AND (state IN ('writes_blocked', 'reads_blocked', 'presumed_erased') OR erp_status IS NULL)
  ),
  CONSTRAINT erp_tenant_standing_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

SELECT crm.apply_tenant_isolation('crm.erp_tenant_standing');

COMMENT ON TABLE crm.erp_tenant_standing IS
  'What the CRM''s ERP agent last observed about its own tenant in the ERP (0093): open, writes_blocked (suspended / archived / pending_deletion), reads_blocked (deleted), key_refused, presumed_erased, unknown. The relay holds — does not dead-letter — the outbox while the standing blocks writes.';

-- Whether the relay should leave this tenant's queue alone. One definition, read by the relay and
-- by the API's status route, so the two cannot disagree about what "held" means.
CREATE OR REPLACE FUNCTION crm.erp_standing_holds_writes(p_state text)
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT p_state IN ('writes_blocked', 'reads_blocked', 'key_refused', 'presumed_erased');
$$;

CREATE TABLE crm.erp_tenant_standing_change (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  from_state  text,
  to_state    text NOT NULL,
  erp_status  text,
  reason      text CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 100),
  detail      text CHECK (detail IS NULL OR length(detail) BETWEEN 1 AND 500),
  at          timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT erp_tenant_standing_change_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_erp_tenant_standing_change_at ON crm.erp_tenant_standing_change (tenant_id, at DESC);

SELECT crm.apply_tenant_isolation('crm.erp_tenant_standing_change');

CREATE OR REPLACE FUNCTION crm.erp_tenant_standing_change_append_only()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'crm.erp_tenant_standing_change is append-only: % is refused', TG_OP
    USING ERRCODE = 'check_violation';
END
$$;
CREATE TRIGGER erp_tenant_standing_change_append_only
  BEFORE UPDATE OR DELETE ON crm.erp_tenant_standing_change
  FOR EACH ROW EXECUTE FUNCTION crm.erp_tenant_standing_change_append_only();

-- Records one observation; logs a change of state. Returns the previous state (NULL on the first
-- observation) and whether the state changed, so the caller decides whom to tell in the same
-- transaction.
--
-- `presumed_erased` is derived HERE, not by the caller: a `key_refused` arriving while the last
-- word from the ERP was `pending_deletion` becomes `presumed_erased`, and it stays that until the
-- key is accepted again. Kept in the database because the inference depends on the previous row,
-- and two schedulers reading that row separately could each derive a different answer.
CREATE OR REPLACE FUNCTION crm.record_erp_standing(
  p_tenant uuid, p_state text, p_erp_status text, p_reason text, p_detail text, p_next_probe_at timestamptz
) RETURNS TABLE (previous_state text, current_state text, changed boolean, notified_state text)
LANGUAGE plpgsql AS $$
#variable_conflict use_column
DECLARE
  prev crm.erp_tenant_standing%ROWTYPE;
  effective text := p_state;
  effective_status text := p_erp_status;
BEGIN
  SELECT * INTO prev FROM crm.erp_tenant_standing WHERE tenant_id = p_tenant FOR UPDATE;
  IF FOUND AND p_state = 'key_refused'
     AND (prev.state = 'presumed_erased' OR prev.erp_status = 'pending_deletion' OR prev.erp_status = 'deleted') THEN
    effective := 'presumed_erased';
    effective_status := prev.erp_status;
  END IF;
  -- An `unknown` reading is not news about the tenant: it keeps the last real state and only
  -- moves the probe time, so a network blip cannot release a held queue or notify anybody.
  IF FOUND AND p_state = 'unknown' THEN
    UPDATE crm.erp_tenant_standing
       SET observed_at = now(), next_probe_at = p_next_probe_at,
           detail = coalesce(left(p_detail, 500), detail), updated_at = now()
     WHERE tenant_id = p_tenant;
    RETURN QUERY SELECT prev.state, prev.state, false, prev.notified_state;
    RETURN;
  END IF;

  IF NOT FOUND THEN
    INSERT INTO crm.erp_tenant_standing
      (tenant_id, state, erp_status, reason, detail, since, observed_at, next_probe_at)
    VALUES (p_tenant, effective, effective_status, left(p_reason, 100), left(p_detail, 500), now(), now(), p_next_probe_at);
    INSERT INTO crm.erp_tenant_standing_change (tenant_id, from_state, to_state, erp_status, reason, detail)
    VALUES (p_tenant, NULL, effective, effective_status, left(p_reason, 100), left(p_detail, 500));
    RETURN QUERY SELECT NULL::text, effective, true, NULL::text;
    RETURN;
  END IF;

  UPDATE crm.erp_tenant_standing
     SET state = effective, erp_status = effective_status,
         reason = left(p_reason, 100), detail = left(p_detail, 500),
         since = CASE WHEN prev.state = effective AND prev.erp_status IS NOT DISTINCT FROM effective_status
                      THEN since ELSE now() END,
         observed_at = now(), next_probe_at = p_next_probe_at, updated_at = now()
   WHERE tenant_id = p_tenant;
  IF prev.state <> effective OR prev.erp_status IS DISTINCT FROM effective_status THEN
    INSERT INTO crm.erp_tenant_standing_change (tenant_id, from_state, to_state, erp_status, reason, detail)
    VALUES (p_tenant, prev.state, effective, effective_status, left(p_reason, 100), left(p_detail, 500));
    RETURN QUERY SELECT prev.state, effective, true, prev.notified_state;
  ELSE
    RETURN QUERY SELECT prev.state, effective, false, prev.notified_state;
  END IF;
END
$$;

-- Both logs ERASE with the tenant: they describe the CRM's connection to a tenant that no longer
-- exists, and nothing is retained against them.
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('erp_tenant_standing', 'erase', NULL, NULL, NULL, NULL, 'crm:0093', now()),
       ('erp_tenant_standing_change', 'erase', NULL, NULL, NULL, NULL, 'crm:0093', now())
ON CONFLICT (table_name) DO NOTHING;

-- ---------------------------------------------------------------------------
-- The signal. Added to whatever `crm.notification_kinds()` already returns rather than restating
-- the list: six slices of work land migrations in parallel, and a restated list written by one of
-- them would silently drop a kind another added in a lower-numbered file.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  kinds text[];
BEGIN
  SELECT array_agg(k ORDER BY ord) INTO kinds
    FROM (SELECT k, min(ord) AS ord
            FROM unnest(crm.notification_kinds() || ARRAY['erp_tenant_standing_changed']) WITH ORDINALITY AS u(k, ord)
           GROUP BY k) d;
  EXECUTE format(
    'CREATE OR REPLACE FUNCTION crm.notification_kinds() RETURNS text[] LANGUAGE sql IMMUTABLE AS $f$ SELECT %L::text[] $f$',
    kinds);
END
$$;
