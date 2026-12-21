-- 0140_a_brochure_is_approved_before_a_rep_shows_it.sql
--
-- The content library, part one: what an item IS, its versions, and the review that lets a
-- version reach a rep (docs/ADR-0014).
--
-- WHAT WAS MISSING. A rep in front of a doctor shows a brochure, a leaflet, a monograph or a
-- short film, and nothing in this CRM knew what it was, whether anybody had approved it, or
-- that it was shown at all. Promotional material in pharma is reviewed before use — medical and
-- regulatory sign-off, by somebody other than the person who wrote it — and it goes out of date:
-- a claim is withdrawn, a product label changes, a leaflet's approval lapses. A library that can
-- put an unapproved or withdrawn piece in front of an HCP is worse than no library, because the
-- rep trusts it.
--
-- ===========================================================================
-- THE SHAPE
-- ===========================================================================
--
-- An ITEM is the thing marketing refers to by its code ("CARD-LEAF-014"): what kind of
-- material it is and its language. Those two do not change across versions — an Arabic
-- translation of an English leaflet is a different item with its own code, because it is
-- reviewed on its own.
--
-- A VERSION is what is reviewed and shown: its title, its validity dates, the products and
-- therapeutic areas it is about, the audience (specialties) it is written for, and its files
-- (0141). A version moves
--
--   draft → in_review → approved → superseded | withdrawn
--               ↘ draft (returned by the reviewer, with a reason)
--
-- and everything a reviewer looked at is frozen once it leaves draft: the trigger below refuses
-- a change to the substance of a version that is not a draft, so an approval is an approval of
-- exactly what is served.
--
-- "Expired" is NOT a status. An approved version whose `valid_until` has passed is expired by
-- the calendar, and a status flipped at midnight by a job would be wrong between midnight and
-- the job, and wrong forever if the job did not run. Every reader asks the dates; the API
-- reports `expired` as a derived state.
--
-- FOUR EYES. The person who approves a version is neither the one who created it nor the one
-- who submitted it — a CHECK, so it holds for every writer, not only the route.
--
-- ONE APPROVED VERSION PER ITEM. A new version supersedes the old in the same transaction
-- (`crm.approve_content_version`), so a rep's library never shows two versions of one leaflet.

-- ---------------------------------------------------------------------------
-- A role for the people who author material.
--
-- Reviewing is `compliance` — medical and regulatory review is the compliance function this
-- CRM already models (0023). Authoring is marketing's, and marketing is not administration:
-- an administrator configures the tenant, and a brand manager uploading leaflets should not be
-- able to grant roles. So one more role, granted and revoked exactly like the others.
-- `sales_operations` (0130, docs/ADR-0012) is kept: this CHECK replaces 0130's on `rep_role`, so
-- it must name every role 0130's did or it would silently retire one.
-- ---------------------------------------------------------------------------
ALTER TABLE crm.rep_role DROP CONSTRAINT rep_role_role_check;
ALTER TABLE crm.rep_role ADD CONSTRAINT rep_role_role_check
  CHECK (role IN ('administrator', 'compliance', 'sales_operations', 'marketing'));

