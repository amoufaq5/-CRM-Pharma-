-- 0092_a_second_agent_key_before_the_first_is_retired.sql
--
-- Rotating the CRM's ERP agent key WITHOUT a window in which every ERP write fails
-- (docs/ADR-0008, "Agent key rotation with overlap").
--
-- WHAT WAS BROKEN. ADR-0002 recorded it as open: rotating an agent's token in the ERP
-- (`POST /v1/admin/agents/{id}/rotate-token`) replaces the token's digest in the same statement,
-- so the old token stops authenticating at once — the ERP has no dual-key window for an agent.
-- The CRM held exactly one key per tenant (a second was a boot refusal), so a rotation was two
-- steps on two systems with a gap between them: rotate in the ERP, then edit the CRM's key file
-- and restart the scheduler. Every relay attempt in that gap was a 401, retried as transient and,
-- if the gap outlasted the backoff, dead-lettered — with an urgent `erp_write_failed` raised at
-- the rep whose visit or disposal it was.
--
-- THE OVERLAP, which the ERP CAN give: two AGENTS. An ERP administrator creates a second agent
-- with the same roles; both are live at once, each with its own token. The CRM holds both keys
-- (current and next), proves the next one is the identity the CRM expects BEFORE anything is
-- written with it, then switches. Only after the CRM has confirmed it is acting as the new agent
-- does the ERP administrator revoke the old one. At no instant is the key in use a revoked one.
--
-- WHAT THIS MIGRATION RECORDS:
--
--   next_agent_id        the agent a rotation is moving to. Staged by an operator or an
--                        administrator; the scheduler looks for its key and verifies it.
--   next_verified_at     when the scheduler last confirmed `GET /v1/agent/self` with the next key
--   next_verified_roles  answered for exactly that agent, holding none of the refused roles —
--                        and what roles it answered with, so whoever switches can compare.
--   next_refusal         why the last verification failed (no key loaded, a 401, an administrator
--                        role, a different agent answering). Never the key.
--   previous_agent_id    who the CRM was before the last switch — the agent the ERP administrator
--   switched_at          is about to revoke.
--   current_confirmed_at when the scheduler last confirmed the CURRENT agent on the wire. NULL
--                        right after a switch: that is what "do not revoke the old one yet" looks
--                        like in a query.
--
-- AND WHAT IT DOES NOT. The keys stay in the environment (ERP_AGENT_KEYS / _FILE), as 0077
-- decided: nothing secret in the database. A rotation therefore still needs the operator who
-- holds the key file; what changes is that the switch is a ROW CHANGE the scheduler follows,
-- rather than a restart that coincides with the ERP's revocation.
--
-- THE SWITCH REFUSES AN UNVERIFIED OR STALE VERIFICATION. A switch on a verification an hour
-- old would be a switch onto a key nobody has seen work since — the same blind swap this
-- migration exists to remove. The window is a parameter of the function with a one-hour default,
-- not a column: it is a property of the act, not of the tenant.

ALTER TABLE crm.erp_service_principal
  ADD COLUMN next_agent_id        uuid,
  ADD COLUMN next_staged_at       timestamptz,
  ADD COLUMN next_verified_at     timestamptz,
  ADD COLUMN next_verified_roles  text[],
  ADD COLUMN next_refusal         text CHECK (next_refusal IS NULL OR length(next_refusal) BETWEEN 1 AND 500),
  ADD COLUMN previous_agent_id    uuid,
  ADD COLUMN switched_at          timestamptz,
  ADD COLUMN current_confirmed_at timestamptz;

ALTER TABLE crm.erp_service_principal
  -- A next agent is a rotation of an AGENT row, and is never the agent already in use.
  ADD CONSTRAINT erp_service_principal_next_agent_shape CHECK (
    next_agent_id IS NULL
    OR (credential = 'agent_key' AND next_agent_id <> agent_id AND next_staged_at IS NOT NULL)
  ),
  -- Verification facts exist only about a staged agent, and a verification and a refusal are
  -- two answers to one question: at most one of them stands.
  ADD CONSTRAINT erp_service_principal_next_verification_shape CHECK (
    (next_agent_id IS NOT NULL OR (next_verified_at IS NULL AND next_verified_roles IS NULL AND next_refusal IS NULL))
    AND NOT (next_verified_at IS NOT NULL AND next_refusal IS NOT NULL)
    AND ((next_verified_at IS NULL) = (next_verified_roles IS NULL))
  );

