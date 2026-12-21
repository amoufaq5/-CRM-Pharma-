-- 0142_what_was_shown_at_a_visit.sql
--
-- The content library, part three: the record of what a rep showed a doctor (docs/ADR-0014).
--
-- A PRESENTATION is one sitting of presentation mode, launched from a visit: which items, which
-- pages, in what order, and for how long each was on the screen. It is recorded on the DEVICE,
-- often with no signal, under an id the device mints, and it arrives through the outbox like a
-- visit does — so it is upserted by that id, and a replay of the same body is the same row.
--
-- IT IS A RECORD OF WHAT HAPPENED, NOT A REQUEST. So the server accepts a presentation of a
-- version that has since been withdrawn — a rep on a plane presented it before their tablet
-- heard — and records, per slide, what standing the version had at the moment it was shown
-- (`standing`). Refusing it would not un-show the leaflet; it would only lose the evidence that
-- it was shown, which is exactly what a compliance reviewer looking for off-label use needs.
-- `standing` is computed here, from the version's own approval, supersession and withdrawal
-- instants and its dates, and never taken from the device.
--
-- IMMUTABLE ONCE WRITTEN. A second body under the same id is refused (the route compares the
-- hash of the canonical body); the rows themselves refuse UPDATE and DELETE.

CREATE TABLE crm.content_presentation (
  id              uuid PRIMARY KEY,
  tenant_id       uuid NOT NULL,
  rep_profile_id  uuid NOT NULL,
  visit_id        uuid NOT NULL,
  started_at      timestamptz NOT NULL,
  ended_at        timestamptz NOT NULL,
  -- SHA-256 of the canonical body the device sent, so a replay can be told from a rewrite.
  body_sha256     char(64) NOT NULL CHECK (body_sha256 ~ '^[0-9a-f]{64}$'),
  recorded_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT content_presentation_tenant_key UNIQUE (tenant_id, id),
  CONSTRAINT content_presentation_times CHECK (ended_at >= started_at AND ended_at - started_at <= interval '12 hours'),
  CONSTRAINT content_presentation_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT content_presentation_visit_id_fkey
    FOREIGN KEY (tenant_id, visit_id) REFERENCES crm.visit (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT content_presentation_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);
CREATE INDEX idx_content_presentation_visit ON crm.content_presentation (tenant_id, visit_id);
CREATE INDEX idx_content_presentation_rep ON crm.content_presentation (tenant_id, rep_profile_id, started_at DESC);
SELECT crm.apply_tenant_isolation('crm.content_presentation');

CREATE TABLE crm.content_presentation_slide (
  tenant_id        uuid NOT NULL,
  presentation_id  uuid NOT NULL,
  position         integer NOT NULL CHECK (position BETWEEN 1 AND 1000),
  version_id       uuid NOT NULL,
  -- The page of a slide sequence (1-based). NULL for a whole-item view: a PDF shown in the
  -- device's own viewer, whose page the app cannot see, a single image, or a film.
  page             integer CHECK (page IS NULL OR page BETWEEN 1 AND 200),
  shown_ms         integer NOT NULL CHECK (shown_ms BETWEEN 0 AND 43200000),
  standing         text NOT NULL CHECK (standing IN ('approved', 'superseded', 'withdrawn', 'out_of_date', 'not_approved')),
  PRIMARY KEY (tenant_id, presentation_id, position),
  CONSTRAINT content_presentation_slide_presentation_id_fkey
    FOREIGN KEY (tenant_id, presentation_id) REFERENCES crm.content_presentation (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT content_presentation_slide_version_id_fkey
    FOREIGN KEY (tenant_id, version_id) REFERENCES crm.content_version (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT content_presentation_slide_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);
CREATE INDEX idx_content_presentation_slide_version ON crm.content_presentation_slide (tenant_id, version_id);
SELECT crm.apply_tenant_isolation('crm.content_presentation_slide');

/**
 * A presentation is the presenting rep's, at a visit of theirs that happened or is happening —
 * never a cancelled or missed one, which by its own record did not take place.
 */
CREATE OR REPLACE FUNCTION crm.content_presentation_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  vis crm.visit%ROWTYPE;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'content-presentation-immutable: a presentation is a record of what was shown and is never changed'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO vis FROM crm.visit WHERE tenant_id = NEW.tenant_id AND id = NEW.visit_id;
  IF NOT FOUND THEN
    RETURN NEW; -- the composite key refuses it
  END IF;
  IF vis.rep_profile_id <> NEW.rep_profile_id THEN
    RAISE EXCEPTION 'content-presentation-not-your-visit: a presentation is recorded at the presenting rep''s own visit'
      USING ERRCODE = 'check_violation';
  END IF;
  IF vis.status IN ('cancelled', 'missed') THEN
    RAISE EXCEPTION 'content-presentation-visit-%: the visit is recorded as %, so nothing was shown at it', vis.status, vis.status
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER content_presentation_guard
  BEFORE INSERT OR UPDATE OR DELETE ON crm.content_presentation
  FOR EACH ROW EXECUTE FUNCTION crm.content_presentation_guard();

/**
 * Each slide's standing, computed from the version as it stood when the presentation started,
 * and its page checked against the version's own pages.
 */
CREATE OR REPLACE FUNCTION crm.content_presentation_slide_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v crm.content_version%ROWTYPE;
  at timestamptz;
  pages integer;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    RAISE EXCEPTION 'content-presentation-immutable: a presentation is a record of what was shown and is never changed'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO v FROM crm.content_version WHERE tenant_id = NEW.tenant_id AND id = NEW.version_id;
  IF NOT FOUND THEN
    RETURN NEW; -- the composite key refuses it
  END IF;
  SELECT started_at INTO at FROM crm.content_presentation WHERE tenant_id = NEW.tenant_id AND id = NEW.presentation_id;
  IF NEW.page IS NOT NULL THEN
    SELECT count(*) INTO pages FROM crm.content_file
     WHERE tenant_id = NEW.tenant_id AND version_id = NEW.version_id AND role = 'page';
    IF NEW.page > pages THEN
      RAISE EXCEPTION 'content-presentation-page: version % has % page(s), not %', v.version_no, pages, NEW.page
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  NEW.standing := CASE
    WHEN v.approved_at IS NULL OR v.approved_at > at THEN 'not_approved'
    WHEN v.withdrawn_at IS NOT NULL AND v.withdrawn_at <= at THEN 'withdrawn'
    WHEN v.superseded_at IS NOT NULL AND v.superseded_at <= at THEN 'superseded'
    WHEN (at AT TIME ZONE 'UTC')::date NOT BETWEEN v.valid_from AND v.valid_until THEN 'out_of_date'
    ELSE 'approved' END;
  RETURN NEW;
END
$$;
CREATE TRIGGER content_presentation_slide_guard
  BEFORE INSERT OR UPDATE OR DELETE ON crm.content_presentation_slide
  FOR EACH ROW EXECUTE FUNCTION crm.content_presentation_slide_guard();