CREATE TABLE crm.content_item (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  -- Marketing's own reference for the piece — the job code printed in the corner of the
  -- leaflet. Unique per tenant, because two items under one code is two answers to "is this
  -- approved".
  code        text NOT NULL CHECK (code ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$'),
  kind        text NOT NULL CHECK (kind IN ('pdf', 'slides', 'image', 'video')),
  language    text NOT NULL CHECK (language IN ('en', 'ar')),
  created_by  uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT content_item_tenant_key UNIQUE (tenant_id, id),
  CONSTRAINT content_item_code_key UNIQUE (tenant_id, code),
  CONSTRAINT content_item_created_by_fkey
    FOREIGN KEY (tenant_id, created_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT content_item_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);
SELECT crm.apply_tenant_isolation('crm.content_item');

/** A specialty code as the audience list holds it: lowercase, short, no spaces. */
CREATE OR REPLACE FUNCTION crm.content_audience_ok(p_codes text[])
RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT coalesce(array_length(p_codes, 1), 0) <= 30
     AND NOT EXISTS (SELECT 1 FROM unnest(p_codes) c WHERE c IS NULL OR c !~ '^[a-z][a-z0-9_-]{1,39}$')
     AND (SELECT count(*) FROM unnest(p_codes)) = (SELECT count(DISTINCT c) FROM unnest(p_codes) c);
$$;

CREATE TABLE crm.content_version (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL,
  item_id            uuid NOT NULL,
  version_no         integer NOT NULL CHECK (version_no BETWEEN 1 AND 9999),
  status             text NOT NULL DEFAULT 'draft'
                       CHECK (status IN ('draft', 'in_review', 'approved', 'superseded', 'withdrawn')),
  title              text NOT NULL CHECK (length(trim(title)) BETWEEN 1 AND 200),
  description        text CHECK (description IS NULL OR length(description) <= 2000),
  -- What changed against the previous version, for the reviewer. Optional on version 1.
  change_summary     text CHECK (change_summary IS NULL OR length(change_summary) <= 2000),
  -- The dates the approval covers. A leaflet's approval lapses; both ends are required, because
  -- "valid until further notice" is the sentence that keeps a withdrawn claim in circulation.
  valid_from         date NOT NULL,
  valid_until        date NOT NULL,
  -- Specialties the piece is written for (`cardiology`, `gp`). Codes rather than a foreign key:
  -- this CRM has no specialty register yet, and a free code is what the ERP's contact record
  -- carries too. Empty means "any HCP".
  audience           text[] NOT NULL DEFAULT '{}' CHECK (crm.content_audience_ok(audience)),
  -- A film too large to carry on a tablet lives on a video host; https only, and never offline.
  external_video_url text CHECK (external_video_url IS NULL
                                 OR (external_video_url ~ '^https://[^\s]+$' AND length(external_video_url) <= 2000)),
  created_by         uuid NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  submitted_by       uuid,
  submitted_at       timestamptz,
  -- The reviewer's decision: approval, or a return to draft with a reason. The last one wins;
  -- the history of returns is in `crm.content_review_event` below.
  decided_by         uuid,
  decided_at         timestamptz,
  review_note        text CHECK (review_note IS NULL OR length(review_note) BETWEEN 1 AND 2000),
  approved_at        timestamptz,
  superseded_at      timestamptz,
  superseded_by_version_id uuid,
  withdrawn_by       uuid,
  withdrawn_at       timestamptz,
  withdrawn_reason   text CHECK (withdrawn_reason IS NULL OR length(withdrawn_reason) BETWEEN 10 AND 1000),
  CONSTRAINT content_version_tenant_key UNIQUE (tenant_id, id),
  CONSTRAINT content_version_number_key UNIQUE (tenant_id, item_id, version_no),
  CONSTRAINT content_version_dates CHECK (valid_until >= valid_from),
  -- A status and the fields it asserts cannot disagree.
  CONSTRAINT content_version_submitted
    CHECK ((status IN ('in_review', 'approved', 'superseded', 'withdrawn'))
           <= (submitted_by IS NOT NULL AND submitted_at IS NOT NULL)),
  CONSTRAINT content_version_approved
    -- Only an approved version can be withdrawn, so a withdrawn one was approved.
    CHECK ((status IN ('approved', 'superseded', 'withdrawn'))
           <= (approved_at IS NOT NULL AND decided_by IS NOT NULL)),
  CONSTRAINT content_version_superseded
    CHECK ((status = 'superseded') = (superseded_at IS NOT NULL)),
  CONSTRAINT content_version_withdrawn
    CHECK ((status = 'withdrawn') = (withdrawn_at IS NOT NULL AND withdrawn_by IS NOT NULL AND withdrawn_reason IS NOT NULL)),
  -- FOUR EYES. The reviewer is not the author and not the submitter.
  CONSTRAINT content_version_four_eyes
    CHECK (decided_by IS NULL OR (decided_by <> created_by AND decided_by IS DISTINCT FROM submitted_by)),
  CONSTRAINT content_version_item_id_fkey
    FOREIGN KEY (tenant_id, item_id) REFERENCES crm.content_item (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT content_version_created_by_fkey
    FOREIGN KEY (tenant_id, created_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT content_version_submitted_by_fkey
    FOREIGN KEY (tenant_id, submitted_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT content_version_decided_by_fkey
    FOREIGN KEY (tenant_id, decided_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT content_version_withdrawn_by_fkey
    FOREIGN KEY (tenant_id, withdrawn_by) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT content_version_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);
-- One approved version per item, and one version being worked on at a time.
CREATE UNIQUE INDEX uq_content_version_approved
  ON crm.content_version (tenant_id, item_id) WHERE status = 'approved';
CREATE UNIQUE INDEX uq_content_version_open
  ON crm.content_version (tenant_id, item_id) WHERE status IN ('draft', 'in_review');
CREATE INDEX idx_content_version_status ON crm.content_version (tenant_id, status, valid_until);
SELECT crm.apply_tenant_isolation('crm.content_version');

CREATE TABLE crm.content_version_product (
  tenant_id    uuid NOT NULL,
  version_id   uuid NOT NULL,
  erp_item_id  crm.erp_record_id NOT NULL,
  PRIMARY KEY (tenant_id, version_id, erp_item_id),
  CONSTRAINT content_version_product_version_id_fkey
    FOREIGN KEY (tenant_id, version_id) REFERENCES crm.content_version (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT content_version_product_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);
CREATE INDEX idx_content_version_product_item ON crm.content_version_product (tenant_id, erp_item_id);
SELECT crm.apply_tenant_isolation('crm.content_version_product');

CREATE TABLE crm.content_version_area (
  tenant_id   uuid NOT NULL,
  version_id  uuid NOT NULL,
  area_id     uuid NOT NULL,
  PRIMARY KEY (tenant_id, version_id, area_id),
  CONSTRAINT content_version_area_version_id_fkey
    FOREIGN KEY (tenant_id, version_id) REFERENCES crm.content_version (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT content_version_area_area_id_fkey
    FOREIGN KEY (tenant_id, area_id) REFERENCES crm.therapeutic_area (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT content_version_area_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);
CREATE INDEX idx_content_version_area_area ON crm.content_version_area (tenant_id, area_id);
SELECT crm.apply_tenant_isolation('crm.content_version_area');

/**
 * Every review act, append-only: submitted, returned, approved, superseded, withdrawn.
 *
 * The version row carries only the LAST decision; a version returned twice before it was
 * approved has two returns nobody could otherwise read. Written by the trigger below from the
 * transition itself, so no writer can move a version without leaving the line.
 */
CREATE TABLE crm.content_review_event (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL,
  version_id  uuid NOT NULL,
  event       text NOT NULL CHECK (event IN ('submitted', 'returned', 'approved', 'superseded', 'withdrawn')),
  actor       uuid,
  note        text CHECK (note IS NULL OR length(note) <= 2000),
  at          timestamptz NOT NULL DEFAULT now(),
  seq         bigint NOT NULL GENERATED ALWAYS AS IDENTITY,
  CONSTRAINT content_review_event_version_id_fkey
    FOREIGN KEY (tenant_id, version_id) REFERENCES crm.content_version (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT content_review_event_actor_fkey
    FOREIGN KEY (tenant_id, actor) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT content_review_event_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);
CREATE INDEX idx_content_review_event_version ON crm.content_review_event (tenant_id, version_id, seq);
SELECT crm.apply_tenant_isolation('crm.content_review_event');

CREATE OR REPLACE FUNCTION crm.content_review_event_append_only()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'content-review-event-immutable: the review log is append-only'
    USING ERRCODE = 'check_violation';
END
$$;
CREATE TRIGGER content_review_event_append_only
  BEFORE UPDATE OR DELETE ON crm.content_review_event
  FOR EACH ROW EXECUTE FUNCTION crm.content_review_event_append_only();

/**
 * What is wrong with a version that stops it being reviewed or approved, or NULL.
 *
 * Asked at submit and again at approval, because files can only change in draft but a product
 * list or the dates could have been left empty. Defined here and finished in 0141, which owns
 * the files; this first form checks the metadata only.
 */
CREATE OR REPLACE FUNCTION crm.content_version_unready(p_version_id uuid)
RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  v crm.content_version%ROWTYPE;
BEGIN
  SELECT * INTO v FROM crm.content_version WHERE id = p_version_id;
  IF NOT FOUND THEN RETURN 'no such version'; END IF;
  IF NOT EXISTS (SELECT 1 FROM crm.content_version_product p WHERE p.version_id = v.id)
     AND NOT EXISTS (SELECT 1 FROM crm.content_version_area a WHERE a.version_id = v.id) THEN
    RETURN 'name at least one product or therapeutic area, so the library can show it to the reps who detail them';
  END IF;
  RETURN NULL;
END
$$;

/**
 * The lifecycle, for every writer.
 *
 * - A new version starts as a draft.
 * - Its substance — title, description, dates, audience, video link, change summary — changes
 *   only while it is a draft. What a reviewer approved is what is served.
 * - Status moves only along the arrows in the header, and each move writes its review event.
 * - A version cannot be submitted or approved while `crm.content_version_unready` names a gap,
 *   and cannot be approved once its own dates have already passed.
 */
CREATE OR REPLACE FUNCTION crm.content_version_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  gap text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'content-version-not-draft: a version starts as a draft' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.tenant_id <> OLD.tenant_id OR NEW.item_id <> OLD.item_id OR NEW.version_no <> OLD.version_no
     OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'content-version-identity: a version''s item, number and author never change'
      USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.status <> 'draft' AND (
       NEW.title IS DISTINCT FROM OLD.title OR NEW.description IS DISTINCT FROM OLD.description
    OR NEW.change_summary IS DISTINCT FROM OLD.change_summary
    OR NEW.valid_from IS DISTINCT FROM OLD.valid_from OR NEW.valid_until IS DISTINCT FROM OLD.valid_until
    OR NEW.audience IS DISTINCT FROM OLD.audience OR NEW.external_video_url IS DISTINCT FROM OLD.external_video_url) THEN
    RAISE EXCEPTION 'content-version-frozen: version % is % — only a draft can be edited; start a new version',
      OLD.version_no, OLD.status USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.status = OLD.status THEN
    RETURN NEW;
  END IF;

  IF NOT ((OLD.status = 'draft' AND NEW.status = 'in_review')
       OR (OLD.status = 'in_review' AND NEW.status IN ('draft', 'approved'))
       OR (OLD.status = 'approved' AND NEW.status IN ('superseded', 'withdrawn'))) THEN
    RAISE EXCEPTION 'content-version-transition: a % version cannot become %', OLD.status, NEW.status
      USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.status IN ('in_review', 'approved') THEN
    gap := crm.content_version_unready(NEW.id);
    IF gap IS NOT NULL THEN
      RAISE EXCEPTION 'content-version-unready: %', gap USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.status = 'approved' AND NEW.valid_until < current_date THEN
    RAISE EXCEPTION 'content-version-expired: its approval would end on %, which has passed; return it to draft to correct the dates',
      NEW.valid_until USING ERRCODE = 'check_violation';
  END IF;

  INSERT INTO crm.content_review_event (tenant_id, version_id, event, actor, note)
  VALUES (NEW.tenant_id, NEW.id,
          CASE NEW.status WHEN 'in_review' THEN 'submitted' WHEN 'draft' THEN 'returned'
                          ELSE NEW.status END,
          CASE NEW.status WHEN 'in_review' THEN NEW.submitted_by
                          WHEN 'withdrawn' THEN NEW.withdrawn_by
                          WHEN 'superseded' THEN NULL
                          ELSE NEW.decided_by END,
          CASE NEW.status WHEN 'withdrawn' THEN NEW.withdrawn_reason
                          WHEN 'in_review' THEN NEW.change_summary
                          WHEN 'superseded' THEN 'by version ' || coalesce(NEW.superseded_by_version_id::text, '?')
                          ELSE NEW.review_note END);
  RETURN NEW;
END
$$;
CREATE TRIGGER content_version_guard
  BEFORE INSERT OR UPDATE ON crm.content_version
  FOR EACH ROW EXECUTE FUNCTION crm.content_version_guard();

CREATE OR REPLACE FUNCTION crm.content_version_no_delete()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'content-version-immutable: a version is a record of what was reviewed; withdraw it instead'
    USING ERRCODE = 'check_violation';
END
$$;
CREATE TRIGGER content_version_no_delete
  BEFORE DELETE ON crm.content_version
  FOR EACH ROW EXECUTE FUNCTION crm.content_version_no_delete();

/** Products and areas belong to the substance of a version, so they too change only in draft. */
CREATE OR REPLACE FUNCTION crm.content_version_child_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r record;
  st text;
BEGIN
  r := CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
  SELECT status INTO st FROM crm.content_version WHERE tenant_id = r.tenant_id AND id = r.version_id;
  -- Absent means the version is being created in this statement's transaction by somebody
  -- this policy cannot see, or does not exist: the composite key below answers that.
  IF st IS NOT NULL AND st <> 'draft' THEN
    RAISE EXCEPTION 'content-version-frozen: the products and areas of a % version cannot change', st
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN r;
END
$$;
CREATE TRIGGER content_version_product_guard
  BEFORE INSERT OR UPDATE OR DELETE ON crm.content_version_product
  FOR EACH ROW EXECUTE FUNCTION crm.content_version_child_guard();
CREATE TRIGGER content_version_area_guard
  BEFORE INSERT OR UPDATE OR DELETE ON crm.content_version_area
  FOR EACH ROW EXECUTE FUNCTION crm.content_version_child_guard();

/**
 * Approve a version, superseding the item's current one in the same transaction.
 *
 * The order is the partial unique index's: the old version leaves `approved` first, so the
 * index never sees two. Returns the superseded version's id, or NULL for a first approval.
 */
CREATE OR REPLACE FUNCTION crm.approve_content_version(p_version_id uuid, p_reviewer uuid, p_note text)
RETURNS uuid LANGUAGE plpgsql AS $$
DECLARE
  v crm.content_version%ROWTYPE;
  old_id uuid;
BEGIN
  SELECT * INTO v FROM crm.content_version WHERE id = p_version_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'content-version-not-found: no such version' USING ERRCODE = 'no_data_found';
  END IF;
  IF v.status <> 'in_review' THEN
    RAISE EXCEPTION 'content-version-transition: a % version cannot become approved', v.status
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE crm.content_version
     SET status = 'superseded', superseded_at = now(), superseded_by_version_id = v.id
   WHERE tenant_id = v.tenant_id AND item_id = v.item_id AND status = 'approved'
   RETURNING id INTO old_id;
  UPDATE crm.content_version
     SET status = 'approved', decided_by = p_reviewer, decided_at = now(), approved_at = now(),
         review_note = nullif(trim(coalesce(p_note, '')), '')
   WHERE id = v.id;
  RETURN old_id;
END
$$;
