-- 0141_the_bytes_a_rep_shows.sql
--
-- The content library, part two: the files of a version and where their bytes live
-- (docs/ADR-0014).
--
-- WHY NOT `crm.attachment` (0033). That table is built for one evidence file per subject — a
-- signature, a receipt — capped at 512 KiB because the bytes travel base64 in one JSON body under
-- the API's 1 MiB cap, with supersession per subject and an access log per read. A brochure is
-- tens of megabytes, a slide deck is an ordered set of images, a film is larger still, and a rep's
-- tablet reads every file of every approved item once a week. Widening the attachment cap would
-- have broken the argument 0033's cap is built on (one request, one file); bending its
-- one-current-row-per-subject rule to hold forty pages would have broken the other.
--
-- So the same decision about WHERE — Postgres `bytea`, because this deployment has no durable
-- filesystem and the erasure covers what is in the tables — and a different decision about HOW:
-- a file is split into CHUNKS of 512 KiB, uploaded and downloaded one chunk per request. 512 KiB
-- of base64 is 699,052 bytes, under the 1 MiB body cap with room for the envelope, and a rep's
-- download resumes at the chunk it lost rather than at the start of a 20 MiB PDF.
--
-- THE HASH IS THE UPLOADER'S CLAIM UNTIL THE DATABASE HAS CHECKED IT. A file is declared with
-- its size and SHA-256 and the number of chunks follows from the size; it is `complete` only when
-- every chunk is present and the hash of their concatenation, computed here by `sha256()`, equals
-- the declaration. A device that downloads it checks the same hash again before it caches it.
--
-- CAPS, by type, in the CHECK below: a PDF 25 MiB, an image 5 MiB, a video 50 MiB, and a whole
-- version 100 MiB with at most 200 pages. A tablet holds every approved item a rep details; a
-- library of a dozen 100 MiB items is already more than many devices will give a web app. A film
-- longer than that belongs on a video host (`content_version.external_video_url`).

