-- 0200_places_captured_offline.sql
--
-- Places captured offline, and the reason an import pinned a practice (docs/ADR-0020).
--
-- Two things change on `crm.place_location` (0135), and nothing else in the schema does:
--
-- 1. AN IMPORT KEEPS ITS REASON. `POST /v1/admin/places/import` has required a reason of at least
--    ten characters since 0135 and checked it, then thrown it away: the pin recorded the importing
--    administrator and `source = 'import'`, and nothing said why the spreadsheet was loaded. The
--    reason is now a column of each pin an import writes, shown in the pin's history beside who
--    imported it and when. Required on every NEW import row (by the guard below, so the psql
--    prompt meets it too) and absent on a field capture (a CHECK) — a rep standing at the practice
--    is the reason. Pins imported before this migration keep NULL: their reason was never stored
--    and inventing one would be worse than saying so, which the screen does.
--
-- 2. A PIN CAPTURED OFFLINE KEEPS ITS CAPTURE TIME. A rep in a basement clinic pins the practice
--    with no signal; the device queues it and sends it hours later (ADR-0020). `captured_at` has
--    always defaulted to the moment the row was written, which for a queued pin is the moment the
--    signal came back. The API now writes the device's capture time instead, and `created_at`
--    keeps saying when the server received it — the gap between the two is what "captured
--    offline" means, and nothing needs a second column to say it. A capture time in the future is
--    refused here: a device with a wrong clock must not date a pin tomorrow.
--
-- NOTHING ELSE MOVES. Pins, pharmacies and prescriber links queued offline are decided against the
-- register as it is when they arrive, by the same rules a live write meets (0135, 0137): the
-- four-eyed move, the duplicate licence, the namesake within 75 m, the territory a link needs. The
-- rows a replay writes are ordinary rows under the device-minted id the queue carries, so a replay
-- of a batch whose reply was lost finds them and answers the same outcome again.

ALTER TABLE crm.place_location
  ADD COLUMN import_reason text
    CHECK (import_reason IS NULL OR length(trim(import_reason)) BETWEEN 10 AND 1000);

-- A field capture carries no import reason; the guard below requires one on a new import row.
ALTER TABLE crm.place_location
  ADD CONSTRAINT place_location_import_reason_only_import CHECK (source = 'import' OR import_reason IS NULL);

COMMENT ON COLUMN crm.place_location.import_reason IS
  'Why the import that wrote this pin was run (0200). Required on an import written since 0200; NULL on a field capture and on imports before it.';

/**
 * 0135's guard, with the two rules above: a new import row states its reason, a capture is not
 * dated in the future, and the reason is part of what a pin IS — fixed once written, like who
 * captured it and how.
 */
CREATE OR REPLACE FUNCTION crm.place_location_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  c crm.place_location_change%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'place-location-not-deletable: a place keeps its pin; move it through a proposal'
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.last_change_id IS NOT NULL THEN
      RAISE EXCEPTION 'place-location-first: a first location is captured, not approved' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.source = 'import' AND NEW.import_reason IS NULL THEN
      RAISE EXCEPTION 'place-location-import-reason: a pin written by an import records why the import was run'
        USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.captured_at > now() + interval '5 minutes' THEN
      RAISE EXCEPTION 'place-location-captured-future: a pin cannot have been captured after it reached the server (check the device''s clock)'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.place_kind, NEW.erp_account_id, NEW.erp_contact_id, NEW.pharmacy_id, NEW.source,
      NEW.captured_by, NEW.captured_at, NEW.created_at, NEW.import_reason)
     IS DISTINCT FROM
     (OLD.id, OLD.place_kind, OLD.erp_account_id, OLD.erp_contact_id, OLD.pharmacy_id, OLD.source,
      OLD.captured_by, OLD.captured_at, OLD.created_at, OLD.import_reason) THEN
    RAISE EXCEPTION 'place-location-identity: which place a pin belongs to, who first set it, and why an import set it, are fixed'
      USING ERRCODE = 'check_violation';
  END IF;

  IF (NEW.latitude, NEW.longitude, NEW.accuracy_m, NEW.address)
     IS NOT DISTINCT FROM (OLD.latitude, OLD.longitude, OLD.accuracy_m, OLD.address)
     AND NEW.last_change_id IS NOT DISTINCT FROM OLD.last_change_id THEN
    NEW.updated_at := now();
    RETURN NEW;
  END IF;

  IF NEW.last_change_id IS NULL OR NEW.last_change_id IS NOT DISTINCT FROM OLD.last_change_id THEN
    RAISE EXCEPTION 'place-location-needs-approval: moving a pin takes an approved proposal'
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT * INTO c FROM crm.place_location_change
   WHERE tenant_id = NEW.tenant_id AND id = NEW.last_change_id
   FOR UPDATE;
  IF NOT FOUND OR c.place_location_id <> NEW.id OR c.status <> 'approved' OR c.applied_at IS NOT NULL
     OR (c.latitude, c.longitude, c.accuracy_m, c.address) IS DISTINCT FROM
        (NEW.latitude, NEW.longitude, NEW.accuracy_m, NEW.address) THEN
    RAISE EXCEPTION 'place-location-needs-approval: the proposal named is not an approved, unspent change to exactly these coordinates'
      USING ERRCODE = 'check_violation';
  END IF;
  UPDATE crm.place_location_change SET applied_at = now()
   WHERE tenant_id = NEW.tenant_id AND id = c.id;
  NEW.updated_at := now();
  RETURN NEW;
END
$$;
