-- 0100_a_rep_signs_in_to_the_crm.sql
--
-- The CRM's own sign-in (docs/ADR-0007). Until this migration a rep reached the CRM only
-- through one external OpenID Connect provider configured for the whole deployment, and the
-- API never saw a credential. The owner decided the CRM has its own login, separate from the
-- ERP (a rep never gets ERP access), used mainly from a phone app that stays signed in.
--
-- Seven things, all tenant-scoped and under RLS except the one column on the registry:
--
--   crm.tenant.sign_in_code   the company code a rep types on the sign-in screen
--   crm.sign_in_policy        which ways in a tenant allows, its SSO settings and the
--                             redirect URIs a phone app may be handed a code at
--   crm.rep_login             the sign-in email, the password hash, the lockout counter
--   crm.rep_session           one row per signed-in device: the unit a sign-out revokes
--   crm.rep_refresh_token     every refresh token ever issued, hashed, for reuse detection
--   crm.sign_in_ticket        one-shot secrets: first-password setup, reset links, WebAuthn
--                             challenges, SSO state and the code handed to the app
--   crm.sign_in_event         the activity an administrator reads
--
-- WHY THE COMPANY CODE IS ON THE REGISTRY. A sign-in arrives with no tenant context and no
-- token, so the first thing it has to do is find the tenant — before it can set
-- `app.current_tenant_id`, which every other table needs. The registry is the one table that
-- is readable without a tenant context (0009), and a company code is the same KIND of fact as
-- `display_name`, which every tenant's connection can already see: a label for the tenant,
-- not anything belonging to a person. `schema.contract.test.ts` allow-lists it by name.
--
-- WHAT NEVER LIVES HERE: a password, a refresh token, a ticket secret, an SSO client secret.
-- Passwords are scrypt hashes keyed with a pepper the database does not hold; tokens and
-- tickets are SHA-256 digests of 256-bit random values, so a read of these tables yields
-- nothing that can be presented; and the SSO secret is the NAME of an environment variable
-- of the API process, under a prefix the CHECK pins so an administrator cannot point it at
-- `PGPASSWORD` and have it sent to an identity provider they control.

-- ---------------------------------------------------------------------------------------------
-- 1. The company code
-- ---------------------------------------------------------------------------------------------

ALTER TABLE crm.tenant
  ADD COLUMN sign_in_code text
    CHECK (sign_in_code IS NULL OR sign_in_code ~ '^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$');

-- A partial unique index rather than a constraint: most tenants of a deployment that signs in
-- through one IdP will never set one, and NULLs are not codes.
CREATE UNIQUE INDEX uq_tenant_sign_in_code ON crm.tenant (sign_in_code) WHERE sign_in_code IS NOT NULL;

-- ---------------------------------------------------------------------------------------------
-- 2. The policy: which ways in, and the SSO settings
-- ---------------------------------------------------------------------------------------------

CREATE TABLE crm.sign_in_policy (
  tenant_id              uuid PRIMARY KEY REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,

  allow_password         boolean NOT NULL DEFAULT true,
  allow_passkey          boolean NOT NULL DEFAULT true,
  allow_sso              boolean NOT NULL DEFAULT false,

  -- The tenant's own identity provider (Microsoft Entra, Google Workspace, Okta…). The CRM is
  -- a CONFIDENTIAL client of it: the API exchanges the code server-side with the secret, and
  -- the phone app never holds either.
  -- Lengths are checked with length(), never as a regex count: Postgres refuses a repetition
  -- bound over 255 when a row is WRITTEN, not when the constraint is created.
  sso_issuer             text CHECK (sso_issuer IS NULL OR (sso_issuer ~ '^https?://[^\s]+$' AND length(sso_issuer) BETWEEN 10 AND 508)),
  sso_client_id          text CHECK (sso_client_id IS NULL OR length(sso_client_id) BETWEEN 1 AND 300),
  -- The NAME of the API's environment variable holding the client secret, never the secret.
  -- The prefix is the security property: see the header.
  sso_client_secret_env  text CHECK (sso_client_secret_env IS NULL
                                     OR sso_client_secret_env ~ '^CRM_SSO_SECRET_[A-Z0-9_]{1,60}$'),
  sso_scopes             text NOT NULL DEFAULT 'openid email profile'
                           CHECK (sso_scopes ~ '(^| )openid( |$)' AND length(sso_scopes) <= 300),
  sso_display_name       text CHECK (sso_display_name IS NULL OR length(sso_display_name) BETWEEN 1 AND 80),

  -- Where the CRM may send the code it mints after an SSO sign-in. Exact strings, compared
  -- whole: a prefix match is how an open redirector is built. Validated by the API on write
  -- (https, a loopback http for development, or a private-use scheme for a phone app).
  app_redirect_uris      text[] NOT NULL DEFAULT '{}'
                           CHECK (cardinality(app_redirect_uris) <= 20),

  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),

  -- A tenant needs SOME way in that does not depend on another: a passkey is registered after
  -- a password or SSO sign-in, so passkey-only would be a tenant nobody new can ever join.
  CONSTRAINT sign_in_policy_has_a_primary_way_in CHECK (allow_password OR allow_sso),
  CONSTRAINT sign_in_policy_sso_is_configured CHECK (
    NOT allow_sso OR (sso_issuer IS NOT NULL AND sso_client_id IS NOT NULL AND sso_client_secret_env IS NOT NULL)
  )
);

