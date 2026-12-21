-- 0143_a_library_is_erasable_and_registered.sql
--
-- The content library, part four: the registers every tenant-scoped table answers to
-- (docs/ADR-0014).
--
-- 1. THE ERASURE CAN REMOVE WHAT THE APP REFUSES TO DELETE. 0140-0142 refuse DELETE on a version,
--    a review event, a complete file's chunks and a presentation, because each is a record a
--    reviewer or an inspector reads. A tenant erasure (0051) removes rows with a plain DELETE at
--    trigger depth 1 and runs only once the tenant is `erp_deleted` (0050 makes that state
--    terminal) — so each guard steps aside for exactly that tenant state and no other. That is
--    0061's argument for not guarding a DELETE at all, narrowed: the everyday refusal stays.
--
-- 2. THE DISPOSITION IS UNDECIDED, WITH THE QUESTION. Approved promotional material and the
--    record of its certification are kept for a period after last use under most industry codes,
--    and what was shown to which doctor is part of the visit record, which is itself undecided
--    (0051). Those are Compliance's questions, asked below, not answers this migration may give.
--
-- 3. THE ERP REFERENCE. A version names products by ERP item id; registered like 0094's.

CREATE OR REPLACE FUNCTION crm.content_tenant_erasing(p_tenant_id uuid)
RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM crm.tenant t WHERE t.tenant_id = p_tenant_id AND t.status = 'erp_deleted');
$$;

