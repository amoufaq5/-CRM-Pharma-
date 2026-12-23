-- 0170_doctors_by_name.sql
--
-- Doctors by name: the contact mirror carries the name the ERP shows the CRM, a search key, and
-- the rule that checks a named contact against the mirror wherever a decision names one
-- (docs/ADR-0017, closing ADR-0015's and ADR-0016's open items about the contact mirror).
--
-- WHAT WAS MISSING. 0151 mirrored the ERP's `Contact` to VALIDATE an expense claim's contact, and
-- kept out the names on the stated ground that "an agent is not shown them". That ground is no
-- longer true: since the ERP's ADR-0565 a contact's `given_name` and `family_name` carry a read
-- grant naming every role that reads the record — `erp_viewer` among them, which is the role the
-- CRM's agent holds (docs/ADR-0002). The classification stays `pii`, which governs what the ERP's
-- retained audit trail keeps, not who reads it. So a doctor list, a search by name and a name on
-- every screen that showed a raw id are possible without asking the ERP for anything new.
--
-- WHAT IS COPIED. The two names, because a rep finds a doctor by name. NOT the email or the phone:
-- the CRM has no use for them, and a field not copied cannot leak. A name the ERP DOES withhold
-- (a deployment whose grants are narrower than the shipped pack's, so the gateway drops the key
-- from the record) is recorded as withheld rather than as an empty name: `name_withheld` is true
-- and the screens say "name withheld by the ERP", so nobody mistakes a redaction for a contact
-- with no name, and the CRM never widens what its ERP role may read.
--
-- SEARCH. `search_name` is a generated, folded form of the full name: lower case, Arabic letter
-- variants unified (أ إ آ ٱ → ا, ى → ي, ة → ه), the short vowels, shadda, sukun and tatweel
-- removed, a few Latin accents removed, and whitespace collapsed. The API folds the query with the
-- same function, so "احمد" finds "أحمد" and "hana" finds "Hana". No trigram index: pg_trgm is not
-- an extension this cluster installs (0002), and a search is always scoped to the accounts the
-- caller covers, which is a few hundred contacts, not a table scan of the tenant.
--
-- THE RULE. 0151 refused an expense claim naming a contact the mirror does not hold. The same
-- check now guards every table where a person DECIDES to name a doctor — a call-plan target, a
-- marketing request, an adoption stage, a practice pin and a prescriber-pharmacy link. It refuses
-- a contact the mirror does not hold, and one at a different account than the row names, but only
-- once the mirror has synced successfully for the tenant: before that it cannot tell a typo from
-- a contact it has not read yet, and refusing everything would stop reps for a reason that is the
-- deployment's (0151's reasoning, kept). The refusal names when the contacts last synced, so a rep
-- told "not a contact the ERP has published" also learns whether the list is fresh.
--
-- WHAT IT DOES NOT GUARD, AND WHY: a visit and a sample disbursement. Both are records of
-- something that happened, often written offline and delivered later; refusing one because the
-- ERP deleted a contact between the call and the sync would lose a record of a real call or a
-- real hand-over. They keep the id they were given, and the screens name an id the mirror does not
-- hold as "not among the ERP's contacts" with the snapshot's age beside it.
--
-- A SUPERSEDE copies a plan's targets as approved. A target whose contact has since left the ERP
-- must not make the supersede fail, so a row whose plan supersedes a plan carrying the same
-- contact is not re-checked: the copy carries a decision already made.

-- ---------------------------------------------------------------------------
-- The fold.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION crm.fold_name(p text)
RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  -- `translate` maps each character of the second argument to the character at the same place in
  -- the third and DELETES the characters past its end: the Latin accents and the Arabic letter
  -- variants are mapped, the Arabic diacritics and the tatweel (listed last) are removed.
  SELECT btrim(regexp_replace(
           translate(
             lower(coalesce(p, '')),
             'áàâäãå' || 'éèêë' || 'íìîï' || 'óòôöõ' || 'úùûü' || 'çñ' || 'أإآٱىة' || 'ًٌٍَُِّْٰـ',
             'aaaaaa' || 'eeee' || 'iiii' || 'ooooo' || 'uuuu' || 'cn' || 'اااايه'
           ),
           '\s+', ' ', 'g'))