CREATE TABLE crm.content_file (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL,
  version_id    uuid NOT NULL,
  -- `document` is the PDF itself; `page` one image of a slide sequence or one page of a PDF
  -- rendered for a device that cannot show PDFs; `video` the film; `poster` its still frame.
  role          text NOT NULL CHECK (role IN ('document', 'page', 'video', 'poster')),
  -- Order among the pages; 1 for every other role.
  position      integer NOT NULL DEFAULT 1 CHECK (position BETWEEN 1 AND 200),
  file_name     text CHECK (file_name IS NULL OR length(file_name) BETWEEN 1 AND 200),
  content_type  text NOT NULL CHECK (content_type IN
                  ('application/pdf', 'image/png', 'image/jpeg', 'image/webp', 'video/mp4', 'video/webm')),
  byte_size     bigint NOT NULL CHECK (byte_size >= 1),
  sha256        char(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  chunk_size    integer NOT NULL DEFAULT 524288 CHECK (chunk_size = 524288),
  chunk_count   integer GENERATED ALWAYS AS (((byte_size + 524287) / 524288)::integer) STORED,
  completed_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT content_file_tenant_key UNIQUE (tenant_id, id),
  CONSTRAINT content_file_position_key UNIQUE (tenant_id, version_id, role, position),
  CONSTRAINT content_file_size_cap CHECK (
    byte_size <= CASE content_type
                   WHEN 'application/pdf' THEN 26214400
                   WHEN 'video/mp4' THEN 52428800
                   WHEN 'video/webm' THEN 52428800
                   ELSE 5242880 END),
  -- Which types each role admits.
  CONSTRAINT content_file_role_type CHECK (
       (role = 'document' AND content_type = 'application/pdf')
    OR (role IN ('page', 'poster') AND content_type IN ('image/png', 'image/jpeg', 'image/webp'))
    OR (role = 'video' AND content_type IN ('video/mp4', 'video/webm'))),
  CONSTRAINT content_file_single_position CHECK (role = 'page' OR position = 1),
  CONSTRAINT content_file_version_id_fkey
    FOREIGN KEY (tenant_id, version_id) REFERENCES crm.content_version (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT content_file_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);
CREATE INDEX idx_content_file_version ON crm.content_file (tenant_id, version_id, role, position);
SELECT crm.apply_tenant_isolation('crm.content_file');

CREATE TABLE crm.content_chunk (
  tenant_id  uuid NOT NULL,
  file_id    uuid NOT NULL,
  n          integer NOT NULL CHECK (n >= 0),
  bytes      bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 524288),
  PRIMARY KEY (tenant_id, file_id, n),
  CONSTRAINT content_chunk_file_id_fkey
    FOREIGN KEY (tenant_id, file_id) REFERENCES crm.content_file (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT content_chunk_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT
);
-- Already compressed media; TOAST's compression would spend CPU for nothing.
ALTER TABLE crm.content_chunk ALTER COLUMN bytes SET STORAGE EXTERNAL;
SELECT crm.apply_tenant_isolation('crm.content_chunk');

/**
 * Files are added, replaced and removed only while their version is a draft, and a file that is
 * complete never changes. Also holds the per-version budget: 200 pages, 100 MiB.
 */
CREATE OR REPLACE FUNCTION crm.content_file_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  r crm.content_file%ROWTYPE;
  st text;
  total bigint;
  pages integer;
BEGIN
  r := CASE TG_OP WHEN 'DELETE' THEN OLD ELSE NEW END;
  SELECT status INTO st FROM crm.content_version WHERE tenant_id = r.tenant_id AND id = r.version_id;
  IF TG_OP = 'UPDATE' THEN
    IF NEW.version_id <> OLD.version_id OR NEW.role <> OLD.role OR NEW.position <> OLD.position
       OR NEW.content_type <> OLD.content_type OR NEW.byte_size <> OLD.byte_size OR NEW.sha256 <> OLD.sha256
       OR NEW.file_name IS DISTINCT FROM OLD.file_name OR (OLD.completed_at IS NOT NULL AND NEW.completed_at IS DISTINCT FROM OLD.completed_at) THEN
      RAISE EXCEPTION 'content-file-immutable: a file''s declaration never changes; remove it and add another'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.completed_at IS NOT NULL AND OLD.completed_at IS NULL THEN
      -- chunk_count is a stored generated column, which a BEFORE trigger reads as NULL,
      -- so the count is computed here from byte_size.
      IF (SELECT count(*) FROM crm.content_chunk c WHERE c.tenant_id = NEW.tenant_id AND c.file_id = NEW.id) <> (NEW.byte_size + 524287) / 524288 THEN
        RAISE EXCEPTION 'content-file-incomplete: % of % chunks are uploaded',
          (SELECT count(*) FROM crm.content_chunk c WHERE c.tenant_id = NEW.tenant_id AND c.file_id = NEW.id), (NEW.byte_size + 524287) / 524288
          USING ERRCODE = 'check_violation';
      END IF;
      IF encode(sha256((SELECT string_agg(c.bytes, ''::bytea ORDER BY c.n) FROM crm.content_chunk c
                         WHERE c.tenant_id = NEW.tenant_id AND c.file_id = NEW.id)), 'hex') <> NEW.sha256 THEN
        RAISE EXCEPTION 'content-file-hash-mismatch: the uploaded bytes do not hash to the declared SHA-256'
          USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF st IS NOT NULL AND st <> 'draft' THEN
    RAISE EXCEPTION 'content-version-frozen: the files of a % version cannot change', st USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.completed_at IS NOT NULL THEN
      RAISE EXCEPTION 'content-file-incomplete: a file is complete only once its chunks are uploaded'
        USING ERRCODE = 'check_violation';
    END IF;
    SELECT coalesce(sum(byte_size), 0) + NEW.byte_size, count(*) FILTER (WHERE role = 'page') + (NEW.role = 'page')::int
      INTO total, pages
      FROM crm.content_file WHERE tenant_id = NEW.tenant_id AND version_id = NEW.version_id;
    IF total > 104857600 THEN
      RAISE EXCEPTION 'content-version-too-large: the files of one version may total 100 MiB; this one would hold % bytes', total
        USING ERRCODE = 'check_violation';
    END IF;
    IF pages > 200 THEN
      RAISE EXCEPTION 'content-version-too-many-pages: a version holds at most 200 pages' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN r;
END
$$;
CREATE TRIGGER content_file_guard
  BEFORE INSERT OR UPDATE OR DELETE ON crm.content_file
  FOR EACH ROW EXECUTE FUNCTION crm.content_file_guard();

/**
 * A chunk lands only in an incomplete file, at an index the file has, with exactly the length
 * that index must have — every chunk is full but the last. Once the file is complete its chunks
 * are fixed: a changed byte after the hash was checked would serve a file nobody verified.
 */
CREATE OR REPLACE FUNCTION crm.content_chunk_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  f crm.content_file%ROWTYPE;
  expected integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- Allowed only while the file is being uploaded, or with the file itself (the cascade
    -- runs after the file's own guard has allowed the delete, and then the row is gone).
    SELECT * INTO f FROM crm.content_file WHERE tenant_id = OLD.tenant_id AND id = OLD.file_id;
    IF FOUND AND f.completed_at IS NOT NULL THEN
      RAISE EXCEPTION 'content-chunk-immutable: the chunks of a complete file never change' USING ERRCODE = 'check_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'content-chunk-immutable: a chunk is written once; remove the file and upload it again'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO f FROM crm.content_file WHERE tenant_id = NEW.tenant_id AND id = NEW.file_id;
  IF NOT FOUND THEN
    RETURN NEW; -- the composite key refuses it
  END IF;
  IF f.completed_at IS NOT NULL THEN
    RAISE EXCEPTION 'content-chunk-immutable: the file is already complete' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.n >= f.chunk_count THEN
    RAISE EXCEPTION 'content-chunk-out-of-range: the file has % chunks, numbered from 0', f.chunk_count
      USING ERRCODE = 'check_violation';
  END IF;
  expected := CASE WHEN NEW.n = f.chunk_count - 1 THEN (f.byte_size - (f.chunk_count - 1)::bigint * f.chunk_size)::integer
                   ELSE f.chunk_size END;
  IF octet_length(NEW.bytes) <> expected THEN
    RAISE EXCEPTION 'content-chunk-length: chunk % must be % bytes, not %', NEW.n, expected, octet_length(NEW.bytes)
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER content_chunk_guard
  BEFORE INSERT OR UPDATE OR DELETE ON crm.content_chunk
  FOR EACH ROW EXECUTE FUNCTION crm.content_chunk_guard();

/**
 * The full readiness check, replacing 0140's metadata-only form: the metadata, then the files.
 *
 * Each kind of item says what it must carry:
 *   pdf     — one complete PDF document; pages are optional (shown where a device cannot render PDFs)
 *   slides  — at least one page; a PDF handout is optional
 *   image   — exactly one page
 *   video   — a video file or an external link, not both; a poster is optional
 */
CREATE OR REPLACE FUNCTION crm.content_version_unready(p_version_id uuid)
RETURNS text LANGUAGE plpgsql STABLE AS $$
DECLARE
  v crm.content_version%ROWTYPE;
  k text;
  docs integer;
  pages integer;
  videos integer;
  posters integer;
  incomplete integer;
BEGIN
  SELECT * INTO v FROM crm.content_version WHERE id = p_version_id;
  IF NOT FOUND THEN RETURN 'no such version'; END IF;
  SELECT kind INTO k FROM crm.content_item WHERE tenant_id = v.tenant_id AND id = v.item_id;
  IF NOT EXISTS (SELECT 1 FROM crm.content_version_product p WHERE p.tenant_id = v.tenant_id AND p.version_id = v.id)
     AND NOT EXISTS (SELECT 1 FROM crm.content_version_area a WHERE a.tenant_id = v.tenant_id AND a.version_id = v.id) THEN
    RETURN 'name at least one product or therapeutic area, so the library can show it to the reps who detail them';
  END IF;
  SELECT count(*) FILTER (WHERE role = 'document'), count(*) FILTER (WHERE role = 'page'),
         count(*) FILTER (WHERE role = 'video'), count(*) FILTER (WHERE role = 'poster'),
         count(*) FILTER (WHERE completed_at IS NULL)
    INTO docs, pages, videos, posters, incomplete
    FROM crm.content_file WHERE tenant_id = v.tenant_id AND version_id = v.id;
  IF incomplete > 0 THEN
    RETURN format('%s file(s) are still uploading; finish or remove them', incomplete);
  END IF;
  IF k = 'pdf' AND (docs <> 1 OR videos + posters > 0) THEN
    RETURN 'a PDF item carries exactly one PDF document (and, optionally, its pages as images)';
  ELSIF k = 'slides' AND (pages < 1 OR videos + posters > 0) THEN
    RETURN 'a slide item carries at least one page image';
  ELSIF k = 'image' AND (pages <> 1 OR docs + videos + posters > 0) THEN
    RETURN 'an image item carries exactly one image';
  ELSIF k = 'video' AND (docs + pages > 0 OR (videos = 1) = (v.external_video_url IS NOT NULL) OR videos > 1) THEN
    RETURN 'a video item carries one video file or an external link, not both';
  END IF;
  IF k <> 'video' AND v.external_video_url IS NOT NULL THEN
    RETURN 'only a video item may link to an external video';
  END IF;
  RETURN NULL;
END
$$;
