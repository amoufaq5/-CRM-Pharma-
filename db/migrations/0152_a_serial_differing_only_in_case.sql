-- docs/ADR-0016: two units of one lot whose serials differ only in case.
--
-- A GS1 serial (AI 21) is case-sensitive, so the CRM does not fold `a-1001` into `A-1001`: they may
-- be two units, and uppercasing would name one the warehouse never issued. But inside ONE lot a
-- case-only difference is far more often one label misread than two units, and once both are
-- registered every later movement has to guess which the rep meant. So registering a unit whose
-- serial differs from one already on its lot only in case is refused, by name, and the rep
-- re-reads the label. Units already registered are left as they are: this refuses the next one.
--
-- Not a unique index on lower(serial): an existing lot may already hold such a pair, and the
-- index would refuse to build rather than refuse the next registration.

CREATE INDEX idx_sample_unit_serial_folded ON crm.sample_unit (tenant_id, lot_id, lower(serial));

CREATE FUNCTION crm.sample_unit_vet_serial_case() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  existing text;
BEGIN
  SELECT u.serial INTO existing
    FROM crm.sample_unit u
   WHERE u.tenant_id = NEW.tenant_id AND u.lot_id = NEW.lot_id
     AND lower(u.serial) = lower(NEW.serial) AND u.serial <> NEW.serial
   LIMIT 1;
  IF existing IS NOT NULL THEN
    RAISE EXCEPTION 'sample-unit-serial-case: lot % already has a unit with serial %, which differs from % only in case; serials are case-sensitive, so re-read the label',
      NEW.lot_id, existing, NEW.serial
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER sample_unit_vet_serial_case
  BEFORE INSERT OR UPDATE OF serial ON crm.sample_unit
  FOR EACH ROW EXECUTE FUNCTION crm.sample_unit_vet_serial_case();