$$;

COMMENT ON FUNCTION crm.fold_name(text) IS
  'The search key for a person''s name: lower case, Arabic letter variants unified, diacritics and tatweel removed, a few Latin accents removed, whitespace collapsed. The contact mirror''s search_name and the API''s query are both folded by it (0170, docs/ADR-0017).';

-- ---------------------------------------------------------------------------
-- The mirror's new columns.
-- ---------------------------------------------------------------------------
ALTER TABLE crm.contact_snapshot
  ADD COLUMN given_name    text,
  ADD COLUMN family_name   text,
  -- True when the ERP's record did not carry the name at all: a redaction, never "no name".
  ADD COLUMN name_withheld boolean NOT NULL DEFAULT false,
  ADD COLUMN search_name   text GENERATED ALWAYS AS (
    crm.fold_name(coalesce(given_name, '') || ' ' || coalesce(family_name, ''))
  ) STORED;

ALTER TABLE crm.contact_snapshot
  ADD CONSTRAINT contact_snapshot_given_name_length CHECK (given_name IS NULL OR length(given_name) <= 200),
  ADD CONSTRAINT contact_snapshot_family_name_length CHECK (family_name IS NULL OR length(family_name) <= 200),
  -- A withheld name is not also a name.
  ADD CONSTRAINT contact_snapshot_withheld_has_no_name
    CHECK (NOT name_withheld OR (given_name IS NULL AND family_name IS NULL));

CREATE INDEX idx_contact_snapshot_family ON crm.contact_snapshot (tenant_id, family_name, given_name);

COMMENT ON TABLE crm.contact_snapshot IS
  'Mirror of the ERP''s Contact entity: the id, its account, its title, the primary flag and the name the ERP shows the CRM''s agent — never the email or phone. A name the ERP withholds is recorded as withheld, not as empty. What lets a rep find a doctor by name and a decision name a doctor the ERP knows (0151, 0170, docs/ADR-0016, ADR-0017).';

-- ---------------------------------------------------------------------------
-- The verdict, one place.
-- ---------------------------------------------------------------------------
-- 'unchecked'     the mirror has never synced for this tenant, so nothing can be said;
-- 'known'         the mirror holds the contact (and, when an account is given, at that account);
-- 'not_in_mirror' the mirror has synced and does not hold the contact;
-- 'other_account' the mirror holds it at a different account than the one given.
CREATE OR REPLACE FUNCTION crm.contact_verdict(p_tenant uuid, p_contact text, p_account text)
RETURNS text
LANGUAGE sql STABLE AS $$
  SELECT CASE
           WHEN NOT EXISTS (
             SELECT 1 FROM crm.snapshot_freshness f
              WHERE f.tenant_id = p_tenant AND f.snapshot = 'contact' AND f.last_success_at IS NOT NULL
           ) THEN 'unchecked'
           WHEN c.erp_contact_id IS NULL THEN 'not_in_mirror'
           WHEN p_account IS NOT NULL AND c.erp_account_id::text <> p_account THEN 'other_account'
           ELSE 'known'
         END
    FROM (SELECT 1) AS one
    LEFT JOIN crm.contact_snapshot c
      ON c.tenant_id = p_tenant AND c.erp_contact_id = p_contact
$$;

COMMENT ON FUNCTION crm.contact_verdict(uuid, text, text) IS
  'Whether a named ERP contact is one the mirror holds, at the account given: unchecked (never synced), known, not_in_mirror, other_account (0170, docs/ADR-0017).';

-- ---------------------------------------------------------------------------
-- The rule.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION crm.vet_named_contact()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  verdict    text;
  synced_at  timestamptz;
  at_account text;
