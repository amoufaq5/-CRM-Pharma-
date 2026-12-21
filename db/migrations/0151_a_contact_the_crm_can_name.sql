-- 0151_a_contact_the_crm_can_name.sql
--
-- A contact mirror, so an `erp_contact_id` is checked against the ERP and not by shape alone
-- (docs/ADR-0016, closing ADR-0004's and 0066's open question).
--
-- WHAT WAS BROKEN. Four tables name a healthcare professional by `erp_contact_id` — a visit, a
-- call-plan target, a sample disbursement and, since 0079, an expense claim — and the CRM held no
-- copy of the ERP's contacts. 0066's register said so in four `question` rows ("should the CRM
-- mirror ERP Contacts?") and the orphan check could check none of them. For an expense claim it
-- mattered most: the transparency report (`GET /v1/reports/hcp-spend`) groups by that id, so a
-- mistyped id is a second doctor, and an id belonging to ANOTHER account's doctor is a transfer of
-- value reported against the wrong institution. ADR-0004 recorded the gap; nothing closed it.
--
-- THE ANSWER IS YES, MIRROR THEM — and only what the CRM can use. `Contact` is a pack-erp-core
-- entity served at `/v1/contacts`, listable by `erp_viewer`, which the CRM's agent holds. Its
-- names, email and phone are classified `pii` at the ERP and an agent is not shown them; the CRM
-- would not want them anyway (it records `hcp_name` as the rep spelled it). So the mirror holds the
-- id, the account the contact belongs to, its title and whether it is the account's primary contact
-- — what it takes to say "this id is a contact, and it is at that account".
--
-- WHERE THE RULE LIVES. A trigger on `crm.expense_claim`, `expense_claim_vet_contact`, which sorts
-- after `expense_claim_vet_account` (and so after the substance freeze), for 0079's reason: an edit
-- to a decided claim's contact must read as an edit to frozen substance, not as a contact refusal.
-- It asks two things of a named contact:
--
--   1. that the mirror holds it — a typo, or a contact deleted at the ERP, is refused at entry
--      rather than reported against a doctor who does not exist;
--   2. that it belongs to the claim's account — the HCP is reached through the institution the rep
--      covers (0079's rule), so a contact at another account is the wrong institution.
--
-- FAIL-OPEN WHILE THE MIRROR HAS NEVER SYNCED, and the reason is the warehouse precedent read
-- carefully. A tenant upgraded today has an empty mirror until the first refresh lands; refusing
-- every named contact until then would stop reps recording spend for a reason that is the
-- deployment's, not theirs. So the check runs once `crm.snapshot_freshness` records a successful
-- `contact` refresh for the tenant, and not before. A stale mirror (a contact created at the ERP an
-- hour ago) IS refused — the rep is told the ERP's contacts the CRM has seen do not include it, and
-- the next refresh fixes it; that is the same trade 0058 made for a warehouse.
--
-- WHY NOT A FOREIGN KEY: 0058's argument exactly — a full sweep deletes contacts that vanished at
-- the ERP, and a historical claim must keep naming the doctor it was for.

CREATE TABLE crm.contact_snapshot (
  tenant_id         uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  erp_contact_id    crm.erp_record_id NOT NULL,
  -- Required at the ERP: a contact belongs to exactly one account.
  erp_account_id    crm.erp_record_id NOT NULL,
  title             text,
  is_primary        boolean,

  erp_updated_at    timestamptz,
  synced_at         timestamptz NOT NULL DEFAULT now(),
  sync_token        uuid,

  PRIMARY KEY (tenant_id, erp_contact_id)
);

CREATE INDEX idx_contact_snapshot_account ON crm.contact_snapshot (tenant_id, erp_account_id);
CREATE INDEX idx_contact_snapshot_updated ON crm.contact_snapshot (tenant_id, erp_updated_at);

SELECT crm.apply_tenant_isolation('crm.contact_snapshot');

COMMENT ON TABLE crm.contact_snapshot IS
  'Mirror of the ERP''s Contact entity: the id, its account, title and primary flag — never the names, email or phone, which the ERP classifies pii. What lets an expense claim name a healthcare professional the ERP knows, at the account it names (0151, docs/ADR-0016).';

-- ---------------------------------------------------------------------------
-- The rule.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION crm.expense_claim_vet_contact()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  at_account text;
  synced     boolean;
BEGIN
  IF NEW.erp_contact_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.erp_contact_id IS NOT DISTINCT FROM OLD.erp_contact_id
     AND NEW.erp_account_id IS NOT DISTINCT FROM OLD.erp_account_id THEN
    RETURN NEW;
  END IF;

  SELECT EXISTS (
    SELECT 1 FROM crm.snapshot_freshness f
     WHERE f.tenant_id = NEW.tenant_id AND f.snapshot = 'contact' AND f.last_success_at IS NOT NULL
  ) INTO synced;
  IF NOT synced THEN
    -- The mirror has never synced for this tenant: nothing to check against yet (see the header).
    RETURN NEW;
  END IF;

  SELECT c.erp_account_id::text INTO at_account
    FROM crm.contact_snapshot c
   WHERE c.tenant_id = NEW.tenant_id AND c.erp_contact_id = NEW.erp_contact_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION
      'expense-claim-contact: % is not a contact the ERP has published to the CRM — check the id, or wait for the next contact refresh if it was created in the ERP in the last few minutes',
      NEW.erp_contact_id
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.erp_account_id IS NOT NULL AND at_account <> NEW.erp_account_id::text THEN
    RAISE EXCEPTION
      'expense-claim-contact: contact % belongs to account %, not to account % that this claim names — a healthcare professional is named through the institution they are at',
      NEW.erp_contact_id, at_account, NEW.erp_account_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

-- `vet_contact` sorts after `vet_account` and after `freeze_substance`: a decided claim's contact
-- edit is refused as frozen substance first (0079's naming argument).
CREATE OR REPLACE TRIGGER expense_claim_vet_contact
  BEFORE INSERT OR UPDATE OF erp_contact_id, erp_account_id ON crm.expense_claim
  FOR EACH ROW EXECUTE FUNCTION crm.expense_claim_vet_contact();

-- ---------------------------------------------------------------------------
-- 0066's register: the four questions are answered, and the mirror declares its own columns.
-- ---------------------------------------------------------------------------
INSERT INTO crm.erp_reference_register
  (source_table, source_column, kind, erp_entity, verifiable_against, verify_column, question, note, declared_by)
VALUES
  ('contact_snapshot', 'erp_contact_id', 'mirror_key', 'Contact', NULL, NULL, NULL,
   'The contact mirror''s key (0151). Reconciled by the full sweep, like every mirror.', 'crm:0151'),
  ('contact_snapshot', 'erp_account_id', 'reference', 'Account', 'account_snapshot', 'erp_account_id', NULL,
   'The account a mirrored contact belongs to, checked against the account mirror. An orphan means the ERP publishes a contact at an account it does not publish.', 'crm:0151');

UPDATE crm.erp_reference_register
   SET verifiable_against = 'contact_snapshot', verify_column = 'erp_contact_id', question = NULL,
       note = note || ' Checked against crm.contact_snapshot since 0151.', declared_by = 'crm:0151'
 WHERE source_column = 'erp_contact_id'
   AND source_table IN ('call_plan_target', 'visit', 'sample_transaction', 'expense_claim')
   AND verifiable_against IS NULL;

-- ---------------------------------------------------------------------------
-- The retention decision, which arrives with the table or not at all (0051).
-- ---------------------------------------------------------------------------
-- `erase`, 0058's reasoning: a cache of ERP master data with no source left once the tenant is gone.
INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('contact_snapshot', 'erase', NULL, NULL, NULL, NULL, 'crm:0151', now())
ON CONFLICT (table_name) DO NOTHING;