COMMENT ON COLUMN crm.erp_service_principal.next_agent_id IS
  'The ERP agent a key rotation is moving to (0092). Its key must be loaded beside the current one; the scheduler verifies it with GET /v1/agent/self, and crm.switch_to_next_erp_agent makes it current only on a fresh, clean verification.';
COMMENT ON COLUMN crm.erp_service_principal.current_confirmed_at IS
  'When the scheduler last confirmed, on the wire, that it is acting as agent_id. NULL right after a switch — the old agent must not be revoked in the ERP until this is set.';

-- ===========================================================================
-- The record of every step, because "who switched the CRM's ERP identity, and was it verified
-- when they did" is exactly the question an incident review asks first.
-- ===========================================================================
CREATE TABLE crm.erp_agent_rotation_event (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid NOT NULL,
  event      text NOT NULL CHECK (event IN ('staged', 'cancelled', 'verified', 'refused', 'switched', 'confirmed')),
  agent_id   uuid NOT NULL,
  -- Who: `rep:<rep profile id>` for an administrator through the API, `scheduler` for the
  -- scheduler's own checks, and the database session user for an operator at a psql prompt.
  actor      text NOT NULL CHECK (length(actor) BETWEEN 1 AND 200),
  reason     text CHECK (reason IS NULL OR length(reason) BETWEEN 1 AND 1000),
  detail     text CHECK (detail IS NULL OR length(detail) BETWEEN 1 AND 500),
  at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT erp_agent_rotation_event_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);

CREATE INDEX idx_erp_agent_rotation_event_at ON crm.erp_agent_rotation_event (tenant_id, at DESC);

SELECT crm.apply_tenant_isolation('crm.erp_agent_rotation_event');

CREATE OR REPLACE FUNCTION crm.erp_agent_rotation_event_append_only()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'crm.erp_agent_rotation_event is append-only: % is refused', TG_OP
    USING ERRCODE = 'check_violation';
END
$$;
CREATE TRIGGER erp_agent_rotation_event_append_only
  BEFORE UPDATE OR DELETE ON crm.erp_agent_rotation_event
  FOR EACH ROW EXECUTE FUNCTION crm.erp_agent_rotation_event_append_only();

COMMENT ON TABLE crm.erp_agent_rotation_event IS
  'Append-only log of ERP agent key rotations (0092): staged, verified, refused, switched, confirmed, cancelled — with who and why. Never the key.';

-- ERASE with the tenant: it describes the CRM's own ERP credential for a tenant that no longer
-- exists, holds no personal data beyond an administrator's rep id, and nothing is retained
-- against it.
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('erp_agent_rotation_event', 'erase', NULL, NULL, NULL, NULL, 'crm:0092', now())
ON CONFLICT (table_name) DO NOTHING;

-- ===========================================================================
-- The four acts. Each runs inside the caller's tenant context (RLS confines it to the one row),
-- names the tenant explicitly anyway, and raises a named error rather than doing nothing.
-- ===========================================================================