CREATE OR REPLACE FUNCTION crm.content_version_no_delete()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF crm.content_tenant_erasing(OLD.tenant_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'content-version-immutable: a version is a record of what was reviewed; withdraw it instead'
    USING ERRCODE = 'check_violation';
END
$$;

CREATE OR REPLACE FUNCTION crm.content_review_event_append_only()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND crm.content_tenant_erasing(OLD.tenant_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'content-review-event-immutable: the review log is append-only'
    USING ERRCODE = 'check_violation';
END
$$;

-- The child guard of 0140: products and areas of a frozen version, except under erasure.
CREATE OR REPLACE FUNCTION crm.content_version_child_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r record;
  st text;
BEGIN
  r := CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
  IF TG_OP = 'DELETE' AND crm.content_tenant_erasing(OLD.tenant_id) THEN RETURN OLD; END IF;
  SELECT status INTO st FROM crm.content_version WHERE tenant_id = r.tenant_id AND id = r.version_id;
  IF st IS NOT NULL AND st <> 'draft' THEN
    RAISE EXCEPTION 'content-version-frozen: the products and areas of a % version cannot change', st
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN r;
END
$$;

-- The file, chunk and presentation guards of 0141 and 0142: a DELETE under erasure skips them
-- (the WHEN clause), everything else is decided by the guard as written.
DROP TRIGGER content_file_guard ON crm.content_file;
CREATE TRIGGER content_file_guard
  BEFORE INSERT OR UPDATE ON crm.content_file
  FOR EACH ROW EXECUTE FUNCTION crm.content_file_guard();
CREATE TRIGGER content_file_delete_guard
  BEFORE DELETE ON crm.content_file
  FOR EACH ROW WHEN (NOT crm.content_tenant_erasing(OLD.tenant_id))
  EXECUTE FUNCTION crm.content_file_guard();

DROP TRIGGER content_chunk_guard ON crm.content_chunk;
CREATE TRIGGER content_chunk_guard
  BEFORE INSERT OR UPDATE ON crm.content_chunk
  FOR EACH ROW EXECUTE FUNCTION crm.content_chunk_guard();
CREATE TRIGGER content_chunk_delete_guard
  BEFORE DELETE ON crm.content_chunk
  FOR EACH ROW WHEN (NOT crm.content_tenant_erasing(OLD.tenant_id))
  EXECUTE FUNCTION crm.content_chunk_guard();

DROP TRIGGER content_presentation_guard ON crm.content_presentation;
CREATE TRIGGER content_presentation_guard
  BEFORE INSERT OR UPDATE ON crm.content_presentation
  FOR EACH ROW EXECUTE FUNCTION crm.content_presentation_guard();
CREATE TRIGGER content_presentation_delete_guard
  BEFORE DELETE ON crm.content_presentation
  FOR EACH ROW WHEN (NOT crm.content_tenant_erasing(OLD.tenant_id))
  EXECUTE FUNCTION crm.content_presentation_guard();

DROP TRIGGER content_presentation_slide_guard ON crm.content_presentation_slide;
CREATE TRIGGER content_presentation_slide_guard
  BEFORE INSERT OR UPDATE ON crm.content_presentation_slide
  FOR EACH ROW EXECUTE FUNCTION crm.content_presentation_slide_guard();
CREATE TRIGGER content_presentation_slide_delete_guard
  BEFORE DELETE ON crm.content_presentation_slide
  FOR EACH ROW WHEN (NOT crm.content_tenant_erasing(OLD.tenant_id))
  EXECUTE FUNCTION crm.content_presentation_slide_guard();

COMMENT ON TABLE crm.content_item IS
  'A piece of promotional or educational material by marketing''s code (0140, docs/ADR-0014): its kind and language.';
COMMENT ON TABLE crm.content_version IS
  'A reviewed version of a content item (0140): draft, in_review, approved, superseded or withdrawn. Frozen once out of draft; approved by somebody other than its author or submitter; expired by its dates, never by a status.';
COMMENT ON TABLE crm.content_review_event IS
  'Every review act on a content version, append-only (0140).';
COMMENT ON TABLE crm.content_file IS
  'A file of a content version (0141): its declared type, size and SHA-256, complete only once the database has hashed the uploaded chunks.';
COMMENT ON TABLE crm.content_chunk IS
  'The bytes of a content file in 512 KiB chunks (0141). Fixed once the file is complete.';
COMMENT ON TABLE crm.content_presentation IS
  'One sitting of presentation mode at a visit (0142), recorded on the device and immutable once written.';
COMMENT ON TABLE crm.content_presentation_slide IS
  'What was on the screen, in order and for how long, with the version''s standing at that moment (0142).';

INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES
  ('content_item', 'undecided', NULL, NULL, NULL,
   'Marketing''s catalogue of promotional and educational material. Follows the decision on content_version, whose items they are.', NULL, NULL),
  ('content_version', 'undecided', NULL, NULL, NULL,
   'Each version of a piece of promotional material, with who wrote it and who certified it. Industry codes require the certificate and the certified material to be kept for a period after last use: does that obligation survive the tenant leaving, and for how long?', NULL, NULL),
  ('content_version_product', 'undecided', NULL, NULL, NULL,
   'The products a version of promotional material is about. Follows content_version.', NULL, NULL),
  ('content_version_area', 'undecided', NULL, NULL, NULL,
   'The therapeutic areas a version of promotional material is about. Follows content_version.', NULL, NULL),
  ('content_review_event', 'undecided', NULL, NULL, NULL,
   'The medical and regulatory review log of promotional material — the certification record itself. Follows content_version, and is the half an inspector asks for.', NULL, NULL),
  ('content_file', 'undecided', NULL, NULL, NULL,
   'The files of a certified version. If the certification record is retained, is the certified material itself retained with it, or only its SHA-256?', NULL, NULL),
  ('content_chunk', 'undecided', NULL, NULL, NULL,
   'The bytes of the certified material. Follows content_file; the largest rows in the schema, so the answer has a storage cost.', NULL, NULL),
  ('content_presentation', 'undecided', NULL, NULL, NULL,
   'Which material a rep showed at a visit, and when. Part of the visit record, so it follows the visit decision, including whether anonymisation is an option.', NULL, NULL),
  ('content_presentation_slide', 'undecided', NULL, NULL, NULL,
   'Which pages were shown at a visit and for how long, with the material''s standing at the time. Follows content_presentation.', NULL, NULL)
ON CONFLICT (table_name) DO NOTHING;

INSERT INTO crm.erp_reference_register
  (source_table, source_column, kind, erp_entity, verifiable_against, verify_column, question, note, declared_by)
VALUES
  ('content_version_product', 'erp_item_id', 'reference', 'Item', 'product_snapshot', 'erp_item_id', NULL,
   'A product a version of promotional material is about (0140). An orphan is an item the ERP no longer publishes; the version keeps it so its history still says what it was about.', 'crm:0143')
ON CONFLICT (source_table, source_column) DO NOTHING;
