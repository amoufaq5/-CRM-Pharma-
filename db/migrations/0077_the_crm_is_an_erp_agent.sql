-- 0077_the_crm_is_an_erp_agent.sql
--
-- The CRM reaches the ERP as an ERP AGENT, one per tenant (docs/ADR-0002).
--
-- WHAT WAS BROKEN. 0014 built the CRM's ERP credential on one premise: the ERP is pointed at
-- the CRM's JWKS with `--jwks-url` and verifies the Ed25519 service tokens the scheduler
-- mints. The ERP the owner actually ships runs `--credential-login` (its own Ed25519 session
-- key, its own login page), and its CLI REFUSES `--jwks-url` beside it — "--credential-login
-- and --jwks-url are mutually exclusive" (apps/operate-server/src/cli.ts). So against a
-- shipped ERP there was no configuration in which the CRM could authenticate at all.
--
-- What the shipped ERP offers an automated caller instead is an agent (CrossEngin ADR-0501,
-- ADR-0502): an identity an ERP administrator creates per tenant, with its own roles, whose
-- token `cea_<tenant>_<agent>_<secret>` is sent as `x-api-key`. The ERP decides what it may
-- do alone; every record and audit row names it; a person in the ERP approves what it may
-- not do alone.
--
-- WHAT THIS MIGRATION RECORDS, and what it deliberately does not.
--
--   credential  which of the two credentials this tenant's ERP calls carry. A COLUMN rather
--               than a process-wide switch because a deployment moving tenants one at a time
--               holds both at once, and a guess per tenant is exactly the defect 0014's header
--               argued against for roles.
--   agent_id    the ERP agent the tenant's key must belong to. PINNED here so a key for a
--               different agent of the same tenant — an `erp_admin` agent somebody made for a
--               script, say — is refused by the CRM rather than silently used: replacing the
--               CRM's ERP identity is then a reviewed row change, not a secret swap.
--
-- NOT the key itself. The secret comes from the environment (`ERP_AGENT_KEYS` or
-- `ERP_AGENT_KEYS_FILE`), the same rule `crm.notification_endpoint.secret_env` follows for
-- webhook secrets and 0014 follows for the signing key: nothing secret in the database. The
-- key names its own tenant and agent, so no per-tenant variable name has to be stored either.
--
-- THE DEFAULT IS THE AGENT, for new rows. Existing rows are back-filled `service_token`,
-- because that is what they were configured as, and flipping a working tenant's credential
-- in a migration would take it offline until somebody noticed. A NEW row with no
-- `credential` named is an agent row — and, because the CHECK below requires `agent_id` for
-- one, an old-style `INSERT (tenant_id, erp_role)` is refused loudly rather than becoming a
-- half-configured agent.
--
-- WHY NO CHECK REFUSES `erp_admin`, although the CRM refuses to act as it. A `NOT VALID`
-- CHECK still applies to every UPDATE of an existing row, so a tenant already holding
-- `erp_admin` could not even be DISABLED (`SET enabled = false`) until its role was changed
-- — the guard would block the emergency stop. The refusal lives at mint time instead
-- (`ServiceCredential`, and the agent self-check in `@crm/acl`), where it bites on the next
-- token and leaves every row editable.

ALTER TABLE crm.erp_service_principal
  ADD COLUMN credential text NOT NULL DEFAULT 'service_token'
    CHECK (credential IN ('agent_key', 'service_token')),
  ADD COLUMN agent_id uuid;

-- Existing rows now say `service_token`; every row written from here on defaults to the agent.
ALTER TABLE crm.erp_service_principal ALTER COLUMN credential SET DEFAULT 'agent_key';

-- An agent row has no CRM-chosen role: the agent's roles live in the ERP, set by the ERP
-- administrator who created it, and a column here claiming one would be a second answer to a
-- question only the ERP can answer.
ALTER TABLE crm.erp_service_principal ALTER COLUMN erp_role DROP NOT NULL;

ALTER TABLE crm.erp_service_principal
  ADD CONSTRAINT erp_service_principal_credential_shape CHECK (
    (credential = 'agent_key' AND agent_id IS NOT NULL AND erp_role IS NULL AND subject IS NULL)
    OR (credential = 'service_token' AND erp_role IS NOT NULL AND agent_id IS NULL)
  );

COMMENT ON COLUMN crm.erp_service_principal.credential IS
  'Which credential this tenant''s ERP calls carry: agent_key (an ERP agent token from ERP_AGENT_KEYS, the default) or service_token (the CRM-minted Ed25519 JWT, for an ERP that trusts the CRM''s JWKS). See docs/ADR-0002.';
COMMENT ON COLUMN crm.erp_service_principal.agent_id IS
  'The ERP agent (meta.agents.id) whose key this tenant must use. A key naming any other agent is refused by the CRM.';

-- ===========================================================================
-- A DELIVERY A PERSON APPROVED (0076's vocabulary, one value wider)
-- ===========================================================================
--
-- An agent may not perform every write alone: a `transition` always needs a person, and a
-- `create` or `update` does unless the ERP administrator granted it. The relay files the exact
-- refused request as an agent proposal, and when a person in the ERP approves it the ERP runs
-- it AS THAT PERSON. The row is then delivered — and by a mechanism none of 0076's values
-- names: not this attempt's 2xx, not a read-back, not a conflict. `person_approved` says so,
-- so `SELECT settled_by, count(*)` keeps answering "how did this land" truthfully.
ALTER TABLE crm.outbox DROP CONSTRAINT outbox_settled_by_vocabulary;
ALTER TABLE crm.outbox
  ADD CONSTRAINT outbox_settled_by_vocabulary
    CHECK (settled_by IS NULL
           OR settled_by = ANY (ARRAY['accepted', 'read_back', 'conflict_status',
                                      'duplicate_key_text', 'unrecorded', 'person_approved']));
