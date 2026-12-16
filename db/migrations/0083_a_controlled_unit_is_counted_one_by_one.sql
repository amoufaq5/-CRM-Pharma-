-- 0083_a_controlled_unit_is_counted_one_by_one.sql
--
-- Unit-level custody for controlled lots. 0017 flagged `sample_lot.controlled` "so the gap is
-- visible in the data rather than only in a document"; this closes the gap it named.
--
-- A controlled substance is accountable unit by unit, not by quantity: an inspector asks where
-- pack SN-0042 is, and "the rep held twelve and now holds eleven" is not an answer. So every
-- unit of a controlled lot carries a serial, every ledger movement of a controlled lot names
-- the units it moved, and the database refuses a commit in which the two disagree.
--
-- THE RULE, IN ONE SENTENCE: for a controlled lot, a movement of N units names exactly N
-- serials, and after every transaction each rep's on-hand and in-transit balance equals the
-- number of units they are accountable for in that state. It is enforced by a DEFERRED
-- constraint trigger, because a movement and its units are written by separate statements
-- in one transaction and only the commit can see both.
--
-- What it does not do, and docs/ADR-0005 says so: serials are entered by the rep at the moment
-- of receipt, because the ERP's StockMovement cannot carry them (ERP follow-up F2). The
-- quantity is still bounded by what the ERP issued, so a rep cannot add units — only name the
-- ones they received.

-- A controlled promotional item is a contradiction, and the expiry sweep writes off promo
-- material unattended (0030), which would fail for a controlled lot at commit and take the
-- whole night's sweep with it. NOT VALID for the rows that predate this; none should exist.
ALTER TABLE crm.sample_lot ADD CONSTRAINT sample_lot_controlled_is_a_drug
  CHECK (NOT controlled OR material_kind = 'drug_sample') NOT VALID;

