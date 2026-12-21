-- docs/ADR-0016: an expiry write-off at a rep's ERP custody location is named, not silent.
--
-- The ERP now has a type for stock destroyed in a rep's custody (its ADR-0522 `destruction`), and
-- the CRM mirrors a witnessed destruction to it (0105). An expiry write-off has no witness, and the
-- ERP refuses a destruction without one — so mirroring it as a destruction would invent a witness.
-- It stays unmirrored, and is recorded with its own reason so the reconciliation can say why the
-- ERP still counts that stock and what takes it off (a witnessed destruction or a return).

ALTER TABLE crm.sample_movement_unmirrored DROP CONSTRAINT sample_movement_unmirrored_reason_check;
ALTER TABLE crm.sample_movement_unmirrored ADD CONSTRAINT sample_movement_unmirrored_reason_check
  CHECK (reason IN (
    'no_custody_location', 'counterparty_no_custody_location', 'no_witness',
    'rep_not_linked', 'witness_not_linked', 'unwitnessed_write_off'));
