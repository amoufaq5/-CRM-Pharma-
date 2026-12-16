-- 0102_a_company_signs_in_with_its_own_accounts.sql
--
-- Per-company single sign-on (docs/ADR-0007): which identity at a tenant's own provider is
-- which rep.
--
-- KEYED ON THE PROVIDER'S SUBJECT, NEVER ON EMAIL. An email address is reassigned — a leaver's
-- mailbox goes to their replacement, a rebrand moves a domain — and a CRM that matched on it
-- would hand the leaver's territory, samples and signatures to whoever inherited the address.
-- The subject (`sub`, Entra's per-application `sub` or `oid`, Google's numeric id) is stable
-- for one person at one issuer, and that pair is the key below.
--
-- An email is used exactly ONCE: to make the first link, when an administrator has opened a
-- window for that rep (`crm.rep_login.sso_link_until`), the provider says the email is
-- verified, and the rep has no link for that issuer yet. From then on only the subject
-- matches, and a different subject arriving with the same email is refused, not re-linked.
--
-- Keyed on the issuer as well as the subject because subjects are only unique per issuer, and
-- a tenant that moves from one provider to another must not have the old subjects answer for
-- the new one.

CREATE TABLE crm.rep_sso_identity (
  tenant_id        uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  issuer           text NOT NULL CHECK (issuer ~ '^https?://[^\s]+$' AND length(issuer) BETWEEN 10 AND 508),
  subject          text NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  rep_profile_id   uuid NOT NULL,
  linked_at        timestamptz NOT NULL DEFAULT now(),
  -- How it was linked: by an administrator naming the subject, or by the verified email of a
  -- first sign-in inside an administrator's window.
  linked_by        text NOT NULL CHECK (linked_by IN ('administrator', 'verified_email')),
  last_used_at     timestamptz,

  PRIMARY KEY (tenant_id, issuer, subject),
  -- One account per issuer per rep: two would make "which account is this rep" ambiguous.
  CONSTRAINT rep_sso_identity_one_per_rep UNIQUE (tenant_id, rep_profile_id, issuer),
  CONSTRAINT rep_sso_identity_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE CASCADE
);

SELECT crm.apply_tenant_isolation('crm.rep_sso_identity');

INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('rep_sso_identity', 'erase', NULL, NULL, NULL, NULL, 'crm:0102', now())
ON CONFLICT (table_name) DO NOTHING;