CREATE TABLE crm.sample_unit (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  lot_id                uuid NOT NULL,
  serial                text NOT NULL CHECK (serial ~ '^[A-Za-z0-9._/-]{1,64}$'),
  -- registered: known, in nobody's custody yet. The rest are what the ledger did to it.
  status                text NOT NULL DEFAULT 'registered' CHECK (status IN
                          ('registered', 'held', 'in_transit', 'disbursed', 'returned',
                           'destroyed', 'written_off', 'missing')),
  -- Whoever is accountable for it now; for a unit that has left custody, whoever was last.
  holder_rep_profile_id uuid,
  registered_at         timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sample_unit_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT sample_unit_lot_id_fkey
    FOREIGN KEY (tenant_id, lot_id) REFERENCES crm.sample_lot (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT sample_unit_holder_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, holder_rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT sample_unit_holder_known CHECK (status = 'registered' OR holder_rep_profile_id IS NOT NULL)
);
CREATE UNIQUE INDEX uq_sample_unit_serial ON crm.sample_unit (tenant_id, lot_id, serial);
CREATE INDEX idx_sample_unit_holder ON crm.sample_unit (tenant_id, holder_rep_profile_id, lot_id, status);
SELECT crm.apply_tenant_isolation('crm.sample_unit');

-- Which units each ledger movement moved, and who answered for each.
CREATE TABLE crm.sample_unit_movement (
  tenant_id                  uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  transaction_id             uuid NOT NULL,
  unit_id                    uuid NOT NULL,
  from_status                text NOT NULL,
  to_status                  text NOT NULL,
  -- The person who answers for the unit after this movement — the receiving rep for an
  -- arrival, the rep who let it go for a departure.
  accountable_rep_profile_id uuid NOT NULL,
  -- A destruction of a controlled unit is witnessed by a second person (ADR-0005).
  witness_rep_profile_id     uuid,
  recorded_at                timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, transaction_id, unit_id),
  CONSTRAINT sample_unit_movement_transaction_id_fkey
    FOREIGN KEY (tenant_id, transaction_id) REFERENCES crm.sample_transaction (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT sample_unit_movement_unit_id_fkey
    FOREIGN KEY (tenant_id, unit_id) REFERENCES crm.sample_unit (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT sample_unit_movement_accountable_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, accountable_rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT sample_unit_movement_witness_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, witness_rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT sample_unit_movement_witness_is_another CHECK (
    witness_rep_profile_id IS NULL OR witness_rep_profile_id <> accountable_rep_profile_id
  )
);
CREATE INDEX idx_sample_unit_movement_unit ON crm.sample_unit_movement (tenant_id, unit_id);
SELECT crm.apply_tenant_isolation('crm.sample_unit_movement');

/**
 * Applies a unit's movement to the unit, refusing any move its current state does not allow.
 *
 * The transition is decided by the LEDGER KIND, which is 0018's single place direction is
 * decided — so a unit and the balance it belongs to cannot be told different stories.
 */
CREATE OR REPLACE FUNCTION crm.sample_unit_movement_apply()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  tx    record;
  u     record;
  want  text;      -- the state the unit must be in
  owner uuid;      -- whose it must be
  dest  text;      -- the state it moves to
  hold  uuid;      -- who answers for it afterwards
BEGIN
  SELECT * INTO tx FROM crm.sample_transaction WHERE id = NEW.transaction_id;
  SELECT * INTO u FROM crm.sample_unit WHERE id = NEW.unit_id FOR UPDATE;
  IF tx IS NULL OR u IS NULL THEN
    RAISE EXCEPTION 'unit movement names a transaction or unit that does not exist' USING ERRCODE = 'check_violation';
  END IF;
  IF u.lot_id <> tx.lot_id THEN
    RAISE EXCEPTION 'unit % is of another lot than movement %', u.serial, tx.id USING ERRCODE = 'check_violation';
  END IF;

  hold := tx.rep_profile_id;
  CASE tx.kind
    WHEN 'receipt'             THEN want := 'registered'; owner := NULL;                dest := 'held';
    WHEN 'adjustment_in'       THEN want := 'missing';    owner := tx.rep_profile_id;   dest := 'held';
    WHEN 'transfer_out'        THEN want := 'held';       owner := tx.rep_profile_id;   dest := 'in_transit';
    WHEN 'transfer_in'         THEN want := 'in_transit'; owner := tx.counterparty_rep_profile_id; dest := 'held';
    WHEN 'transfer_recall'     THEN want := 'in_transit'; owner := tx.rep_profile_id;   dest := 'held';
    WHEN 'disbursement'        THEN want := 'held';       owner := tx.rep_profile_id;   dest := 'disbursed';
    WHEN 'return_to_warehouse' THEN want := 'held';       owner := tx.rep_profile_id;   dest := 'returned';
    WHEN 'destruction'         THEN want := 'held';       owner := tx.rep_profile_id;   dest := 'destroyed';
    WHEN 'expiry_writeoff'     THEN want := 'held';       owner := tx.rep_profile_id;   dest := 'written_off';
    WHEN 'adjustment_out'      THEN want := 'held';       owner := tx.rep_profile_id;   dest := 'missing';
    ELSE RAISE EXCEPTION 'no unit rule for ledger kind %', tx.kind USING ERRCODE = 'check_violation';
  END CASE;

  -- An adjustment_in may also put a unit nobody knew of into custody — but only a REGISTERED
  -- one, never a unit somebody else holds.
  IF tx.kind = 'adjustment_in' AND u.status = 'registered' THEN want := 'registered'; owner := NULL; END IF;

  IF u.status <> want OR (owner IS NOT NULL AND u.holder_rep_profile_id IS DISTINCT FROM owner) THEN
    RAISE EXCEPTION 'unit % of lot % is % (held by %), so a % cannot move it',
      u.serial, tx.lot_id, u.status, COALESCE(u.holder_rep_profile_id::text, 'nobody'), tx.kind
      USING ERRCODE = 'check_violation';
  END IF;

  IF tx.kind = 'destruction' AND NEW.witness_rep_profile_id IS NULL THEN
    RAISE EXCEPTION 'destroying controlled unit % needs a witness who is not the rep', u.serial
      USING ERRCODE = 'check_violation';
  END IF;

  NEW.from_status := u.status;
  NEW.to_status := dest;
  NEW.accountable_rep_profile_id := hold;
  UPDATE crm.sample_unit SET status = dest, holder_rep_profile_id = hold, updated_at = now()
   WHERE id = u.id;
  RETURN NEW;
END
$$;

CREATE TRIGGER sample_unit_movement_apply
  BEFORE INSERT ON crm.sample_unit_movement
  FOR EACH ROW EXECUTE FUNCTION crm.sample_unit_movement_apply();

CREATE OR REPLACE FUNCTION crm.sample_unit_append_only()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'unit movements are append-only; a correction is a new movement' USING ERRCODE = 'check_violation';
END
$$;
CREATE TRIGGER sample_unit_movement_append_only
  BEFORE UPDATE OR DELETE ON crm.sample_unit_movement
  FOR EACH ROW EXECUTE FUNCTION crm.sample_unit_append_only();

CREATE OR REPLACE FUNCTION crm.sample_unit_guard()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND OLD.status <> 'registered' THEN
    RAISE EXCEPTION 'unit % has a custody history and cannot be deleted', OLD.serial USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.serial <> OLD.serial OR NEW.lot_id <> OLD.lot_id) THEN
    RAISE EXCEPTION 'a unit''s serial and lot are fixed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN COALESCE(NEW, OLD);
END
$$;
CREATE TRIGGER sample_unit_guard
  BEFORE UPDATE OR DELETE ON crm.sample_unit
  FOR EACH ROW EXECUTE FUNCTION crm.sample_unit_guard();

/**
 * An acceptance and a recall move the units the transfer moved — nobody re-enters them.
 *
 * The transfer_out named its units; the transfer_in and the transfer_recall that settle it
 * carry the same ones by construction. A rep accepting a transfer from a device never sees a
 * serial list to get wrong.
 */
CREATE OR REPLACE FUNCTION crm.sample_transaction_units_follow()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.kind NOT IN ('transfer_in', 'transfer_recall') THEN RETURN NEW; END IF;
  IF NOT (SELECT controlled FROM crm.sample_lot WHERE id = NEW.lot_id) THEN RETURN NEW; END IF;
  INSERT INTO crm.sample_unit_movement (tenant_id, transaction_id, unit_id, from_status, to_status,
                                        accountable_rep_profile_id)
  SELECT NEW.tenant_id, NEW.id, m.unit_id, '', '', NEW.rep_profile_id
    FROM crm.sample_unit_movement m
   WHERE m.tenant_id = NEW.tenant_id AND m.transaction_id = NEW.transfer_of;
  RETURN NEW;
END
$$;

CREATE TRIGGER sample_transaction_units_follow
  AFTER INSERT ON crm.sample_transaction
  FOR EACH ROW EXECUTE FUNCTION crm.sample_transaction_units_follow();

/**
 * THE RULE: a controlled movement names exactly its units, and the balances agree with them.
 *
 * Deferred to commit, because the movement and its unit rows are separate statements. Checks
 * the movement's own unit count, and then the holding of every rep the movement touched — the
 * on-hand and in-transit quantities against the units in those states — which is what makes
 * "counts reconcile per unit" a property of every committed transaction rather than of a report.
 */
CREATE OR REPLACE FUNCTION crm.sample_transaction_units_reconcile()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  is_controlled boolean;
  named   integer;
  r       uuid;
  h       record;
  held    integer;
  transit integer;
BEGIN
  SELECT controlled INTO is_controlled FROM crm.sample_lot WHERE id = NEW.lot_id;
  IF NOT is_controlled THEN RETURN NULL; END IF;

  IF NEW.quantity <> trunc(NEW.quantity) THEN
    RAISE EXCEPTION 'lot % is controlled and is counted in whole units; % is not one', NEW.lot_id, NEW.quantity
      USING ERRCODE = 'check_violation';
  END IF;
  SELECT count(*) INTO named FROM crm.sample_unit_movement
   WHERE tenant_id = NEW.tenant_id AND transaction_id = NEW.id;
  IF named <> NEW.quantity THEN
    RAISE EXCEPTION 'a % of % unit(s) of controlled lot % names % serial(s); every unit must be named',
      NEW.kind, NEW.quantity, NEW.lot_id, named USING ERRCODE = 'check_violation';
  END IF;

  FOREACH r IN ARRAY array_remove(ARRAY[NEW.rep_profile_id, NEW.counterparty_rep_profile_id], NULL) LOOP
    SELECT quantity_on_hand, quantity_in_transit INTO h
      FROM crm.sample_holding WHERE rep_profile_id = r AND lot_id = NEW.lot_id;
    SELECT count(*) FILTER (WHERE status = 'held'), count(*) FILTER (WHERE status = 'in_transit')
      INTO held, transit
      FROM crm.sample_unit WHERE tenant_id = NEW.tenant_id AND lot_id = NEW.lot_id AND holder_rep_profile_id = r;
    IF COALESCE(h.quantity_on_hand, 0) <> held OR COALESCE(h.quantity_in_transit, 0) <> transit THEN
      RAISE EXCEPTION
        'controlled lot %: rep % holds % on hand and % in transit, but is accountable for % and % unit(s)',
        NEW.lot_id, r, COALESCE(h.quantity_on_hand, 0), COALESCE(h.quantity_in_transit, 0), held, transit
        USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  RETURN NULL;
END
$$;

CREATE CONSTRAINT TRIGGER sample_transaction_units_reconcile
  AFTER INSERT ON crm.sample_transaction
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION crm.sample_transaction_units_reconcile();

-- ---------------------------------------------------------------------------
-- Counting a controlled lot: which units were SEEN.
-- ---------------------------------------------------------------------------
CREATE TABLE crm.sample_count_unit (
  tenant_id  uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  count_id   uuid NOT NULL,
  unit_id    uuid NOT NULL,
  PRIMARY KEY (tenant_id, count_id, unit_id),
  CONSTRAINT sample_count_unit_count_id_fkey
    FOREIGN KEY (tenant_id, count_id) REFERENCES crm.sample_count (tenant_id, id) ON DELETE CASCADE,
  CONSTRAINT sample_count_unit_unit_id_fkey
    FOREIGN KEY (tenant_id, unit_id) REFERENCES crm.sample_unit (tenant_id, id) ON DELETE RESTRICT
);
SELECT crm.apply_tenant_isolation('crm.sample_count_unit');

/**
 * 0056's commit, extended to controlled lots.
 *
 * For an ordinary lot nothing changes. For a controlled lot the finding is not a number but a
 * list: the units the rep is accountable for that the count did not see. They leave custody as
 * one `adjustment_out` naming each of them `missing`, and the count's own line is what says so.
 * A count cannot ADD a controlled unit — a serial nobody issued to this rep is not theirs to
 * declare, and `recordCountUnits` refuses one at the line — so a controlled line never writes
 * an adjustment_in.
 */
CREATE OR REPLACE FUNCTION crm.commit_sample_count(p_count_id uuid)
RETURNS integer
LANGUAGE plpgsql AS $$
DECLARE
  cnt         record;
  line        record;
  current_qty numeric(16,3);
  delta       numeric(16,3);
  written     integer := 0;
  is_ctl      boolean;
  missing     uuid[];
  tx_id       uuid;
BEGIN
  SELECT * INTO cnt FROM crm.sample_count WHERE id = p_count_id FOR UPDATE;
  IF cnt IS NULL THEN
    RAISE EXCEPTION 'no sample count %', p_count_id USING ERRCODE = 'no_data_found';
  END IF;
  IF cnt.status = 'committed' THEN
    SELECT count(*) INTO written FROM crm.sample_transaction WHERE count_id = p_count_id;
    RETURN written;
  END IF;
  IF cnt.status <> 'open' THEN
    RAISE EXCEPTION 'sample count % is %, not open', p_count_id, cnt.status USING ERRCODE = 'check_violation';
  END IF;

  FOR line IN SELECT * FROM crm.sample_count_line WHERE count_id = p_count_id ORDER BY lot_id LOOP
    SELECT controlled INTO is_ctl FROM crm.sample_lot WHERE id = line.lot_id;

    IF is_ctl THEN
      SELECT array_agg(u.id ORDER BY u.serial) INTO missing
        FROM crm.sample_unit u
       WHERE u.tenant_id = cnt.tenant_id AND u.lot_id = line.lot_id
         AND u.holder_rep_profile_id = cnt.rep_profile_id AND u.status = 'held'
         AND NOT EXISTS (SELECT 1 FROM crm.sample_count_unit cu
                          WHERE cu.count_id = p_count_id AND cu.unit_id = u.id);
      IF missing IS NOT NULL AND array_length(missing, 1) > 0 THEN
        tx_id := gen_random_uuid();
        INSERT INTO crm.sample_transaction (
          id, tenant_id, lot_id, rep_profile_id, kind, quantity, reason, occurred_at, count_id
        ) VALUES (
          tx_id, cnt.tenant_id, line.lot_id, cnt.rep_profile_id, 'adjustment_out',
          array_length(missing, 1),
          format('cycle count %s: %s controlled unit(s) not found', p_count_id, array_length(missing, 1)),
          cnt.counted_at, p_count_id
        );
        INSERT INTO crm.sample_unit_movement (tenant_id, transaction_id, unit_id, from_status, to_status,
                                              accountable_rep_profile_id)
        SELECT cnt.tenant_id, tx_id, m, '', '', cnt.rep_profile_id FROM unnest(missing) AS m;
        written := written + 1;
      END IF;
    ELSE
      SELECT COALESCE(quantity_on_hand, 0) INTO current_qty
        FROM crm.sample_holding
       WHERE rep_profile_id = cnt.rep_profile_id AND lot_id = line.lot_id;
      current_qty := COALESCE(current_qty, 0);
      delta := line.counted_quantity - current_qty;
      IF delta <> 0 THEN
        INSERT INTO crm.sample_transaction (
          id, tenant_id, lot_id, rep_profile_id, kind, quantity, reason, occurred_at, count_id
        ) VALUES (
          gen_random_uuid(), cnt.tenant_id, line.lot_id, cnt.rep_profile_id,
          CASE WHEN delta > 0 THEN 'adjustment_in' ELSE 'adjustment_out' END,
          abs(delta),
          format('cycle count %s: counted %s, held %s', p_count_id, line.counted_quantity, current_qty),
          cnt.counted_at,
          p_count_id
        );
        written := written + 1;
      END IF;
    END IF;

    UPDATE crm.sample_holding SET last_counted_at = cnt.counted_at
     WHERE rep_profile_id = cnt.rep_profile_id AND lot_id = line.lot_id;
  END LOOP;

  UPDATE crm.sample_count SET status = 'committed', committed_at = now() WHERE id = p_count_id;
  RETURN written;
END
$$;

INSERT INTO crm.data_disposition (table_name, disposition, question) VALUES
  ('sample_unit', 'undecided',
   'The serial of every unit of a controlled lot and who is accountable for it. Controlled-substance record-keeping rules usually impose a fixed retention; which one applies here, and does it outlast the commercial relationship?'),
  ('sample_unit_movement', 'undecided',
   'Which controlled units each custody movement moved, who answered for them and who witnessed a destruction. Follows sample_unit and sample_transaction.'),
  ('sample_count_unit', 'undecided',
   'Which controlled units a cycle count saw. Follows sample_count_line.')
ON CONFLICT (table_name) DO NOTHING;