-- Stage: "the next agent is this one". Re-staging the same agent resets its verification,
-- because a verification belongs to a key load, and the reason somebody re-stages is that the
-- key changed.
CREATE OR REPLACE FUNCTION crm.stage_next_erp_agent(
  p_tenant uuid, p_agent uuid, p_actor text, p_reason text
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  r crm.erp_service_principal%ROWTYPE;
BEGIN
  IF p_reason IS NULL OR length(trim(p_reason)) < 10 THEN
    RAISE EXCEPTION 'erp-agent-rotation-reason: say why the CRM''s ERP agent is being rotated, in at least ten characters'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO r FROM crm.erp_service_principal WHERE tenant_id = p_tenant FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'erp-agent-rotation-no-principal: tenant % has no crm.erp_service_principal row', p_tenant
      USING ERRCODE = 'no_data_found';
  END IF;
  IF r.credential <> 'agent_key' THEN
    RAISE EXCEPTION 'erp-agent-rotation-not-an-agent: tenant % reaches the ERP with a %, not an agent key', p_tenant, r.credential
      USING ERRCODE = 'check_violation';
  END IF;
  IF r.agent_id = p_agent THEN
    RAISE EXCEPTION 'erp-agent-rotation-same-agent: % is already the CRM''s ERP agent for this tenant', p_agent
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE crm.erp_service_principal
     SET next_agent_id = p_agent, next_staged_at = now(),
         next_verified_at = NULL, next_verified_roles = NULL, next_refusal = NULL,
         updated_at = now()
   WHERE tenant_id = p_tenant;
  INSERT INTO crm.erp_agent_rotation_event (tenant_id, event, agent_id, actor, reason)
  VALUES (p_tenant, 'staged', p_agent, p_actor, p_reason);
END
$$;

CREATE OR REPLACE FUNCTION crm.cancel_next_erp_agent(
  p_tenant uuid, p_actor text, p_reason text
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  staged uuid;
BEGIN
  IF p_reason IS NULL OR length(trim(p_reason)) < 10 THEN
    RAISE EXCEPTION 'erp-agent-rotation-reason: say why the rotation is being abandoned, in at least ten characters'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT next_agent_id INTO staged FROM crm.erp_service_principal WHERE tenant_id = p_tenant FOR UPDATE;
  IF staged IS NULL THEN
    RAISE EXCEPTION 'erp-agent-rotation-nothing-staged: tenant % has no rotation in progress', p_tenant
      USING ERRCODE = 'no_data_found';
  END IF;
  UPDATE crm.erp_service_principal
     SET next_agent_id = NULL, next_staged_at = NULL,
         next_verified_at = NULL, next_verified_roles = NULL, next_refusal = NULL,
         updated_at = now()
   WHERE tenant_id = p_tenant;
  INSERT INTO crm.erp_agent_rotation_event (tenant_id, event, agent_id, actor, reason)
  VALUES (p_tenant, 'cancelled', staged, p_actor, p_reason);
END
$$;

-- What the scheduler found when it presented the next key. Records only about the agent that
-- is still staged (a verification that raced a re-stage is about a different question), and
-- logs only a CHANGE of answer, so a scheduler re-verifying every quarter hour does not fill the
-- log with the same sentence.
CREATE OR REPLACE FUNCTION crm.record_next_erp_agent_check(
  p_tenant uuid, p_agent uuid, p_roles text[], p_refusal text
) RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  r crm.erp_service_principal%ROWTYPE;
  was_ok boolean;
BEGIN
  IF (p_roles IS NULL) = (p_refusal IS NULL) THEN
    RAISE EXCEPTION 'erp-agent-rotation-check-shape: a check is either verified (roles) or refused (a reason), not both and not neither'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO r FROM crm.erp_service_principal WHERE tenant_id = p_tenant FOR UPDATE;
  IF NOT FOUND OR r.next_agent_id IS DISTINCT FROM p_agent THEN
    RETURN false;
  END IF;
  was_ok := r.next_verified_at IS NOT NULL;
  UPDATE crm.erp_service_principal
     SET next_verified_at = CASE WHEN p_roles IS NULL THEN NULL ELSE now() END,
         next_verified_roles = p_roles,
         next_refusal = left(p_refusal, 500),
         updated_at = now()
   WHERE tenant_id = p_tenant;
  IF (p_roles IS NOT NULL) <> was_ok
     OR (p_refusal IS NOT NULL AND r.next_refusal IS DISTINCT FROM left(p_refusal, 500)) THEN
    INSERT INTO crm.erp_agent_rotation_event (tenant_id, event, agent_id, actor, detail)
    VALUES (p_tenant, CASE WHEN p_roles IS NULL THEN 'refused' ELSE 'verified' END, p_agent, 'scheduler',
            CASE WHEN p_roles IS NULL THEN left(p_refusal, 500)
                 ELSE left('roles: ' || array_to_string(p_roles, ', '), 500) END);
  END IF;
  RETURN true;
END
$$;

-- The switch. Refused unless the staged agent is the one the caller names (so two people
-- switching to different agents cannot both win), its verification is clean and fresh, and the
-- tenant's row is enabled.
CREATE OR REPLACE FUNCTION crm.switch_to_next_erp_agent(
  p_tenant uuid, p_expected uuid, p_actor text, p_reason text,
  p_max_age interval DEFAULT interval '1 hour'
) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  r crm.erp_service_principal%ROWTYPE;
BEGIN
  IF p_reason IS NULL OR length(trim(p_reason)) < 10 THEN
    RAISE EXCEPTION 'erp-agent-rotation-reason: say why the CRM''s ERP agent is being switched, in at least ten characters'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO r FROM crm.erp_service_principal WHERE tenant_id = p_tenant FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'erp-agent-rotation-no-principal: tenant % has no crm.erp_service_principal row', p_tenant
      USING ERRCODE = 'no_data_found';
  END IF;
  IF r.next_agent_id IS NULL OR r.next_agent_id <> p_expected THEN
    RAISE EXCEPTION 'erp-agent-rotation-not-staged: % is not the agent staged for this tenant (staged: %)',
      p_expected, coalesce(r.next_agent_id::text, 'none')
      USING ERRCODE = 'check_violation';
  END IF;
  IF NOT r.enabled THEN
    RAISE EXCEPTION 'erp-agent-rotation-disabled: the tenant''s ERP principal is disabled; enable it before switching'
      USING ERRCODE = 'check_violation';
  END IF;
  IF r.next_refusal IS NOT NULL THEN
    RAISE EXCEPTION 'erp-agent-rotation-refused: the last check of agent % refused it: %', p_expected, r.next_refusal
      USING ERRCODE = 'check_violation';
  END IF;
  IF r.next_verified_at IS NULL THEN
    RAISE EXCEPTION 'erp-agent-rotation-unverified: the scheduler has not yet confirmed agent % with its key; load the key and wait for a verification', p_expected
      USING ERRCODE = 'check_violation';
  END IF;
  IF r.next_verified_at < now() - p_max_age THEN
    RAISE EXCEPTION 'erp-agent-rotation-stale: agent % was last confirmed at %, longer ago than %; wait for a fresh verification',
      p_expected, r.next_verified_at, p_max_age
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE crm.erp_service_principal
     SET previous_agent_id = agent_id,
         agent_id = next_agent_id,
         switched_at = now(),
         current_confirmed_at = NULL,
         next_agent_id = NULL, next_staged_at = NULL,
         next_verified_at = NULL, next_verified_roles = NULL, next_refusal = NULL,
         updated_at = now()
   WHERE tenant_id = p_tenant;
  INSERT INTO crm.erp_agent_rotation_event (tenant_id, event, agent_id, actor, reason, detail)
  VALUES (p_tenant, 'switched', p_expected, p_actor, p_reason, left('from ' || r.agent_id::text, 500));
END
$$;

-- The scheduler confirmed, on the wire, that it is acting as `p_agent`. Recorded only for the
-- CURRENT agent: a confirmation of the previous one (a cache that has not caught up with the
-- switch) is not evidence that the switch has landed. Logged once per switch — the first
-- confirmation after `current_confirmed_at` went NULL — because that is the instant an ERP
-- administrator may revoke the old agent.
CREATE OR REPLACE FUNCTION crm.record_erp_agent_confirmed(p_tenant uuid, p_agent uuid)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
  r crm.erp_service_principal%ROWTYPE;
BEGIN
  SELECT * INTO r FROM crm.erp_service_principal WHERE tenant_id = p_tenant FOR UPDATE;
  IF NOT FOUND OR r.credential <> 'agent_key' OR r.agent_id IS DISTINCT FROM p_agent THEN
    RETURN false;
  END IF;
  UPDATE crm.erp_service_principal SET current_confirmed_at = now() WHERE tenant_id = p_tenant;
  IF r.current_confirmed_at IS NULL THEN
    INSERT INTO crm.erp_agent_rotation_event (tenant_id, event, agent_id, actor, detail)
    VALUES (p_tenant, 'confirmed', p_agent, 'scheduler',
            CASE WHEN r.previous_agent_id IS NULL THEN 'in use'
                 ELSE left('in use; agent ' || r.previous_agent_id::text || ' may now be revoked in the ERP', 500) END);
  END IF;
  RETURN true;
END
$$;