SELECT crm.apply_tenant_isolation('crm.sign_in_policy');
-- Who turned SSO on, or password off, is a question somebody will ask; 0061 answers it.
SELECT crm.require_config_attribution('crm.sign_in_policy');

-- ---------------------------------------------------------------------------------------------
-- 3. The login: one per rep who signs in with the CRM's own credentials or links an SSO account
-- ---------------------------------------------------------------------------------------------

CREATE TABLE crm.rep_login (
  tenant_id              uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  rep_profile_id         uuid NOT NULL,

  -- The sign-in identifier, lower-cased. NOT `rep_profile.work_email_hint`, which 0003 forbids
  -- being load-bearing; and NOT how an SSO identity is matched after its first sign-in (0102
  -- matches on the provider's subject, because an email can be reassigned to another person).
  email                  text NOT NULL CHECK (email = lower(email) AND email ~ '^[^\s@]{1,64}@[^\s@]{1,190}$'),

  -- `scrypt$N$r$p$[kV$]salt$hash`, CrossEngin's encoding. NULL means no password: an SSO-only
  -- rep, or one whose administrator has not issued a first password yet.
  password_hash          text CHECK (password_hash IS NULL
                                     OR password_hash ~ '^scrypt\$[0-9]{1,8}\$[0-9]{1,8}\$[0-9]{1,8}\$(k[1-9][0-9]{0,3}\$)?[0-9a-f]{32}\$[0-9a-f]{128}$'),
  password_set_at        timestamptz,
  -- Set when an administrator issued the password: the rep must choose their own before the
  -- CRM mints a session. A temporary password the administrator has seen is not a secret.
  must_change_password   boolean NOT NULL DEFAULT false,

  failed_attempts        integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  locked_until           timestamptz,

  -- An administrator's permission for this rep's NEXT SSO sign-in to link a company account by
  -- verified email. Cleared when it is used, and it expires.
  sso_link_until         timestamptz,

  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (tenant_id, rep_profile_id),
  CONSTRAINT rep_login_email_unique UNIQUE (tenant_id, email),
  CONSTRAINT rep_login_password_pairs CHECK ((password_hash IS NULL) = (password_set_at IS NULL)),
  CONSTRAINT rep_login_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE CASCADE
);

SELECT crm.apply_tenant_isolation('crm.rep_login');

-- ---------------------------------------------------------------------------------------------
-- 4. Sessions and refresh tokens
-- ---------------------------------------------------------------------------------------------

CREATE TABLE crm.rep_session (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  rep_profile_id     uuid NOT NULL,

  method             text NOT NULL CHECK (method IN ('password', 'passkey', 'sso')),
  -- When the person last PROVED who they are. A refresh does not move it, so a route that
  -- wants a recent sign-in (registering a passkey) can ask.
  authenticated_at   timestamptz NOT NULL DEFAULT now(),
  created_at         timestamptz NOT NULL DEFAULT now(),
  last_used_at       timestamptz NOT NULL DEFAULT now(),
  -- Sliding (moved on every refresh) and absolute. A phone that is used every week stays
  -- signed in until the absolute limit; one left in a drawer for a month does not.
  idle_expires_at    timestamptz NOT NULL,
  expires_at         timestamptz NOT NULL,

  revoked_at         timestamptz,
  revoked_reason     text CHECK (revoked_reason IS NULL OR revoked_reason IN
                       ('sign_out', 'password_changed', 'password_reset', 'rep_disabled',
                        'refresh_token_reused', 'admin_revoked')),

  device_label       text CHECK (device_label IS NULL OR length(device_label) BETWEEN 1 AND 120),

  CONSTRAINT rep_session_revocation_pairs CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)),
  CONSTRAINT rep_session_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT rep_session_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_rep_session_rep ON crm.rep_session (tenant_id, rep_profile_id) WHERE revoked_at IS NULL;

SELECT crm.apply_tenant_isolation('crm.rep_session');