BEGIN
  IF NEW.erp_contact_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE'
     AND NEW.erp_contact_id IS NOT DISTINCT FROM OLD.erp_contact_id
     AND NEW.erp_account_id IS NOT DISTINCT FROM OLD.erp_account_id THEN
    RETURN NEW;
  END IF;
  -- A superseding plan's copy of its predecessor's target carries a decision already made.
  -- Nested, not one AND: PL/pgSQL evaluates a condition as one statement, and `NEW.call_plan_id`
  -- does not exist on the other four tables.
  IF TG_TABLE_NAME = 'call_plan_target' AND TG_OP = 'INSERT' THEN
    IF EXISTS (
         SELECT 1 FROM crm.call_plan_target t
           JOIN crm.call_plan p ON p.id = t.call_plan_id
          WHERE p.superseded_by = (to_jsonb(NEW) ->> 'call_plan_id')::uuid
            AND t.erp_contact_id = NEW.erp_contact_id
            AND t.erp_account_id = NEW.erp_account_id) THEN
      RETURN NEW;
    END IF;
  END IF;

  verdict := crm.contact_verdict(NEW.tenant_id, NEW.erp_contact_id::text, NEW.erp_account_id::text);
  IF verdict IN ('unchecked', 'known') THEN
    RETURN NEW;
  END IF;

  SELECT f.last_success_at INTO synced_at
    FROM crm.snapshot_freshness f WHERE f.tenant_id = NEW.tenant_id AND f.snapshot = 'contact';

  IF verdict = 'not_in_mirror' THEN
    RAISE EXCEPTION
      'named-contact: % is not a contact the ERP has published to the CRM (contacts last synced %) — pick the doctor from the list, or wait for the next contact refresh if they were added in the ERP in the last few minutes',
      NEW.erp_contact_id, to_char(synced_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI "UTC"')
      USING ERRCODE = 'check_violation';
  END IF;

  SELECT c.erp_account_id::text INTO at_account
    FROM crm.contact_snapshot c WHERE c.tenant_id = NEW.tenant_id AND c.erp_contact_id = NEW.erp_contact_id;
  RAISE EXCEPTION
    'named-contact: contact % is at account %, not at account % — a doctor is named through the institution they are at (contacts last synced %)',
    NEW.erp_contact_id, at_account, NEW.erp_account_id, to_char(synced_at AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI "UTC"')
    USING ERRCODE = 'check_violation';
END
$$;

-- `vet_named_contact` sorts late (v) on every table, after each table's own territory and freeze
-- triggers, so a refusal those make (outside the territory, a frozen plan) is named first.
CREATE OR REPLACE TRIGGER vet_named_contact
  BEFORE INSERT OR UPDATE OF erp_contact_id, erp_account_id ON crm.call_plan_target
  FOR EACH ROW EXECUTE FUNCTION crm.vet_named_contact();

CREATE OR REPLACE TRIGGER vet_named_contact
  BEFORE INSERT OR UPDATE OF erp_contact_id, erp_account_id ON crm.marketing_request
  FOR EACH ROW EXECUTE FUNCTION crm.vet_named_contact();

CREATE OR REPLACE TRIGGER vet_named_contact
  BEFORE INSERT ON crm.hcp_adoption_event
  FOR EACH ROW EXECUTE FUNCTION crm.vet_named_contact();

CREATE OR REPLACE TRIGGER vet_named_contact
  BEFORE INSERT OR UPDATE OF erp_contact_id, erp_account_id ON crm.place_location
  FOR EACH ROW EXECUTE FUNCTION crm.vet_named_contact();

CREATE OR REPLACE TRIGGER vet_named_contact
  BEFORE INSERT OR UPDATE OF erp_contact_id, erp_account_id ON crm.prescriber_pharmacy_link
  FOR EACH ROW EXECUTE FUNCTION crm.vet_named_contact();