CREATE TABLE crm.rep_refresh_token (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  session_id    uuid NOT NULL,
  -- SHA-256 of the token. Kept after use: a SECOND presentation of a used token is the theft
  -- signal (OAuth 2.0 Security BCP §4.14), and recognising it needs the old digests.
  token_hash    bytea NOT NULL CHECK (octet_length(token_hash) = 32),
  issued_at     timestamptz NOT NULL DEFAULT now(),
  used_at       timestamptz,

  CONSTRAINT rep_refresh_token_hash_unique UNIQUE (tenant_id, token_hash),
  CONSTRAINT rep_refresh_token_session_id_fkey
    FOREIGN KEY (tenant_id, session_id) REFERENCES crm.rep_session (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_rep_refresh_token_session ON crm.rep_refresh_token (tenant_id, session_id);

SELECT crm.apply_tenant_isolation('crm.rep_refresh_token');

-- ---------------------------------------------------------------------------------------------
-- 5. One-shot tickets
-- ---------------------------------------------------------------------------------------------

CREATE TABLE crm.sign_in_ticket (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  purpose          text NOT NULL CHECK (purpose IN
                     ('password_setup', 'password_reset', 'webauthn_register', 'webauthn_authenticate',
                      'sso_pending', 'sso_code')),
  -- SHA-256 of the presented secret (or of the WebAuthn challenge), the lookup key.
  secret_hash      bytea NOT NULL CHECK (octet_length(secret_hash) = 32),
  rep_profile_id   uuid,
  -- Purpose-specific and short-lived: an SSO round trip's app redirect URI, the app's PKCE
  -- challenge, the OIDC nonce and the server's own PKCE verifier for its leg to the identity
  -- provider. Nothing here signs anybody in: the verifier is useless without the provider's
  -- one-time code AND the client secret, which lives only in the API's environment. The secret
  -- that IS presented back to the CRM is hashed above.
  detail           jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  expires_at       timestamptz NOT NULL,
  consumed_at      timestamptz,

  CONSTRAINT sign_in_ticket_secret_unique UNIQUE (tenant_id, secret_hash),
  CONSTRAINT sign_in_ticket_lifetime CHECK (expires_at > created_at AND expires_at <= created_at + interval '7 days'),
  CONSTRAINT sign_in_ticket_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_sign_in_ticket_expiry ON crm.sign_in_ticket (tenant_id, expires_at);

SELECT crm.apply_tenant_isolation('crm.sign_in_ticket');

-- ---------------------------------------------------------------------------------------------
-- 6. Sign-in activity
-- ---------------------------------------------------------------------------------------------

CREATE TABLE crm.sign_in_event (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  -- NULL for an attempt at an account that does not exist: the attempt is still activity, and
  -- what was typed is deliberately not recorded (a password typed into the email box is the
  -- usual reason an unknown "email" looks the way it does).
  rep_profile_id   uuid,
  method           text NOT NULL CHECK (method IN ('password', 'passkey', 'sso', 'refresh', 'admin')),
  outcome          text NOT NULL CHECK (outcome IN
                     ('signed_in', 'failed', 'locked', 'password_change_required', 'password_changed',
                      'password_issued', 'signed_out', 'refresh_reused', 'disabled', 'enabled',
                      'passkey_added', 'passkey_removed', 'sso_linked', 'sso_unlinked', 'sso_link_opened',
                      'reset_requested', 'refused')),
  -- A short machine-readable reason, never free text from the request.
  reason           text CHECK (reason IS NULL OR reason ~ '^[a-z_]{1,60}$'),
  actor_rep_profile_id uuid,
  at               timestamptz NOT NULL DEFAULT clock_timestamp(),

  CONSTRAINT sign_in_event_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT sign_in_event_actor_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, actor_rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_sign_in_event_recent ON crm.sign_in_event (tenant_id, at DESC);
CREATE INDEX idx_sign_in_event_rep ON crm.sign_in_event (tenant_id, rep_profile_id, at DESC);

SELECT crm.apply_tenant_isolation('crm.sign_in_event');

CREATE OR REPLACE FUNCTION crm.sign_in_event_append_only()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- UPDATE only. DELETE is left to the CASCADE above and to the erasure: a rep profile is never
  -- deleted in operation (departure is a status), so the only deletions are the erasure's and a
  -- test fixture's, and refusing them would make both impossible.
  RAISE EXCEPTION 'crm.sign_in_event is append-only (attempted %)', TG_OP
    USING ERRCODE = 'restrict_violation';
END
$$;

CREATE TRIGGER sign_in_event_append_only
  BEFORE UPDATE ON crm.sign_in_event
  FOR EACH ROW EXECUTE FUNCTION crm.sign_in_event_append_only();

-- ---------------------------------------------------------------------------------------------
-- 7. The retention register (0051): every one of these is the tenant's, and goes with it.
-- ---------------------------------------------------------------------------------------------

INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES
  ('sign_in_policy',     'erase', NULL, NULL, NULL, NULL, 'crm:0100', now()),
  ('rep_login',          'erase', NULL, NULL, NULL, NULL, 'crm:0100', now()),
  ('rep_session',        'erase', NULL, NULL, NULL, NULL, 'crm:0100', now()),
  ('rep_refresh_token',  'erase', NULL, NULL, NULL, NULL, 'crm:0100', now()),
  ('sign_in_ticket',     'erase', NULL, NULL, NULL, NULL, 'crm:0100', now()),
  ('sign_in_event',      'erase', NULL, NULL, NULL, NULL, 'crm:0100', now())
ON CONFLICT (table_name) DO NOTHING;
