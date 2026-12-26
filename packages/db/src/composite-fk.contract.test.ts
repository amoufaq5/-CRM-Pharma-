import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";

import { appPool, TENANT_FK_A, TENANT_FK_B, withRegistryTriggersOff, registerFixtureTenant} from "./testing.js";
import { withTenantContext } from "./tenant-context.js";
import { withAttribution } from "./attribution.js";

/**
 * Can a row in one tenant still name a record in another?
 *
 * WHY THIS EXISTS. ADR-0001 carried it as an open item — "nothing but RLS and the explicit
 * tenant match stops one naming a profile in another tenant" — and it had already happened:
 * `crm.revoke_rep_role` matched a grant on its id alone, so a rep of one tenant ended a
 * grant in another. The fix was `AND tenant_id = p_tenant_id` in one function, which is a
 * fix the next function forgets. Migrations 0035 and 0037 made the whole class impossible
 * instead: every reference inside `crm.*` is now `(tenant_id, <ref>_id) REFERENCES
 * <target>(tenant_id, id)` — all 46 of them, with nothing left behind. 0046 and 0048 then
 * dropped two of the 46, BOTH of `crm.notification_delivery`'s, on retention grounds: a
 * delivery record has to outlive the notification it describes and the endpoint it was
 * addressed to, or the evidence of a push to a third party disappears when somebody tidies
 * up either parent, and 0070 dropped a THIRD on the same grounds: `notification_endpoint_probe`
 * records that a destination was tested, the hourly probe budget counts those rows, and taking
 * them with the endpoint both erased the evidence and refunded the spend. 43 remain, and every
 * reference added since arrives composite — 0056's
 * `sample_transaction.count_id` and 0059's `disposal_policy_change.changed_by` — because the
 * rule is unchanged: a reference that EXISTS is composite, and both dropped guards moved into `crm.notification_delivery_context`, which
 * is tighter than the keys were: a referential check runs with row security disabled and
 * would have found another tenant's parent, where resolving it under the caller's own policy
 * makes it read as absent.
 *
 * THIS SUITE CONNECTS AS `crm_app`, AND THAT IS THE WHOLE POINT. The original bug survived
 * a green suite because the suite connected as a superuser, so row-level security was off
 * for every test in it and no assertion about tenant isolation could have meant anything.
 * `appPool()` connects as `crm_app` — `NOSUPERUSER NOBYPASSRLS`, and the owner of these
 * tables under FORCE ROW LEVEL SECURITY — and `withTenantContext` refuses any role that
 * is exempt. A test here that passes has passed under the policy.
 *
 * WHY EACH PROBE DISABLES THE *USER* TRIGGERS ON THE TABLE IT WRITES. The thing under test
 * is a foreign key, and a foreign key is checked after the BEFORE triggers have had their
 * say. Several of these tables have one that would raise first — `sample_holding_guard`
 * refuses every direct write, `sample_transaction_validate` refuses a `transfer_of` it
 * cannot see, `visit_check_territory` refuses a rep who covers no account,
 * `notification_endpoint_probe_guard` refuses a foreign `endpoint_id` by reading the parent
 * under the caller's own RLS, `attachment_validate` refuses an uploader who neither owns nor
 * supervises the subject's rep, `attachment_blob_verify` compares the parent's `tenant_id`
 * itself — and a test that accepted any error as proof would pass just as happily with no
 * constraint there at all. Several of those guards are deliberately kept (0037 argues for the
 * probe one), which is exactly why the constraint underneath has to be probed on its own.
 * `ALTER TABLE … DISABLE TRIGGER USER` leaves the internal referential triggers running (it
 * touches only non-internal ones), so each probe is answered by the constraint it names and
 * by nothing else. It is done inside a transaction that always rolls back, so the schema is
 * the same afterwards; and `crm_app` owns these tables, which is why it is permitted at all.
 *
 * `reproduces the shipped bug` below is the one probe that runs with everything live, so the
 * end-to-end path is covered too rather than only the constraint in isolation.
 */

/**
 * The 43 references migrations 0035 (38) and 0037 (the last 8) made tenant-scoped and 0046,
 * 0048 and 0070 left standing, plus the ones added composite since, and what each one must
 * still be.
 */
interface Hardened {
  /** The referencing table, unqualified. */
  readonly table: string;
  /** The referencing column, which pairs with `tenant_id`. */
  readonly column: string;
  /** The referenced table, unqualified. Always referenced by `(tenant_id, id)`. */
  readonly parent: string;
  /**
   * Preserved exactly from before the conversion — this is the business rule, and a
   * drop-and-recreate is where one gets silently rewritten. CASCADE means the child is part
   * of the parent; RESTRICT means the child is the audit trail and outlives nothing.
   */
  readonly onDelete: "RESTRICT" | "CASCADE";
  /**
   * DEFERRABLE INITIALLY DEFERRED. Two references, and the same mechanism in both:
   * `call_plan.superseded_by` and `attachment.superseded_by_attachment_id` are written on
   * the predecessor before the successor exists, because each table admits only one live row
   * per subject and so the old row has to be stood down first. Deferring to COMMIT is what
   * makes "superseded by a row that was never written" fail instead of commit. Note the
   * asymmetry on `crm.attachment`: the FORWARD link `supersedes_attachment_id` is NOT
   * deferrable, because the row it names already exists by then.
   */
  readonly deferred?: true;
}

const HARDENED: Readonly<Record<string, Hardened>> = {
  account_assignment_territory_id_fkey: { table: "account_assignment", column: "territory_id", parent: "territory", onDelete: "RESTRICT" },

  territory_parent_id_fkey: { table: "territory", column: "parent_id", parent: "territory", onDelete: "RESTRICT" },
  territory_assignment_territory_id_fkey: { table: "territory_assignment", column: "territory_id", parent: "territory", onDelete: "RESTRICT" },
  territory_assignment_rep_profile_id_fkey: { table: "territory_assignment", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },

  call_plan_cycle_id_fkey: { table: "call_plan", column: "cycle_id", parent: "cycle", onDelete: "RESTRICT" },
  call_plan_rep_profile_id_fkey: { table: "call_plan", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  call_plan_submitted_by_fkey: { table: "call_plan", column: "submitted_by", parent: "rep_profile", onDelete: "RESTRICT" },
  call_plan_approved_by_fkey: { table: "call_plan", column: "approved_by", parent: "rep_profile", onDelete: "RESTRICT" },
  call_plan_superseded_by_fkey: { table: "call_plan", column: "superseded_by", parent: "call_plan", onDelete: "RESTRICT", deferred: true },
  call_plan_product_call_plan_id_fkey: { table: "call_plan_product", column: "call_plan_id", parent: "call_plan", onDelete: "CASCADE" },
  call_plan_target_call_plan_id_fkey: { table: "call_plan_target", column: "call_plan_id", parent: "call_plan", onDelete: "CASCADE" },

  visit_rep_profile_id_fkey: { table: "visit", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  visit_product_visit_id_fkey: { table: "visit_product", column: "visit_id", parent: "visit", onDelete: "CASCADE" },

  sample_transaction_lot_id_fkey: { table: "sample_transaction", column: "lot_id", parent: "sample_lot", onDelete: "RESTRICT" },
  sample_transaction_rep_profile_id_fkey: { table: "sample_transaction", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  sample_transaction_counterparty_rep_profile_id_fkey: { table: "sample_transaction", column: "counterparty_rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  sample_transaction_visit_id_fkey: { table: "sample_transaction", column: "visit_id", parent: "visit", onDelete: "RESTRICT" },
  sample_transaction_transfer_of_fkey: { table: "sample_transaction", column: "transfer_of", parent: "sample_transaction", onDelete: "RESTRICT" },
  // 0056: the cycle count that produced an adjustment. RESTRICT like everything else out of
  // this ledger, and unreachable in practice — the append-only trigger refuses every DELETE
  // on a transaction, so nothing can orphan one from this side either.
  sample_transaction_count_id_fkey: { table: "sample_transaction", column: "count_id", parent: "sample_count", onDelete: "RESTRICT" },
  sample_holding_rep_profile_id_fkey: { table: "sample_holding", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  sample_holding_lot_id_fkey: { table: "sample_holding", column: "lot_id", parent: "sample_lot", onDelete: "RESTRICT" },
  sample_count_rep_profile_id_fkey: { table: "sample_count", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  sample_count_counted_by_fkey: { table: "sample_count", column: "counted_by", parent: "rep_profile", onDelete: "RESTRICT" },
  // 0059. The record that a named employee changed a regulated SOP parameter; RESTRICT
  // because the log is the audit trail and outlives nothing.
  disposal_policy_change_changed_by_fkey: { table: "disposal_policy_change", column: "changed_by", parent: "rep_profile", onDelete: "RESTRICT" },
  sample_count_line_count_id_fkey: { table: "sample_count_line", column: "count_id", parent: "sample_count", onDelete: "CASCADE" },
  sample_count_line_lot_id_fkey: { table: "sample_count_line", column: "lot_id", parent: "sample_lot", onDelete: "RESTRICT" },

  // 0082-0084, ADR-0005: custody that starts in the ERP. RESTRICT throughout — an issue, a unit
  // and every movement of one are the audit trail — except a count's seen units, which are part
  // of the count.
  rep_stock_location_rep_profile_id_fkey: { table: "rep_stock_location", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  sample_issue_rep_profile_id_fkey: { table: "sample_issue", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  sample_issue_lot_id_fkey: { table: "sample_issue", column: "lot_id", parent: "sample_lot", onDelete: "RESTRICT" },
  sample_issue_disputed_by_fkey: { table: "sample_issue", column: "disputed_by", parent: "rep_profile", onDelete: "RESTRICT" },
  sample_issue_resolved_by_fkey: { table: "sample_issue", column: "resolved_by", parent: "rep_profile", onDelete: "RESTRICT" },
  sample_transaction_issue_id_fkey: { table: "sample_transaction", column: "issue_id", parent: "sample_issue", onDelete: "RESTRICT" },
  sample_transaction_declared_by_fkey: { table: "sample_transaction", column: "declared_by", parent: "rep_profile", onDelete: "RESTRICT" },
  sample_unit_lot_id_fkey: { table: "sample_unit", column: "lot_id", parent: "sample_lot", onDelete: "RESTRICT" },
  sample_unit_holder_rep_profile_id_fkey: { table: "sample_unit", column: "holder_rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  sample_unit_movement_transaction_id_fkey: { table: "sample_unit_movement", column: "transaction_id", parent: "sample_transaction", onDelete: "RESTRICT" },
  sample_unit_movement_unit_id_fkey: { table: "sample_unit_movement", column: "unit_id", parent: "sample_unit", onDelete: "RESTRICT" },
  sample_unit_movement_accountable_rep_profile_id_fkey: { table: "sample_unit_movement", column: "accountable_rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  sample_unit_movement_witness_rep_profile_id_fkey: { table: "sample_unit_movement", column: "witness_rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  sample_count_unit_count_id_fkey: { table: "sample_count_unit", column: "count_id", parent: "sample_count", onDelete: "CASCADE" },
  sample_count_unit_unit_id_fkey: { table: "sample_count_unit", column: "unit_id", parent: "sample_unit", onDelete: "RESTRICT" },
  sample_reconciliation_rep_profile_id_fkey: { table: "sample_reconciliation", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  // 0105 (ADR-0009): the second person at a destruction, and the record that a movement was not
  // mirrored to the ERP. RESTRICT both: the witness is evidence, and the unmirrored row is the
  // audit of a movement that is itself RESTRICT.
  sample_transaction_witness_rep_profile_id_fkey: { table: "sample_transaction", column: "witness_rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  sample_movement_unmirrored_transaction_id_fkey: { table: "sample_movement_unmirrored", column: "transaction_id", parent: "sample_transaction", onDelete: "RESTRICT" },

  disposal_obligation_rep_profile_id_fkey: { table: "disposal_obligation", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  disposal_obligation_lot_id_fkey: { table: "disposal_obligation", column: "lot_id", parent: "sample_lot", onDelete: "RESTRICT" },
  disposal_obligation_resolving_transaction_id_fkey: { table: "disposal_obligation", column: "resolving_transaction_id", parent: "sample_transaction", onDelete: "RESTRICT" },
  disposal_obligation_continues_obligation_id_fkey: { table: "disposal_obligation", column: "continues_obligation_id", parent: "disposal_obligation", onDelete: "RESTRICT" },

  expense_claim_rep_profile_id_fkey: { table: "expense_claim", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  expense_claim_approved_by_fkey: { table: "expense_claim", column: "approved_by", parent: "rep_profile", onDelete: "RESTRICT" },
  expense_claim_rejected_by_fkey: { table: "expense_claim", column: "rejected_by", parent: "rep_profile", onDelete: "RESTRICT" },
  // 0080: who withdrew an ERP-refused claim, and the claim a correction restates. Both RESTRICT:
  // the withdrawal is the audit record of a decision, and the original is evidence for the
  // correction rather than part of it.
  expense_claim_withdrawn_by_fkey: { table: "expense_claim", column: "withdrawn_by", parent: "rep_profile", onDelete: "RESTRICT" },
  expense_claim_corrects_claim_id_fkey: { table: "expense_claim", column: "corrects_claim_id", parent: "expense_claim", onDelete: "RESTRICT" },

  notification_recipient_rep_profile_id_fkey: { table: "notification", column: "recipient_rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  // `notification_delivery_notification_id_fkey` WAS HERE and is gone as of 0046. The
  // cascade meant a delivery record could not be retained one day longer than the inbox
  // entry it described, so the reference was dropped and the facts copied — 0036's shape for
  // `crm.outbox_dead_letter`. Its tenant guard is not lost, it MOVED: see the live test
  // "notification_delivery refuses another tenant's notification" below, and the note on
  // `AWAITING_CONVERSION` about what this guard can and cannot see.

  outbox_revived_by_fkey: { table: "outbox", column: "revived_by", parent: "rep_profile", onDelete: "RESTRICT" },

  rep_role_rep_profile_id_fkey: { table: "rep_role", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  rep_role_granted_by_fkey: { table: "rep_role", column: "granted_by", parent: "rep_profile", onDelete: "RESTRICT" },
  rep_role_revoked_by_fkey: { table: "rep_role", column: "revoked_by", parent: "rep_profile", onDelete: "RESTRICT" },

  // 0037: the eight that lived on tables 0033 and 0034 created, which both run BEFORE 0035
  // and so could not be reached by it. Every `ON DELETE` here is RESTRICT because
  // `crm.attachment` cannot be deleted at all (its append-only trigger refuses every
  // DELETE) and because an uploader, a reader and a probe requester are attribution on a
  // regulated record — except the one CASCADE, which is an endpoint's test history.
  attachment_uploaded_by_fkey: { table: "attachment", column: "uploaded_by", parent: "rep_profile", onDelete: "RESTRICT" },
  attachment_supersedes_attachment_id_fkey: { table: "attachment", column: "supersedes_attachment_id", parent: "attachment", onDelete: "RESTRICT" },
  attachment_superseded_by_attachment_id_fkey: { table: "attachment", column: "superseded_by_attachment_id", parent: "attachment", onDelete: "RESTRICT", deferred: true },
  attachment_blob_attachment_id_fkey: { table: "attachment_blob", column: "attachment_id", parent: "attachment", onDelete: "RESTRICT" },
  attachment_access_attachment_id_fkey: { table: "attachment_access", column: "attachment_id", parent: "attachment", onDelete: "RESTRICT" },
  attachment_access_read_by_fkey: { table: "attachment_access", column: "read_by", parent: "rep_profile", onDelete: "RESTRICT" },

  // 0060. The amendment log: who narrowed what a third party is told, or turned the signals
  // off. RESTRICT on both, because the log is the audit trail and outlives nothing — unlike
  // `crm.notification_delivery`, whose two keys 0046 and 0048 dropped so the evidence of a
  // push survives either parent being tidied up.
  notification_endpoint_change_endpoint_id_fkey: { table: "notification_endpoint_change", column: "endpoint_id", parent: "notification_endpoint", onDelete: "RESTRICT" },
  notification_endpoint_change_changed_by_fkey: { table: "notification_endpoint_change", column: "changed_by", parent: "rep_profile", onDelete: "RESTRICT" },
  // 0060. Who opened this route out of the tenant. Frozen on the row rather than logged,
  // because 0049 already freezes what an endpoint IS and a frozen fact is row data.
  notification_endpoint_created_by_fkey: { table: "notification_endpoint", column: "created_by", parent: "rep_profile", onDelete: "RESTRICT" },
  notification_endpoint_probe_requested_by_fkey: { table: "notification_endpoint_probe", column: "requested_by", parent: "rep_profile", onDelete: "RESTRICT" },
  // 0065. Where one rep's notifications are emailed. CASCADE, and the only reference to
  // `crm.rep_profile` in this registry that is not RESTRICT — because this one is not an audit
  // record. It is a current setting about a person; who set it and why is in
  // `crm.config_change`, which has its own RESTRICT above, and a tenant erasure that had to
  // delete addresses before profiles would be a third ordering constraint for nothing.
  rep_notify_address_rep_fkey: { table: "rep_notify_address", column: "rep_profile_id", parent: "rep_profile", onDelete: "CASCADE" },
  // 0090. A rep's phones, and one push to one phone. CASCADE both, for 0065's reason: a
  // registered phone is a current fact about a person rather than an audit record, and a
  // delivery row is part of the device it was addressed to. What was sent is on the
  // notification, which neither reference touches.
  push_device_rep_profile_id_fkey: { table: "push_device", column: "rep_profile_id", parent: "rep_profile", onDelete: "CASCADE" },
  // 0270, docs/ADR-0027: the language a person reads.
  rep_language_rep_profile_id_fkey: { table: "rep_language", column: "rep_profile_id", parent: "rep_profile", onDelete: "CASCADE" },
  push_delivery_device_id_fkey: { table: "push_delivery", column: "device_id", parent: "push_device", onDelete: "CASCADE" },
  // 0100–0102, the CRM's own sign-in. CASCADE throughout, and the reason is the one above for
  // `rep_notify_address`: none of these is an audit record OF the rep, they are the rep's own
  // credentials and sessions, which must not survive the profile they open. The sign-in
  // EVENTS are the one place that reads like an audit trail, and they cascade too: a sign-in
  // history of a person who has been erased is personal data with no subject left to serve.
  rep_login_rep_profile_id_fkey: { table: "rep_login", column: "rep_profile_id", parent: "rep_profile", onDelete: "CASCADE" },
  rep_session_rep_profile_id_fkey: { table: "rep_session", column: "rep_profile_id", parent: "rep_profile", onDelete: "CASCADE" },
  rep_refresh_token_session_id_fkey: { table: "rep_refresh_token", column: "session_id", parent: "rep_session", onDelete: "CASCADE" },
  sign_in_ticket_rep_profile_id_fkey: { table: "sign_in_ticket", column: "rep_profile_id", parent: "rep_profile", onDelete: "CASCADE" },
  sign_in_event_rep_profile_id_fkey: { table: "sign_in_event", column: "rep_profile_id", parent: "rep_profile", onDelete: "CASCADE" },
  sign_in_event_actor_rep_profile_id_fkey: { table: "sign_in_event", column: "actor_rep_profile_id", parent: "rep_profile", onDelete: "CASCADE" },
  rep_passkey_rep_profile_id_fkey: { table: "rep_passkey", column: "rep_profile_id", parent: "rep_profile", onDelete: "CASCADE" },
  rep_sso_identity_rep_profile_id_fkey: { table: "rep_sso_identity", column: "rep_profile_id", parent: "rep_profile", onDelete: "CASCADE" },
  // 0061. The generic configuration log, which names its author for EVERY table under
  // attribution rather than one. RESTRICT, like every audit child here: a configuration
  // change whose author has been deleted is a change nobody made.
  config_change_changed_by_fkey: { table: "config_change", column: "changed_by", parent: "rep_profile", onDelete: "RESTRICT" },
  // 0062. The two people a dangerous change took, and the link from each log row to the
  // agreement it rests on. RESTRICT throughout, for this schema's usual reason: a proposal
  // whose proposer or approver had been deleted would name an authority nobody can find, and
  // a change row whose proposal had been deleted would be a four-eyed change with no second
  // pair of eyes recorded anywhere.
  config_proposal_proposed_by_fkey: { table: "config_proposal", column: "proposed_by", parent: "rep_profile", onDelete: "RESTRICT" },
  config_proposal_decided_by_fkey: { table: "config_proposal", column: "decided_by", parent: "rep_profile", onDelete: "RESTRICT" },
  config_change_proposal_fkey: { table: "config_change", column: "proposal_id", parent: "config_proposal", onDelete: "RESTRICT" },
  disposal_policy_change_proposal_fkey: { table: "disposal_policy_change", column: "proposal_id", parent: "config_proposal", onDelete: "RESTRICT" },

  // 0052: the CRM's own deletion receipt, and the only reference added since 0046 dropped two.
  // RESTRICT rather than CASCADE, and for this table that is the whole point: the attestations
  // are what the receipt's content hash commits to, so a cascade that removed them with their
  // receipt would leave a hash over nothing — and removing the receipt is refused outright by
  // its append-only trigger, which makes this RESTRICT unreachable in practice and correct
  // anyway. It is composite because 0035's rule has no exceptions: an attestation cannot name
  // another tenant's receipt.
  tenant_tombstone_attestation_tombstone_fkey: { table: "tenant_tombstone_attestation", column: "tombstone_id", parent: "tenant_tombstone", onDelete: "RESTRICT" },
  // 0094: the therapeutic taxonomy. RESTRICT both ways: a class outlives nothing it groups, and
  // a retired area or class is retired (`active = false`), never deleted out from under a product.
  therapeutic_class_area_id_fkey: { table: "therapeutic_class", column: "area_id", parent: "therapeutic_area", onDelete: "RESTRICT" },
  product_classification_class_id_fkey: { table: "product_classification", column: "class_id", parent: "therapeutic_class", onDelete: "RESTRICT" },
  // 0131/0132 (docs/ADR-0012): a dated move names its territory and both parents, and a
  // territory and a line's product listing name their sales line. RESTRICT throughout: a move
  // is history, territories are closed rather than deleted, and a line outlives its tree.
  territory_move_territory_fkey: { table: "territory_move", column: "territory_id", parent: "territory", onDelete: "RESTRICT" },
  territory_move_from_parent_fkey: { table: "territory_move", column: "from_parent_id", parent: "territory", onDelete: "RESTRICT" },
  territory_move_to_parent_fkey: { table: "territory_move", column: "to_parent_id", parent: "territory", onDelete: "RESTRICT" },
  territory_sales_line_fkey: { table: "territory", column: "sales_line_id", parent: "sales_line", onDelete: "RESTRICT" },
  sales_line_product_line_fkey: { table: "sales_line_product", column: "sales_line_id", parent: "sales_line", onDelete: "RESTRICT" },
  // 0135-0137: places (docs/ADR-0013). RESTRICT everywhere but the visit check, which is part of
  // its visit: a pharmacy is closed and a pin moved, never deleted, and who added or decided either
  // is a record. The visit check CASCADEs because only a non-final visit can be deleted at all
  // (0013), and a check of a visit that never happened describes nothing.
  pharmacy_created_by_fkey: { table: "pharmacy", column: "created_by", parent: "rep_profile", onDelete: "RESTRICT" },
  pharmacy_decided_by_fkey: { table: "pharmacy", column: "decided_by", parent: "rep_profile", onDelete: "RESTRICT" },
  pharmacy_assignment_pharmacy_id_fkey: { table: "pharmacy_assignment", column: "pharmacy_id", parent: "pharmacy", onDelete: "RESTRICT" },
  pharmacy_assignment_territory_id_fkey: { table: "pharmacy_assignment", column: "territory_id", parent: "territory", onDelete: "RESTRICT" },
  place_location_pharmacy_id_fkey: { table: "place_location", column: "pharmacy_id", parent: "pharmacy", onDelete: "RESTRICT" },
  place_location_captured_by_fkey: { table: "place_location", column: "captured_by", parent: "rep_profile", onDelete: "RESTRICT" },
  place_location_change_place_location_id_fkey: { table: "place_location_change", column: "place_location_id", parent: "place_location", onDelete: "RESTRICT" },
  place_location_change_proposed_by_fkey: { table: "place_location_change", column: "proposed_by", parent: "rep_profile", onDelete: "RESTRICT" },
  place_location_change_decided_by_fkey: { table: "place_location_change", column: "decided_by", parent: "rep_profile", onDelete: "RESTRICT" },
  visit_place_check_visit_id_fkey: { table: "visit_place_check", column: "visit_id", parent: "visit", onDelete: "CASCADE" },
  visit_place_check_rep_profile_id_fkey: { table: "visit_place_check", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  visit_place_check_place_location_id_fkey: { table: "visit_place_check", column: "place_location_id", parent: "place_location", onDelete: "RESTRICT" },
  prescriber_pharmacy_link_pharmacy_id_fkey: { table: "prescriber_pharmacy_link", column: "pharmacy_id", parent: "pharmacy", onDelete: "RESTRICT" },
  prescriber_pharmacy_link_created_by_fkey: { table: "prescriber_pharmacy_link", column: "created_by", parent: "rep_profile", onDelete: "RESTRICT" },
  prescriber_pharmacy_link_ended_by_fkey: { table: "prescriber_pharmacy_link", column: "ended_by", parent: "rep_profile", onDelete: "RESTRICT" },
  // 0140-0142 (docs/ADR-0014): the content library. RESTRICT wherever the child is the record —
  // a version, its review log, its files, what was shown at a visit — and CASCADE only for the
  // parts of a version that ARE the version (its products and areas) and the bytes of a file.
  content_item_created_by_fkey: { table: "content_item", column: "created_by", parent: "rep_profile", onDelete: "RESTRICT" },
  content_version_item_id_fkey: { table: "content_version", column: "item_id", parent: "content_item", onDelete: "RESTRICT" },
  content_version_created_by_fkey: { table: "content_version", column: "created_by", parent: "rep_profile", onDelete: "RESTRICT" },
  content_version_submitted_by_fkey: { table: "content_version", column: "submitted_by", parent: "rep_profile", onDelete: "RESTRICT" },
  content_version_decided_by_fkey: { table: "content_version", column: "decided_by", parent: "rep_profile", onDelete: "RESTRICT" },
  content_version_withdrawn_by_fkey: { table: "content_version", column: "withdrawn_by", parent: "rep_profile", onDelete: "RESTRICT" },
  content_version_product_version_id_fkey: { table: "content_version_product", column: "version_id", parent: "content_version", onDelete: "CASCADE" },
  content_version_area_version_id_fkey: { table: "content_version_area", column: "version_id", parent: "content_version", onDelete: "CASCADE" },
  content_version_area_area_id_fkey: { table: "content_version_area", column: "area_id", parent: "therapeutic_area", onDelete: "RESTRICT" },
  content_review_event_version_id_fkey: { table: "content_review_event", column: "version_id", parent: "content_version", onDelete: "RESTRICT" },
  content_review_event_actor_fkey: { table: "content_review_event", column: "actor", parent: "rep_profile", onDelete: "RESTRICT" },
  content_file_version_id_fkey: { table: "content_file", column: "version_id", parent: "content_version", onDelete: "RESTRICT" },
  content_chunk_file_id_fkey: { table: "content_chunk", column: "file_id", parent: "content_file", onDelete: "CASCADE" },
  content_presentation_rep_profile_id_fkey: { table: "content_presentation", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  content_presentation_visit_id_fkey: { table: "content_presentation", column: "visit_id", parent: "visit", onDelete: "RESTRICT" },
  content_presentation_slide_presentation_id_fkey: { table: "content_presentation_slide", column: "presentation_id", parent: "content_presentation", onDelete: "RESTRICT" },
  content_presentation_slide_version_id_fkey: { table: "content_presentation_slide", column: "version_id", parent: "content_version", onDelete: "RESTRICT" },
  // 0145–0147 (docs/ADR-0015): marketing approvers, budgets, requests and adoption history. All
  // RESTRICT: a request and a stage change are records of who did what, and outlive nothing they name.
  marketing_approver_rep_profile_id_fkey: { table: "marketing_approver", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  marketing_budget_territory_id_fkey: { table: "marketing_budget", column: "territory_id", parent: "territory", onDelete: "RESTRICT" },
  marketing_request_rep_profile_id_fkey: { table: "marketing_request", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  marketing_request_territory_id_fkey: { table: "marketing_request", column: "territory_id", parent: "territory", onDelete: "RESTRICT" },
  marketing_request_visit_id_fkey: { table: "marketing_request", column: "visit_id", parent: "visit", onDelete: "RESTRICT" },
  marketing_request_manager_decided_by_fkey: { table: "marketing_request", column: "manager_decided_by", parent: "rep_profile", onDelete: "RESTRICT" },
  marketing_request_marketing_decided_by_fkey: { table: "marketing_request", column: "marketing_decided_by", parent: "rep_profile", onDelete: "RESTRICT" },
  marketing_request_refused_by_fkey: { table: "marketing_request", column: "refused_by", parent: "rep_profile", onDelete: "RESTRICT" },
  marketing_request_actual_recorded_by_fkey: { table: "marketing_request", column: "actual_recorded_by", parent: "rep_profile", onDelete: "RESTRICT" },
  marketing_request_expense_claim_id_fkey: { table: "marketing_request", column: "expense_claim_id", parent: "expense_claim", onDelete: "RESTRICT" },
  // 0180–0181 (docs/ADR-0018): a count's approval request, and the prescriber licence register.
  sample_count_adjustment_count_id_fkey: { table: "sample_count_adjustment", column: "count_id", parent: "sample_count", onDelete: "RESTRICT" },
  sample_count_adjustment_rep_profile_id_fkey: { table: "sample_count_adjustment", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  sample_count_adjustment_requested_by_fkey: { table: "sample_count_adjustment", column: "requested_by", parent: "rep_profile", onDelete: "RESTRICT" },
  sample_count_adjustment_decided_by_fkey: { table: "sample_count_adjustment", column: "decided_by", parent: "rep_profile", onDelete: "RESTRICT" },
  hcp_licence_import_imported_by_fkey: { table: "hcp_licence_import", column: "imported_by", parent: "rep_profile", onDelete: "RESTRICT" },
  hcp_licence_import_id_fkey: { table: "hcp_licence", column: "import_id", parent: "hcp_licence_import", onDelete: "RESTRICT" },
  hcp_licence_recorded_by_fkey: { table: "hcp_licence", column: "recorded_by", parent: "rep_profile", onDelete: "RESTRICT" },
  hcp_licence_revoked_by_fkey: { table: "hcp_licence", column: "revoked_by", parent: "rep_profile", onDelete: "RESTRICT" },
  hcp_licence_event_licence_id_fkey: { table: "hcp_licence_event", column: "licence_id", parent: "hcp_licence", onDelete: "RESTRICT" },
  hcp_licence_event_actor_fkey: { table: "hcp_licence_event", column: "actor", parent: "rep_profile", onDelete: "RESTRICT" },
  hcp_licence_event_import_id_fkey: { table: "hcp_licence_event", column: "import_id", parent: "hcp_licence_import", onDelete: "RESTRICT" },
  hcp_adoption_event_set_by_fkey: { table: "hcp_adoption_event", column: "set_by", parent: "rep_profile", onDelete: "RESTRICT" },
  // 0210 (docs/ADR-0021): disclosure consent and the transfers-of-value exports.
  tov_consent_recorded_by_fkey: { table: "tov_consent", column: "recorded_by", parent: "rep_profile", onDelete: "RESTRICT" },
  tov_disclosure_prepared_by_fkey: { table: "tov_disclosure", column: "prepared_by", parent: "rep_profile", onDelete: "RESTRICT" },
  tov_disclosure_approved_by_fkey: { table: "tov_disclosure", column: "approved_by", parent: "rep_profile", onDelete: "RESTRICT" },
  tov_disclosure_discarded_by_fkey: { table: "tov_disclosure", column: "discarded_by", parent: "rep_profile", onDelete: "RESTRICT" },
  tov_disclosure_supersedes_id_fkey: { table: "tov_disclosure", column: "supersedes_id", parent: "tov_disclosure", onDelete: "RESTRICT" },
  tov_disclosure_event_disclosure_id_fkey: { table: "tov_disclosure_event", column: "disclosure_id", parent: "tov_disclosure", onDelete: "RESTRICT" },
  tov_disclosure_event_actor_fkey: { table: "tov_disclosure_event", column: "actor", parent: "rep_profile", onDelete: "RESTRICT" },

  // 0226: a doctor's specialty names an entry of the company's own list. RESTRICT: an entry is
  // retired, not deleted, while a doctor is filed under it.
  contact_specialty_specialty_id_fkey: { table: "contact_specialty", column: "specialty_id", parent: "doctor_specialty", onDelete: "RESTRICT" },
  // 0230 (docs/ADR-0023): the absence calendar.
  rep_absence_rep_profile_id_fkey: { table: "rep_absence", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  rep_absence_delegate_rep_profile_id_fkey: { table: "rep_absence", column: "delegate_rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  rep_absence_recorded_by_fkey: { table: "rep_absence", column: "recorded_by", parent: "rep_profile", onDelete: "RESTRICT" },
  rep_absence_cancelled_by_fkey: { table: "rep_absence", column: "cancelled_by", parent: "rep_profile", onDelete: "RESTRICT" },
  // 0260 (docs/ADR-0026): who imported a file of doctor specialties.
  contact_specialty_import_imported_by_fkey: { table: "contact_specialty_import", column: "imported_by", parent: "rep_profile", onDelete: "RESTRICT" },
  // 0250 (docs/ADR-0025): a delegate per kind of approval, and on whose behalf a delegate decided.
  rep_absence_delegate_stock_count_rep_profile_id_fkey: { table: "rep_absence", column: "delegate_stock_count_rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  rep_absence_delegate_marketing_rep_profile_id_fkey: { table: "rep_absence", column: "delegate_marketing_rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  rep_absence_delegate_four_eyes_rep_profile_id_fkey: { table: "rep_absence", column: "delegate_four_eyes_rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  marketing_request_manager_decided_for_fkey: { table: "marketing_request", column: "manager_decided_for", parent: "rep_profile", onDelete: "RESTRICT" },
  marketing_request_marketing_decided_for_fkey: { table: "marketing_request", column: "marketing_decided_for", parent: "rep_profile", onDelete: "RESTRICT" },
  marketing_request_refused_for_fkey: { table: "marketing_request", column: "refused_for", parent: "rep_profile", onDelete: "RESTRICT" },
  // 0280 (docs/ADR-0028): a delegate for expense claims, a person's own time zone, on whose behalf
  // a delegate decided a claim, and an episode of every marketing decider away.
  rep_absence_delegate_expense_rep_profile_id_fkey: { table: "rep_absence", column: "delegate_expense_rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  rep_calendar_rep_profile_id_fkey: { table: "rep_calendar", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  rep_calendar_set_by_fkey: { table: "rep_calendar", column: "set_by", parent: "rep_profile", onDelete: "RESTRICT" },
  expense_claim_approved_for_fkey: { table: "expense_claim", column: "approved_for", parent: "rep_profile", onDelete: "RESTRICT" },
  expense_claim_rejected_for_fkey: { table: "expense_claim", column: "rejected_for", parent: "rep_profile", onDelete: "RESTRICT" },
  marketing_all_away_episode_marketing_request_id_fkey: {
    table: "marketing_all_away_episode",
    column: "marketing_request_id",
    parent: "marketing_request",
    onDelete: "RESTRICT",
  },
  // 0300 (docs/ADR-0030): a person's time zone history, and who has been told a disclosure year is late.
  rep_calendar_change_rep_profile_id_fkey: { table: "rep_calendar_change", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
  rep_calendar_change_changed_by_fkey: { table: "rep_calendar_change", column: "changed_by", parent: "rep_profile", onDelete: "RESTRICT" },
  tov_late_told_rep_profile_id_fkey: { table: "tov_late_told", column: "rep_profile_id", parent: "rep_profile", onDelete: "RESTRICT" },
};

/**
 * References into a tenant-scoped table that are STILL single-column, each with the reason.
 *
 * IT IS EMPTY, AND THAT IS THE POINT — but it is kept rather than deleted, because the
 * empty list is what the drift guard below compares against. There is no good reason for a
 * reference inside `crm.*` to be tenant-blind, so nothing would ever belong here "by
 * design": every entry is a DEBT, and the only debt there ever was has been paid.
 *
 * What was here, so a reader of the history knows what this slot is for. 0035 converted 38
 * references and left eight, on the four tables `0033_attachments.sql` and
 * `0034_endpoint_probe.sql` create — `crm.attachment`, `crm.attachment_blob`,
 * `crm.attachment_access`, `crm.notification_endpoint_probe`. Both files run BEFORE 0035,
 * so 0035 COULD have converted them and deliberately did not: both were still being written
 * while it was, and a migration that names another in-flight file's constraints breaks the
 * whole ordered chain if that file changes, where a stale entry here breaks one test with a
 * message saying what to do. `0037_composite_fks_part_two.sql` is the migration that reached
 * them, once 0033 and 0034 were applied and hash-gated. All eight are now in `HARDENED`
 * above with a probe each — and 0037's catalog survey found one attribute the list here had
 * never recorded, `attachment_superseded_by_attachment_id_fkey` being DEFERRABLE INITIALLY
 * DEFERRED, which is exactly the kind of thing a hand-written list loses and a `pg_constraint`
 * read does not.
 *
 * A reference that appears without being added here fails this suite, which is what makes
 * the next table somebody adds obey the rule without having to know the rule exists. If you
 * are here because that test failed: convert it in a migration. Adding it here is for a
 * reference that genuinely cannot be converted yet, and the entry has to say why and name
 * the migration that owes it.
 *
 * `crm.outbox_dead_letter` (0036) is the counter-example worth knowing about, and it was
 * never in this list: that table carries `revived_by` with no foreign key at all, by its own
 * argument. A column with no reference is outside what this guard can see — it checks the
 * references that exist, not the ones that should.
 *
 * `crm.notification_delivery.notification_id` (0046) and `.endpoint_id` (0048) are the second
 * and third such columns, and they are what make the blind spot worth stating twice. Both
 * were composite references and are now plain uuids, so they have LEFT this guard's view
 * rather than never having entered it — which is the shape a future reader should be
 * suspicious of. Neither guard was dropped, only moved: `crm.notification_delivery_context`
 * resolves both parents under the caller's own row security, which refuses what a referential
 * check would have accepted, because that check runs with row security disabled. Both
 * replacements are asserted live below, because a drift guard that cannot see the column
 * cannot be the thing that proves it. `crm.notification_delivery` now has NO foreign key at
 * all, which is deliberate and is the one table in `crm.*` that is true of.
 */
const AWAITING_CONVERSION: Readonly<Record<string, string>> = {};

/** Deterministic fixture ids, one connected graph per tenant. */
interface Fixture {
  readonly rep1: string;
  readonly rep2: string;
  readonly terr1: string;
  readonly terr2: string;
  readonly cyc: string;
  readonly plan: string;
  readonly vis: string;
  readonly lot: string;
  readonly tx: string;
  readonly cnt: string;
  /** 0082's ERP issue and 0083's controlled unit, the parents ADR-0005's references need. */
  readonly issue: string;
  readonly unit: string;
  readonly obl: string;
  readonly ntf: string;
  readonly endp: string;
  /** 0090's registered phone, the parent `crm.push_delivery` references. */
  readonly dev: string;
  /** 0062's proposal, the parent the two logs' `proposal_id` references need. */
  readonly prop: string;
  /** An expense claim, which is what an `expense_receipt` attachment hangs off (0033). */
  readonly claim: string;
  /** That claim's receipt — the parent the four `crm.attachment` references need. */
  readonly att: string;
  /** 0052's CRM deletion receipt, and the ERP receipt it has to cite to exist. */
  readonly tomb: string;
  readonly erpTomb: string;
  /** 0094's therapeutic area and the class under it. */
  readonly area: string;
  readonly klass: string;
  /** 0132's sales line, the parent a territory and a line's product listing reference. */
  readonly line: string;
  /** 0135's pharmacy and its pin, the parents the place references need. */
  readonly pharm: string;
  readonly place: string;
  /** 0140-0142's content library: an item with a draft version, a file of it, a second item
   * with no version (so a version probe meets no open-version index first), and a
   * presentation at the visit above. */
  readonly citem: string;
  readonly citem2: string;
  readonly cver: string;
  readonly cfile: string;
  readonly cpres: string;
  /** 0181's licence import and a licence from it, the parents the register's references need. */
  readonly limp: string;
  readonly lic: string;
  /** 0210's draft disclosure export, the parent its history and a correction reference. */
  readonly tovd: string;
  /** 0226's specialty-list entry, the parent a doctor's filing references. */
  readonly dsp: string;
  /** A marketing request, the parent 0280's all-away episode references. */
  readonly mreq: string;
}

const fixture = (p: "a" | "b"): Fixture => ({
  rep1: `${p}0000000-0000-4000-8000-000000000001`,
  rep2: `${p}0000000-0000-4000-8000-000000000002`,
  terr1: `${p}0000000-0000-4000-8000-000000000011`,
  terr2: `${p}0000000-0000-4000-8000-000000000012`,
  cyc: `${p}0000000-0000-4000-8000-000000000021`,
  plan: `${p}0000000-0000-4000-8000-000000000031`,
  vis: `${p}0000000-0000-4000-8000-000000000041`,
  lot: `${p}0000000-0000-4000-8000-000000000051`,
  tx: `${p}0000000-0000-4000-8000-000000000061`,
  cnt: `${p}0000000-0000-4000-8000-000000000071`,
  issue: `${p}0000000-0000-4000-8000-0000000000e1`,
  unit: `${p}0000000-0000-4000-8000-0000000000f1`,
  obl: `${p}0000000-0000-4000-8000-000000000081`,
  ntf: `${p}0000000-0000-4000-8000-000000000091`,
  endp: `${p}0000000-0000-4000-8000-0000000000a1`,
  dev: `${p}0000000-0000-4000-8000-0000000000e1`,
  prop: `${p}0000000-0000-4000-8000-0000000000d1`,
  claim: `${p}0000000-0000-4000-8000-0000000000b1`,
  att: `${p}0000000-0000-4000-8000-0000000000c1`,
  // Not uuids: 0052 shapes these `crmtomb_` + 32 hex and `tomb_` + 12-40, deliberately unlike
  // each other and unlike the ERP's, so no reader can confuse the two receipts.
  // Written out rather than computed: 0052 wants exactly 32 hex after `crmtomb_`, and the
  // first version of this got it to 31 by slicing.
  tomb: `crmtomb_${p}${"0".repeat(31)}`,
  erpTomb: `tomb_${p}${"0".repeat(31)}`,
  area: `${p}0000000-0000-4000-8000-0000000000e1`,
  klass: `${p}0000000-0000-4000-8000-0000000000e2`,
  line: `${p}0000000-0000-4000-8000-0000000000e3`,
  pharm: `${p}0000000-0000-4000-8000-000000000135`,
  place: `${p}0000000-0000-4000-8000-000000001135`,
  citem: `${p}0000000-0000-4000-8000-000000000141`,
  citem2: `${p}0000000-0000-4000-8000-000000000142`,
  cver: `${p}0000000-0000-4000-8000-000000000143`,
  cfile: `${p}0000000-0000-4000-8000-000000000144`,
  cpres: `${p}0000000-0000-4000-8000-000000000145`,
  limp: `${p}0000000-0000-4000-8000-000000000181`,
  lic: `${p}0000000-0000-4000-8000-000000001181`,
  tovd: `${p}0000000-0000-4000-8000-000000000210`,
  dsp: `${p}0000000-0000-4000-8000-000000000226`,
  mreq: `${p}0000000-0000-4000-8000-000000000280`,
});

const A = fixture("a");
const B = fixture("b");
const SIG = "0".repeat(64);

/** A whole draft `crm.tov_disclosure` row for the probes (0210): preparer, approver, discarder, superseded. */
const tovd = (approver: string, discarder: string, supersedes: string): string =>
  `INSERT INTO crm.tov_disclosure
     (tenant_id, reporting_year, country, currency, status, prepared_by, content, csv, content_sha256, blocking_issues,
      approved_by, approved_at, discarded_by, discarded_at, discard_reason, supersedes_id, supersede_reason,
      rd_amount, rd_source)
   VALUES ($1, 2026, 'AE', 'AED', ${approver !== "NULL" ? "'final'" : discarder !== "NULL" ? "'discarded'" : "'draft'"}, $2,
           '{}'::jsonb, 'x', repeat('c', 64), 0,
           ${approver}, ${approver !== "NULL" ? "now()" : "NULL"}, ${discarder}, ${discarder !== "NULL" ? "now()" : "NULL"},
           ${discarder !== "NULL" ? "'fk probe discard reason'" : "NULL"},
           ${supersedes}, ${supersedes !== "NULL" ? "'fk probe supersede reason'" : "NULL"}, 0, 'fk probe R&D source')`;

/** A whole `crm.rep_absence` row for the probes (0230): the person, the delegate, the recorder. */
const ABS = (rep: string, delegate: string, recorder: string, column = "delegate_rep_profile_id"): string =>
  `INSERT INTO crm.rep_absence (tenant_id, rep_profile_id, starts_on, ends_on, starts_at, ends_at, ${column}, reason, recorded_by)
   VALUES ($1, ${rep}, DATE '2026-03-01', DATE '2026-03-02', TIMESTAMPTZ '2026-03-01 00:00Z', TIMESTAMPTZ '2026-03-03 00:00Z',
           ${delegate}, 'fk probe absence', ${recorder})`;

/** A whole `crm.sample_count_adjustment` row for the probes (0180): count, rep, requester. */
const sca = (count: string, rep: string, requester: string): string =>
  `INSERT INTO crm.sample_count_adjustment
     (tenant_id, count_id, rep_profile_id, requested_by, reasons, lines, auto_approve_units, escalate_after_hours)
   VALUES ($1, ${count}, ${rep}, ${requester}, '{over_threshold}', '[]'::jsonb, 0, 48)`;

/** A whole `crm.hcp_licence` row for the probes (0181): source, import, recorder. */
const lic = (source: string, importId: string, recorder: string): string =>
  `INSERT INTO crm.hcp_licence
     (tenant_id, erp_contact_id, source, import_id, recorded_by, hcp_name, licence_number, issuing_authority, country, valid_from)
   VALUES ($1, 'contact-fk-2', '${source}', ${importId}, ${recorder}, 'Dr FK', 'FK-LIC-P', 'FK Authority', 'AE', DATE '2026-01-01')`;

/**
 * Whole `crm.marketing_request` rows for the probes (0146). The triggers are off during a probe,
 * so the CHECKs are all that must hold: a decided step has its time, a refusal its reason, a
 * completed request its actual cost. The tail names, in order: required steps, state, requester,
 * territory, visit, manager, marketing signer, and a spare.
 */
const MR_INSERT = `INSERT INTO crm.marketing_request
    (tenant_id, erp_account_id, erp_contact_id, hcp_name, erp_item_id, request_type, planned_on,
     estimated_cost, currency, justification, tov_category,
     required_steps, state, rep_profile_id, territory_id, visit_id, manager_decided_by, marketing_decided_by,
     manager_decided_at, marketing_decided_at)
  SELECT $1::uuid, 'acct-fk', 'contact-fk', 'Dr FK', 'item-fk', 'other', DATE '2026-03-01', 50.00, 'USD',
         'the composite-key probe needs a request', 'other',
         v.steps::text[], v.st, v.rep::uuid, v.terr::uuid, v.vis::uuid, v.mgr::uuid, v.mkt::uuid,
         CASE WHEN v.mgr IS NULL THEN NULL ELSE now() END, CASE WHEN v.mkt IS NULL THEN NULL ELSE now() END
    FROM (VALUES`;
// Closed by the probe's own tail: `(steps, state, rep, terr, visit, mgr, mkt, spare)) v(...)`.
const MR_TAIL = `) v(steps, st, rep, terr, vis, mgr, mkt, spare)`;
const MR_INSERT_REFUSED = `INSERT INTO crm.marketing_request
    (tenant_id, rep_profile_id, erp_account_id, erp_contact_id, hcp_name, erp_item_id, request_type, planned_on,
     estimated_cost, currency, justification, tov_category, required_steps, state,
     refused_by, refused_at, refused_step, refusal_reason)
  VALUES ($1, $2, 'acct-fk', 'contact-fk', 'Dr FK', 'item-fk', 'other', DATE '2026-03-01', 50.00, 'USD',
          'the composite-key probe needs a request', 'other', '{manager}', 'refused',
          $3, now(), 'manager', 'the composite-key probe refuses it')`;
const MR_INSERT_COMPLETED = `INSERT INTO crm.marketing_request
    (tenant_id, rep_profile_id, erp_account_id, erp_contact_id, hcp_name, erp_item_id, request_type, planned_on,
     estimated_cost, currency, justification, tov_category, required_steps, state,
     manager_decided_by, manager_decided_at,
     actual_cost, actual_currency, actual_on, actual_recorded_by, actual_recorded_at, expense_claim_id)
  VALUES ($1, $2, 'acct-fk', 'contact-fk', 'Dr FK', 'item-fk', 'other', DATE '2026-03-01', 50.00, 'USD',
          'the composite-key probe needs a request', 'other', '{manager}', 'completed',
          $3, now(), 45.00, 'USD', DATE '2026-03-01', $4, now(), $5::uuid)`;

/** One probe per hardened reference: a tenant-B row that tries to name a tenant-A record. */
interface Probe {
  /** What the row is, for the test name. */
  readonly what: string;
  readonly sql: string;
  readonly params: readonly string[];
}

const PROBES: Readonly<Record<string, Probe>> = {
  contact_specialty_specialty_id_fkey: {
    what: "a doctor filed under another tenant's specialty",
    sql: `INSERT INTO crm.contact_specialty (tenant_id, erp_contact_id, specialty_id) VALUES ($1, 'contact-fk', $2)`,
    params: [TENANT_FK_B, A.dsp],
  },
  contact_specialty_import_imported_by_fkey: {
    what: "a specialty import recorded as another tenant's rep's",
    sql: `INSERT INTO crm.contact_specialty_import (tenant_id, imported_by, reason, sha256, row_count, filed, changed, unchanged, refused)
          VALUES ($1, $2, 'fk probe specialty import', repeat('a', 64), 0, 0, 0, 0, 0)`,
    params: [TENANT_FK_B, A.rep1],
  },
  rep_stock_location_rep_profile_id_fkey: {
    what: "another tenant's rep given a stock location",
    sql: `INSERT INTO crm.rep_stock_location (tenant_id, rep_profile_id, erp_warehouse_id) VALUES ($1, $2, 'loc-probe')`,
    params: [TENANT_FK_B, A.rep1],
  },
  sample_issue_rep_profile_id_fkey: {
    what: "an ERP issue made to another tenant's rep",
    sql: `INSERT INTO crm.sample_issue (tenant_id, erp_movement_id, rep_profile_id, erp_location_id, erp_item_id,
                                       quantity, issued_at, lot_id, status)
          VALUES ($1, 'sm-probe', $2, 'loc', 'item-fk', 1, now(), $3, 'awaiting_receipt')`,
    params: [TENANT_FK_B, A.rep1, B.lot],
  },
  sample_issue_lot_id_fkey: {
    what: "an ERP issue of another tenant's lot",
    sql: `INSERT INTO crm.sample_issue (tenant_id, erp_movement_id, rep_profile_id, erp_location_id, erp_item_id,
                                       quantity, issued_at, lot_id, status)
          VALUES ($1, 'sm-probe', $2, 'loc', 'item-fk', 1, now(), $3, 'awaiting_receipt')`,
    params: [TENANT_FK_B, B.rep1, A.lot],
  },
  sample_issue_disputed_by_fkey: {
    what: "an issue disputed by another tenant's rep",
    sql: `UPDATE crm.sample_issue SET disputed_by = $2 WHERE id = $1`,
    params: [B.issue, A.rep1],
  },
  sample_issue_resolved_by_fkey: {
    what: "an issue resolved by another tenant's rep",
    sql: `UPDATE crm.sample_issue SET resolved_by = $2 WHERE id = $1`,
    params: [B.issue, A.rep1],
  },
  sample_transaction_issue_id_fkey: {
    what: "a receipt confirming another tenant's ERP issue",
    sql: `INSERT INTO crm.sample_transaction (id, tenant_id, lot_id, rep_profile_id, kind, quantity,
                                              erp_warehouse_id, occurred_at, issue_id)
          VALUES (gen_random_uuid(), $1, $2, $3, 'receipt', 1, 'wh', now(), $4)`,
    params: [TENANT_FK_B, B.lot, B.rep1, A.issue],
  },
  sample_transaction_declared_by_fkey: {
    what: "a receipt declared by another tenant's rep",
    sql: `INSERT INTO crm.sample_transaction (id, tenant_id, lot_id, rep_profile_id, kind, quantity,
                                              erp_warehouse_id, occurred_at, declared_by, reason)
          VALUES (gen_random_uuid(), $1, $2, $3, 'receipt', 1, 'wh', now(), $4, 'probe')`,
    params: [TENANT_FK_B, B.lot, B.rep1, A.rep1],
  },
  sample_unit_lot_id_fkey: {
    what: "a controlled unit of another tenant's lot",
    sql: `INSERT INTO crm.sample_unit (tenant_id, lot_id, serial) VALUES ($1, $2, 'SN-PROBE')`,
    params: [TENANT_FK_B, A.lot],
  },
  sample_unit_holder_rep_profile_id_fkey: {
    what: "a controlled unit held by another tenant's rep",
    sql: `INSERT INTO crm.sample_unit (tenant_id, lot_id, serial, status, holder_rep_profile_id)
          VALUES ($1, $2, 'SN-PROBE', 'held', $3)`,
    params: [TENANT_FK_B, B.lot, A.rep1],
  },
  sample_unit_movement_transaction_id_fkey: {
    what: "a unit movement naming another tenant's ledger row",
    sql: `INSERT INTO crm.sample_unit_movement (tenant_id, transaction_id, unit_id, from_status, to_status,
                                                accountable_rep_profile_id)
          VALUES ($1, $2, $3, 'held', 'held', $4)`,
    params: [TENANT_FK_B, A.tx, B.unit, B.rep1],
  },
  sample_unit_movement_unit_id_fkey: {
    what: "a movement of another tenant's unit",
    sql: `INSERT INTO crm.sample_unit_movement (tenant_id, transaction_id, unit_id, from_status, to_status,
                                                accountable_rep_profile_id)
          VALUES ($1, $2, $3, 'held', 'held', $4)`,
    params: [TENANT_FK_B, B.tx, A.unit, B.rep1],
  },
  sample_unit_movement_accountable_rep_profile_id_fkey: {
    what: "a unit made the responsibility of another tenant's rep",
    sql: `INSERT INTO crm.sample_unit_movement (tenant_id, transaction_id, unit_id, from_status, to_status,
                                                accountable_rep_profile_id)
          VALUES ($1, $2, $3, 'held', 'held', $4)`,
    params: [TENANT_FK_B, B.tx, B.unit, A.rep1],
  },
  sample_unit_movement_witness_rep_profile_id_fkey: {
    what: "a destruction witnessed by another tenant's rep",
    sql: `INSERT INTO crm.sample_unit_movement (tenant_id, transaction_id, unit_id, from_status, to_status,
                                                accountable_rep_profile_id, witness_rep_profile_id)
          VALUES ($1, $2, $3, 'held', 'held', $4, $5)`,
    params: [TENANT_FK_B, B.tx, B.unit, B.rep1, A.rep1],
  },
  sample_count_unit_count_id_fkey: {
    what: "a unit seen by another tenant's count",
    sql: `INSERT INTO crm.sample_count_unit (tenant_id, count_id, unit_id) VALUES ($1, $2, $3)`,
    params: [TENANT_FK_B, A.cnt, B.unit],
  },
  sample_count_unit_unit_id_fkey: {
    what: "a count that saw another tenant's unit",
    sql: `INSERT INTO crm.sample_count_unit (tenant_id, count_id, unit_id) VALUES ($1, $2, $3)`,
    params: [TENANT_FK_B, B.cnt, A.unit],
  },
  sample_reconciliation_rep_profile_id_fkey: {
    what: "a reconciliation of another tenant's rep",
    sql: `INSERT INTO crm.sample_reconciliation (tenant_id, rep_profile_id, erp_location_id, difference_count,
                                                 fingerprint, findings)
          VALUES ($1, $2, 'loc', 0, $3, '[]'::jsonb)`,
    params: [TENANT_FK_B, A.rep1, SIG],
  },
  account_assignment_territory_id_fkey: {
    what: "an account assigned to another tenant's territory",
    sql: `INSERT INTO crm.account_assignment (tenant_id, erp_account_id, territory_id, valid_from)
          VALUES ($1, 'acct-probe', $2, DATE '2021-01-01')`,
    params: [TENANT_FK_B, A.terr1],
  },
  territory_parent_id_fkey: {
    what: "a territory whose parent is in another tenant",
    sql: `INSERT INTO crm.territory (tenant_id, code, name, parent_id)
          VALUES ($1, 'FK-PROBE', 'Probe', $2)`,
    params: [TENANT_FK_B, A.terr1],
  },
  territory_assignment_territory_id_fkey: {
    what: "a rep assigned to another tenant's territory",
    sql: `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
          VALUES ($1, $2, $3, 'primary', DATE '2021-01-01')`,
    params: [TENANT_FK_B, A.terr1, B.rep2],
  },
  territory_assignment_rep_profile_id_fkey: {
    what: "another tenant's rep assigned to a territory",
    sql: `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
          VALUES ($1, $2, $3, 'primary', DATE '2021-01-01')`,
    params: [TENANT_FK_B, B.terr2, A.rep1],
  },
  call_plan_cycle_id_fkey: {
    what: "a call plan in another tenant's cycle",
    sql: `INSERT INTO crm.call_plan (tenant_id, cycle_id, rep_profile_id) VALUES ($1, $2, $3)`,
    params: [TENANT_FK_B, A.cyc, B.rep1],
  },
  call_plan_rep_profile_id_fkey: {
    what: "a call plan for another tenant's rep",
    sql: `INSERT INTO crm.call_plan (tenant_id, cycle_id, rep_profile_id) VALUES ($1, $2, $3)`,
    params: [TENANT_FK_B, B.cyc, A.rep1],
  },
  call_plan_submitted_by_fkey: {
    what: "a call plan submitted by another tenant's rep",
    sql: `INSERT INTO crm.call_plan (tenant_id, cycle_id, rep_profile_id, status, submitted_at, submitted_by)
          VALUES ($1, $2, $3, 'submitted', now(), $4)`,
    params: [TENANT_FK_B, B.cyc, B.rep2, A.rep1],
  },
  call_plan_approved_by_fkey: {
    what: "a call plan approved by another tenant's rep",
    sql: `INSERT INTO crm.call_plan (tenant_id, cycle_id, rep_profile_id, status,
                                     submitted_at, submitted_by, approved_at, approved_by)
          VALUES ($1, $2, $3, 'approved', now(), $4, now(), $5)`,
    params: [TENANT_FK_B, B.cyc, B.rep2, B.rep1, A.rep1],
  },
  call_plan_superseded_by_fkey: {
    what: "a call plan superseded by another tenant's plan",
    sql: `INSERT INTO crm.call_plan (tenant_id, cycle_id, rep_profile_id, status, superseded_by)
          VALUES ($1, $2, $3, 'superseded', $4)`,
    params: [TENANT_FK_B, B.cyc, B.rep2, A.plan],
  },
  call_plan_product_call_plan_id_fkey: {
    what: "a product line on another tenant's call plan",
    sql: `INSERT INTO crm.call_plan_product (tenant_id, call_plan_id, erp_item_id, position)
          VALUES ($1, $2, 'item-probe', 1)`,
    params: [TENANT_FK_B, A.plan],
  },
  call_plan_target_call_plan_id_fkey: {
    what: "a target on another tenant's call plan",
    sql: `INSERT INTO crm.call_plan_target (tenant_id, call_plan_id, erp_account_id, target_calls)
          VALUES ($1, $2, 'acct-probe', 1)`,
    params: [TENANT_FK_B, A.plan],
  },
  visit_rep_profile_id_fkey: {
    what: "a visit recorded by another tenant's rep",
    sql: `INSERT INTO crm.visit (id, tenant_id, rep_profile_id, erp_account_id, planned_for)
          VALUES (gen_random_uuid(), $1, $2, 'acct-fk', DATE '2026-02-03')`,
    params: [TENANT_FK_B, A.rep1],
  },
  visit_product_visit_id_fkey: {
    what: "a detailing line on another tenant's visit",
    sql: `INSERT INTO crm.visit_product (tenant_id, visit_id, erp_item_id, position)
          VALUES ($1, $2, 'item-probe', 1)`,
    params: [TENANT_FK_B, A.vis],
  },
  sample_transaction_lot_id_fkey: {
    what: "a custody movement of another tenant's lot",
    sql: `INSERT INTO crm.sample_transaction (id, tenant_id, lot_id, rep_profile_id, kind, quantity, reason, occurred_at)
          VALUES (gen_random_uuid(), $1, $2, $3, 'adjustment_in', 1, 'probe', now())`,
    params: [TENANT_FK_B, A.lot, B.rep1],
  },
  sample_transaction_rep_profile_id_fkey: {
    what: "a custody movement by another tenant's rep",
    sql: `INSERT INTO crm.sample_transaction (id, tenant_id, lot_id, rep_profile_id, kind, quantity, reason, occurred_at)
          VALUES (gen_random_uuid(), $1, $2, $3, 'adjustment_in', 1, 'probe', now())`,
    params: [TENANT_FK_B, B.lot, A.rep1],
  },
  sample_transaction_witness_rep_profile_id_fkey: {
    what: "a destruction witnessed by another tenant's rep",
    sql: `INSERT INTO crm.sample_transaction (id, tenant_id, lot_id, rep_profile_id, kind, quantity, reason,
                                              witness_rep_profile_id, occurred_at)
          VALUES (gen_random_uuid(), $1, $2, $3, 'destruction', 1, 'probe', $4, now())`,
    params: [TENANT_FK_B, B.lot, B.rep1, A.rep1],
  },
  sample_movement_unmirrored_transaction_id_fkey: {
    what: "an unmirrored-movement record naming another tenant's movement",
    sql: `INSERT INTO crm.sample_movement_unmirrored (tenant_id, transaction_id, reason) VALUES ($1, $2, 'no_witness')`,
    params: [TENANT_FK_B, A.tx],
  },
  sample_transaction_counterparty_rep_profile_id_fkey: {
    what: "a transfer out to another tenant's rep",
    sql: `INSERT INTO crm.sample_transaction (id, tenant_id, lot_id, rep_profile_id, kind, quantity,
                                              counterparty_rep_profile_id, occurred_at)
          VALUES (gen_random_uuid(), $1, $2, $3, 'transfer_out', 1, $4, now())`,
    params: [TENANT_FK_B, B.lot, B.rep1, A.rep1],
  },
  sample_transaction_visit_id_fkey: {
    what: "a disbursement attached to another tenant's visit",
    sql: `INSERT INTO crm.sample_transaction (id, tenant_id, lot_id, rep_profile_id, kind, quantity,
                                              erp_account_id, recipient_name, signature_sha256, visit_id, occurred_at)
          VALUES (gen_random_uuid(), $1, $2, $3, 'disbursement', 1, 'acct-fk', 'Dr Probe', $4, $5, now())`,
    params: [TENANT_FK_B, B.lot, B.rep1, SIG, A.vis],
  },
  sample_transaction_transfer_of_fkey: {
    what: "a recall of another tenant's transfer",
    sql: `INSERT INTO crm.sample_transaction (id, tenant_id, lot_id, rep_profile_id, kind, quantity,
                                              counterparty_rep_profile_id, transfer_of, occurred_at)
          VALUES (gen_random_uuid(), $1, $2, $3, 'transfer_recall', 1, $4, $5, now())`,
    params: [TENANT_FK_B, B.lot, B.rep1, B.rep2, A.tx],
  },
  disposal_policy_change_changed_by_fkey: {
    what: "a policy change attributed to another tenant's rep",
    // Every from/to column is supplied, unlike the route, which supplies only what the
    // policy should BECOME. 0059's trigger fills the rest — and this probe runs with the
    // table's user triggers off, as the whole file does, so the NOT NULLs would answer
    // first and the foreign key would never be reached.
    sql: `INSERT INTO crm.disposal_policy_change
            (tenant_id, changed_by, reason, grace_days_from, grace_days_to,
             auto_writeoff_promo_from, auto_writeoff_promo_to)
          VALUES ($1, $2, 'probing the composite key', 30, 7, false, false)`,
    params: [TENANT_FK_B, A.rep1],
  },
  sample_transaction_count_id_fkey: {
    what: "an adjustment claiming to come from another tenant's count",
    sql: `INSERT INTO crm.sample_transaction (id, tenant_id, lot_id, rep_profile_id, kind, quantity,
                                              reason, occurred_at, count_id)
          VALUES (gen_random_uuid(), $1, $2, $3, 'adjustment_out', 1, 'probe', now(), $4)`,
    params: [TENANT_FK_B, B.lot, B.rep1, A.cnt],
  },
  sample_holding_rep_profile_id_fkey: {
    what: "a derived balance held by another tenant's rep",
    sql: `INSERT INTO crm.sample_holding (tenant_id, rep_profile_id, lot_id, quantity_on_hand, quantity_in_transit)
          VALUES ($1, $2, $3, 0, 0)`,
    params: [TENANT_FK_B, A.rep1, B.lot],
  },
  sample_holding_lot_id_fkey: {
    what: "a derived balance of another tenant's lot",
    sql: `INSERT INTO crm.sample_holding (tenant_id, rep_profile_id, lot_id, quantity_on_hand, quantity_in_transit)
          VALUES ($1, $2, $3, 0, 0)`,
    params: [TENANT_FK_B, B.rep2, A.lot],
  },
  sample_count_rep_profile_id_fkey: {
    what: "a stock count of another tenant's rep's bag",
    sql: `INSERT INTO crm.sample_count (tenant_id, rep_profile_id, counted_by, counted_at)
          VALUES ($1, $2, $3, now())`,
    params: [TENANT_FK_B, A.rep1, B.rep1],
  },
  sample_count_counted_by_fkey: {
    what: "a stock count carried out by another tenant's rep",
    sql: `INSERT INTO crm.sample_count (tenant_id, rep_profile_id, counted_by, counted_at)
          VALUES ($1, $2, $3, now())`,
    params: [TENANT_FK_B, B.rep2, A.rep1],
  },
  sample_count_line_count_id_fkey: {
    what: "a count line on another tenant's count",
    sql: `INSERT INTO crm.sample_count_line (tenant_id, count_id, lot_id, counted_quantity, expected_quantity)
          VALUES ($1, $2, $3, 1, 1)`,
    params: [TENANT_FK_B, A.cnt, B.lot],
  },
  sample_count_line_lot_id_fkey: {
    what: "a count line for another tenant's lot",
    sql: `INSERT INTO crm.sample_count_line (tenant_id, count_id, lot_id, counted_quantity, expected_quantity)
          VALUES ($1, $2, $3, 1, 1)`,
    params: [TENANT_FK_B, B.cnt, A.lot],
  },
  disposal_obligation_rep_profile_id_fkey: {
    what: "a disposal obligation raised against another tenant's rep",
    sql: `INSERT INTO crm.disposal_obligation (tenant_id, rep_profile_id, lot_id, quantity_at_discovery,
                                               expired_on, discovered_on, due_by)
          VALUES ($1, $2, $3, 1, DATE '2026-01-05', DATE '2026-01-06', DATE '2026-02-05')`,
    params: [TENANT_FK_B, A.rep1, B.lot],
  },
  disposal_obligation_lot_id_fkey: {
    what: "a disposal obligation for another tenant's lot",
    sql: `INSERT INTO crm.disposal_obligation (tenant_id, rep_profile_id, lot_id, quantity_at_discovery,
                                               expired_on, discovered_on, due_by)
          VALUES ($1, $2, $3, 1, DATE '2026-01-05', DATE '2026-01-06', DATE '2026-02-05')`,
    params: [TENANT_FK_B, B.rep2, A.lot],
  },
  disposal_obligation_resolving_transaction_id_fkey: {
    what: "a disposal resolved by another tenant's movement",
    sql: `INSERT INTO crm.disposal_obligation (tenant_id, rep_profile_id, lot_id, quantity_at_discovery,
                                               expired_on, discovered_on, due_by,
                                               status, resolved_on, resolution, resolving_transaction_id)
          VALUES ($1, $2, $3, 1, DATE '2026-01-05', DATE '2026-01-06', DATE '2026-02-05',
                  'resolved', DATE '2026-01-20', 'destroyed', $4)`,
    params: [TENANT_FK_B, B.rep2, B.lot, A.tx],
  },
  disposal_obligation_continues_obligation_id_fkey: {
    what: "a disposal continuing another tenant's obligation",
    sql: `INSERT INTO crm.disposal_obligation (tenant_id, rep_profile_id, lot_id, quantity_at_discovery,
                                               expired_on, discovered_on, due_by, continues_obligation_id)
          VALUES ($1, $2, $3, 1, DATE '2026-01-05', DATE '2026-01-06', DATE '2026-02-05', $4)`,
    params: [TENANT_FK_B, B.rep2, B.lot, A.obl],
  },
  tenant_tombstone_attestation_tombstone_fkey: {
    what: "an attestation hung off another tenant's deletion receipt",
    sql: `INSERT INTO crm.tenant_tombstone_attestation
            (tenant_id, tombstone_id, table_name, outcome)
          VALUES ($1, $2, 'visit', 'nothing_to_erase')`,
    params: [TENANT_FK_B, A.tomb],
  },
  expense_claim_rep_profile_id_fkey: {
    what: "an expense claim filed by another tenant's rep",
    sql: `INSERT INTO crm.expense_claim (tenant_id, rep_profile_id, crm_category, amount, currency, incurred_on)
          VALUES ($1, $2, 'travel', 10.00, 'USD', DATE '2026-01-10')`,
    params: [TENANT_FK_B, A.rep1],
  },
  expense_claim_approved_by_fkey: {
    what: "an expense claim approved by another tenant's rep",
    sql: `INSERT INTO crm.expense_claim (tenant_id, rep_profile_id, crm_category, amount, currency, incurred_on,
                                         erp_ledger_account_code, state, approved_at, approved_by)
          VALUES ($1, $2, 'travel', 10.00, 'USD', DATE '2026-01-10', '6000', 'approved', now(), $3)`,
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  expense_claim_rejected_by_fkey: {
    what: "an expense claim rejected by another tenant's rep",
    sql: `INSERT INTO crm.expense_claim (tenant_id, rep_profile_id, crm_category, amount, currency, incurred_on,
                                         erp_ledger_account_code, state, rejected_at, rejected_by)
          VALUES ($1, $2, 'travel', 10.00, 'USD', DATE '2026-01-10', '6000', 'rejected', now(), $3)`,
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  expense_claim_withdrawn_by_fkey: {
    what: "an expense claim withdrawn by another tenant's rep",
    sql: `INSERT INTO crm.expense_claim (tenant_id, rep_profile_id, crm_category, amount, currency, incurred_on,
                                         erp_ledger_account_code, state, submitted_at, approved_at, approved_by,
                                         posted_at, erp_expense_id, withdrawn_at, withdrawn_by, withdrawal_reason)
          VALUES ($1, $2, 'travel', 10.00, 'USD', DATE '2026-01-10', '6000', 'withdrawn', now(), now(), $3,
                  now(), 'rec_fk_probe', now(), $4, 'the ERP refused it and it will not be paid')`,
    params: [TENANT_FK_B, B.rep1, B.rep2, A.rep1],
  },
  expense_claim_corrects_claim_id_fkey: {
    what: "an expense claim correcting another tenant's claim",
    sql: `INSERT INTO crm.expense_claim (tenant_id, rep_profile_id, crm_category, amount, currency, incurred_on,
                                         corrects_claim_id)
          VALUES ($1, $2, 'travel', 10.00, 'USD', DATE '2026-01-10', $3)`,
    params: [TENANT_FK_B, B.rep1, A.claim],
  },
  notification_recipient_rep_profile_id_fkey: {
    what: "a notification addressed to another tenant's rep",
    sql: `INSERT INTO crm.notification (tenant_id, recipient_rep_profile_id, kind, severity, subject, body, dedup_key)
          VALUES ($1, $2, 'erp_write_failed', 'warning', 'Probe', 'Probe', 'fk-probe')`,
    params: [TENANT_FK_B, A.rep1],
  },
  /**
   * The four copied columns are supplied by hand HERE AND NOWHERE ELSE, because this probe
   * runs with `DISABLE TRIGGER USER` in force.
   *
   * `crm.notification_delivery_context` (0046) is a BEFORE INSERT trigger that fills them,
   * and they are NOT NULL — and `ExecConstraints` runs before the AFTER-row referential
   * trigger, so with the trigger silenced the probe would answer 23502 and this suite would
   * pass on a not-null violation while believing it had tested a foreign key. Supplying them
   * is what leaves the endpoint reference as the thing that refuses.
   */
  outbox_revived_by_fkey: {
    what: "a dead letter revived by another tenant's rep",
    sql: `INSERT INTO crm.outbox (tenant_id, entity, operation, payload, target_record_id,
                                  source_table, source_id, revived_by)
          VALUES ($1, 'StockMovement', 'create', '{}'::jsonb, 'rec-fk-probe',
                  'crm.sample_transaction', gen_random_uuid(), $2)`,
    params: [TENANT_FK_B, A.rep1],
  },
  rep_role_rep_profile_id_fkey: {
    what: "a role granted to another tenant's rep",
    sql: `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
          VALUES ($1, $2, 'compliance', $3, CURRENT_DATE)`,
    params: [TENANT_FK_B, A.rep1, B.rep1],
  },
  rep_role_granted_by_fkey: {
    what: "a role granted BY another tenant's rep — the shipped bug's column",
    sql: `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
          VALUES ($1, $2, 'compliance', $3, CURRENT_DATE)`,
    params: [TENANT_FK_B, B.rep2, A.rep1],
  },
  rep_role_revoked_by_fkey: {
    what: "a role revoked BY another tenant's rep — the shipped bug's other column",
    sql: `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from, revoked_by, revoked_at)
          VALUES ($1, $2, 'compliance', $3, CURRENT_DATE, $4, now())`,
    params: [TENANT_FK_B, B.rep2, B.rep1, A.rep1],
  },

  // --- 0037's eight. -------------------------------------------------------------------
  //
  // `crm.attachment` has no column default for `id` and several CHECKs that fire ahead of
  // any foreign key, so each probe below supplies a whole valid row and varies exactly one
  // reference. `subject_id` is `gen_random_uuid()` rather than a fixture id on purpose:
  // `uq_attachment_current` is UNIQUE (tenant_id, subject_table, subject_id, purpose) WHERE
  // status = 'current', and a unique index is checked during the heap insert — ahead of the
  // referential triggers — so reusing the fixture's subject would answer 23505 and the probe
  // would pass for the wrong constraint. With the user triggers disabled nothing resolves
  // `subject_id`, so an unused one is free.
  attachment_uploaded_by_fkey: {
    what: "an attachment uploaded by another tenant's rep",
    sql: `INSERT INTO crm.attachment (id, tenant_id, purpose, subject_table, subject_id,
                                      content_type, byte_size, content_sha256, uploaded_by)
          VALUES (gen_random_uuid(), $1, 'expense_receipt', 'crm.expense_claim',
                  gen_random_uuid(), 'image/png', 64, $3, $2)`,
    params: [TENANT_FK_B, A.rep1, SIG],
  },
  attachment_supersedes_attachment_id_fkey: {
    what: "an attachment superseding another tenant's attachment",
    sql: `INSERT INTO crm.attachment (id, tenant_id, purpose, subject_table, subject_id,
                                      content_type, byte_size, content_sha256, uploaded_by,
                                      supersedes_attachment_id)
          VALUES (gen_random_uuid(), $1, 'expense_receipt', 'crm.expense_claim',
                  gen_random_uuid(), 'image/png', 64, $3, $2, $4)`,
    params: [TENANT_FK_B, B.rep1, SIG, A.att],
  },
  attachment_superseded_by_attachment_id_fkey: {
    what: "an attachment superseded by another tenant's attachment",
    // The one deferred reference here: it is not checked until `SET CONSTRAINTS ALL
    // IMMEDIATE` in `attempt`. `status = 'superseded'` and a reason are both forced by
    // CHECKs (`attachment_superseded_pair`, `attachment_superseded_reason`), which is why
    // this row is not just the one above with a different column set.
    sql: `INSERT INTO crm.attachment (id, tenant_id, purpose, subject_table, subject_id,
                                      content_type, byte_size, content_sha256, uploaded_by,
                                      status, superseded_by_attachment_id, superseded_reason)
          VALUES (gen_random_uuid(), $1, 'expense_receipt', 'crm.expense_claim',
                  gen_random_uuid(), 'image/png', 64, $3, $2,
                  'superseded', $4, 'fk probe')`,
    params: [TENANT_FK_B, B.rep1, SIG, A.att],
  },
  attachment_blob_attachment_id_fkey: {
    what: "bytes stored against another tenant's attachment",
    // A real PNG magic number, and 8 octets satisfies `attachment_blob_size`. `decode`
    // rather than a bytea literal so no backslash has to survive a template literal.
    sql: `INSERT INTO crm.attachment_blob (tenant_id, attachment_id, content)
          VALUES ($1, $2, decode('89504e470d0a1a0a', 'hex'))`,
    params: [TENANT_FK_B, A.att],
  },
  attachment_access_attachment_id_fkey: {
    what: "a read recorded against another tenant's attachment",
    sql: `INSERT INTO crm.attachment_access (tenant_id, attachment_id, read_by) VALUES ($1, $2, $3)`,
    params: [TENANT_FK_B, A.att, B.rep1],
  },
  attachment_access_read_by_fkey: {
    what: "a read recorded for another tenant's rep",
    sql: `INSERT INTO crm.attachment_access (tenant_id, attachment_id, read_by) VALUES ($1, $2, $3)`,
    params: [TENANT_FK_B, B.att, A.rep1],
  },
  notification_endpoint_change_endpoint_id_fkey: {
    what: "an amendment to another tenant's endpoint",
    // Every from/to column is supplied, unlike the store, which supplies only the desired
    // state and lets 0060's trigger stamp the rest — this file runs with the table's user
    // triggers off, so the NOT NULLs would answer before the foreign key is reached.
    sql: `INSERT INTO crm.notification_endpoint_change
            (tenant_id, endpoint_id, changed_by, reason,
             min_severity_from, min_severity_to, enabled_from, enabled_to)
          VALUES ($1, $2, $3, 'probing the composite key', 'warning', 'urgent', true, true)`,
    params: [TENANT_FK_B, A.endp, B.rep1],
  },
  notification_endpoint_change_changed_by_fkey: {
    what: "an amendment attributed to another tenant's rep",
    sql: `INSERT INTO crm.notification_endpoint_change
            (tenant_id, endpoint_id, changed_by, reason,
             min_severity_from, min_severity_to, enabled_from, enabled_to)
          VALUES ($1, $2, $3, 'probing the composite key', 'warning', 'urgent', true, true)`,
    params: [TENANT_FK_B, B.endp, A.rep1],
  },
  config_change_changed_by_fkey: {
    what: "a configuration change attributed to another tenant's rep",
    // Inserted DIRECTLY, which no production path does — 0061's log is written by an AFTER
    // trigger on the table that changed, and the trigger reads the author from a setting
    // rather than from a caller. That is exactly why the key has to be composite anyway: the
    // referential check runs with row-level security off, so without the tenant column a row
    // in tenant B could name an author in tenant A and the constraint would be satisfied.
    sql: `INSERT INTO crm.config_change
            (tenant_id, table_name, row_key, action, changed_by, reason, changed_columns, after)
          VALUES ($1, 'notification_policy', '{"tenant_id": "x"}'::jsonb, 'created', $2,
                  'probing the composite key', ARRAY['retain_read_days'], '{}'::jsonb)`,
    params: [TENANT_FK_B, A.rep1],
  },
  config_proposal_proposed_by_fkey: {
    what: "a proposal asked for by another tenant's rep",
    sql: `INSERT INTO crm.config_proposal
            (tenant_id, table_name, row_key, changes, four_eyes_columns, role,
             proposed_by, proposed_reason)
          VALUES ($1, 'disposal_policy', jsonb_build_object('tenant_id', $1::uuid),
                  '{"auto_writeoff_promo": true}'::jsonb, ARRAY['auto_writeoff_promo'],
                  'compliance', $2, 'probing the composite key')`,
    params: [TENANT_FK_B, A.rep1],
  },
  config_proposal_decided_by_fkey: {
    what: "a proposal approved by another tenant's rep",
    // Every decision column supplied, because `config_proposal_decision_paired` wants all
    // four together — and the proposer is this tenant's rep so the four-eyes CHECK is
    // satisfied and the foreign key is what answers.
    sql: `INSERT INTO crm.config_proposal
            (tenant_id, table_name, row_key, changes, four_eyes_columns, role,
             proposed_by, proposed_reason, decision, decided_by, decided_at, decided_reason)
          VALUES ($1, 'disposal_policy', jsonb_build_object('tenant_id', $1::uuid),
                  '{"auto_writeoff_promo": true}'::jsonb, ARRAY['auto_writeoff_promo'],
                  'compliance', $2, 'probing the composite key',
                  'approved', $3, now(), 'probing the composite key')`,
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  config_change_proposal_fkey: {
    what: "a configuration change resting on another tenant's proposal",
    sql: `INSERT INTO crm.config_change
            (tenant_id, table_name, row_key, action, changed_by, reason, changed_columns,
             after, proposal_id)
          VALUES ($1, 'expense_account_map', '{"tenant_id": "x"}'::jsonb, 'created', $2,
                  'probing the composite key', ARRAY['erp_ledger_account_code'],
                  '{}'::jsonb, $3)`,
    params: [TENANT_FK_B, B.rep1, A.prop],
  },
  disposal_policy_change_proposal_fkey: {
    what: "a policy change resting on another tenant's proposal",
    // Every from/to column supplied, for 0059's reason restated in this file already: the
    // probe runs with the table's user triggers off, so the trigger that fills them does not
    // run and the NOT NULLs would answer before the foreign key could.
    sql: `INSERT INTO crm.disposal_policy_change
            (tenant_id, changed_by, reason, grace_days_from, grace_days_to,
             auto_writeoff_promo_from, auto_writeoff_promo_to, proposal_id)
          VALUES ($1, $2, 'probing the composite key', 30, 30, false, true, $3)`,
    params: [TENANT_FK_B, B.rep1, A.prop],
  },
  notification_endpoint_created_by_fkey: {
    what: "an endpoint opened by another tenant's rep",
    sql: `INSERT INTO crm.notification_endpoint
            (tenant_id, channel, url, secret_env, created_by, created_reason)
          VALUES ($1, 'webhook', 'https://fk-probe.example/hook', 'CRM_FK_PROBE', $2,
                  'probing the composite key')`,
    params: [TENANT_FK_B, A.rep1],
  },
  notification_endpoint_probe_requested_by_fkey: {
    what: "a probe requested by another tenant's rep",
    // THE DESTINATION IS SUPPLIED HERE SINCE 0070, because the guard that copies it off the
    // endpoint is the guard this probe stands down — and the columns are NOT NULL, so without
    // them the INSERT fails 23502 and the test reports a missing column as a missing key.
    sql: `INSERT INTO crm.notification_endpoint_probe
            (tenant_id, endpoint_id, requested_by, endpoint_channel, endpoint_url)
          VALUES ($1, $2, $3, 'webhook', 'https://fk-probe.example/hook')`,
    params: [TENANT_FK_B, B.endp, A.rep1],
  },
  rep_login_rep_profile_id_fkey: {
    what: "a sign-in email for another tenant's rep",
    sql: `INSERT INTO crm.rep_login (tenant_id, rep_profile_id, email) VALUES ($1, $2, 'fk.probe@example.com')`,
    params: [TENANT_FK_B, A.rep1],
  },
  rep_session_rep_profile_id_fkey: {
    what: "a session for another tenant's rep",
    sql: `INSERT INTO crm.rep_session (tenant_id, rep_profile_id, method, idle_expires_at, expires_at)
          VALUES ($1, $2, 'password', now() + interval '1 day', now() + interval '1 day')`,
    params: [TENANT_FK_B, A.rep1],
  },
  rep_refresh_token_session_id_fkey: {
    what: "a refresh token on a session that is not this tenant's",
    sql: `INSERT INTO crm.rep_refresh_token (tenant_id, session_id, token_hash)
          VALUES ($1, $2, decode(repeat('ab', 32), 'hex'))`,
    params: [TENANT_FK_B, A.rep1],
  },
  sign_in_ticket_rep_profile_id_fkey: {
    what: "a sign-in ticket for another tenant's rep",
    sql: `INSERT INTO crm.sign_in_ticket (tenant_id, purpose, secret_hash, rep_profile_id, expires_at)
          VALUES ($1, 'password_setup', decode(repeat('cd', 32), 'hex'), $2, now() + interval '1 hour')`,
    params: [TENANT_FK_B, A.rep1],
  },
  sign_in_event_rep_profile_id_fkey: {
    what: "a sign-in event about another tenant's rep",
    sql: `INSERT INTO crm.sign_in_event (tenant_id, rep_profile_id, method, outcome) VALUES ($1, $2, 'password', 'failed')`,
    params: [TENANT_FK_B, A.rep1],
  },
  sign_in_event_actor_rep_profile_id_fkey: {
    what: "a sign-in event acted by another tenant's rep",
    sql: `INSERT INTO crm.sign_in_event (tenant_id, rep_profile_id, method, outcome, actor_rep_profile_id)
          VALUES ($1, $2, 'admin', 'password_issued', $3)`,
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  rep_passkey_rep_profile_id_fkey: {
    what: "a passkey for another tenant's rep",
    sql: `INSERT INTO crm.rep_passkey (tenant_id, rep_profile_id, credential_id, public_key_spki, algorithm, label)
          VALUES ($1, $2, 'AAAAAAAAAAAAAAAAAAAAAA', decode(repeat('00', 44), 'hex'), -7, 'probe')`,
    params: [TENANT_FK_B, A.rep1],
  },
  rep_sso_identity_rep_profile_id_fkey: {
    what: "a company-account link to another tenant's rep",
    sql: `INSERT INTO crm.rep_sso_identity (tenant_id, issuer, subject, rep_profile_id, linked_by)
          VALUES ($1, 'https://idp.example.com', 'probe-subject', $2, 'administrator')`,
    params: [TENANT_FK_B, A.rep1],
  },
  rep_notify_address_rep_fkey: {
    what: "a notification address for another tenant's rep",
    // `DISABLE TRIGGER USER` is what makes this reach the constraint: 0065 puts this table
    // under `crm.require_config_attribution`, so with triggers live the INSERT would be
    // refused first for naming no author — a true refusal, and not the one under test.
    sql: `INSERT INTO crm.rep_notify_address (tenant_id, rep_profile_id, address)
          VALUES ($1, $2, 'fk.probe@example.com')`,
    params: [TENANT_FK_B, A.rep1],
  },
  push_device_rep_profile_id_fkey: {
    what: "a phone registered to another tenant's rep",
    sql: `INSERT INTO crm.push_device (tenant_id, rep_profile_id, installation_id, platform, token)
          VALUES ($1, $2, 'fk-probe-install', 'ios', 'fk-probe-token-0123456789')`,
    params: [TENANT_FK_B, A.rep1],
  },
  rep_language_rep_profile_id_fkey: {
    what: "a language choice recorded against another tenant's rep",
    sql: `INSERT INTO crm.rep_language (tenant_id, rep_profile_id, locale) VALUES ($1, $2, 'ar')`,
    params: [TENANT_FK_B, A.rep1],
  },
  push_delivery_device_id_fkey: {
    what: "a push addressed to another tenant's phone",
    sql: `INSERT INTO crm.push_delivery (tenant_id, notification_id, device_id, kind)
          VALUES ($1, $2, $3, 'erp_write_failed')`,
    params: [TENANT_FK_B, B.ntf, A.dev],
  },
  // 0094. User triggers are off in a probe, so the attribution rule (0061) and the
  // retired-parent rule do not answer first; the composite key is what refuses.
  therapeutic_class_area_id_fkey: {
    what: "a therapeutic class filed under another tenant's area",
    sql: `INSERT INTO crm.therapeutic_class (tenant_id, area_id, code, name_en, name_ar)
          VALUES ($1, $2, 'FK-PROBE', 'Probe', 'اختبار')`,
    params: [TENANT_FK_B, A.area],
  },
  // 0131/0132. User triggers are off in a probe, so the move's own validation (which stamps
  // `from_parent_id`) does not answer first; the composite keys are what refuse.
  territory_move_territory_fkey: {
    what: "a move recorded for another tenant's territory",
    sql: `INSERT INTO crm.territory_move (tenant_id, territory_id, to_parent_id, effective_from)
          VALUES ($1, $2, NULL, DATE '2026-05-01')`,
    params: [TENANT_FK_B, A.terr2],
  },
  territory_move_from_parent_fkey: {
    what: "a move recorded as leaving another tenant's territory",
    sql: `INSERT INTO crm.territory_move (tenant_id, territory_id, from_parent_id, to_parent_id, effective_from)
          VALUES ($1, $2, $3, NULL, DATE '2026-05-01')`,
    params: [TENANT_FK_B, B.terr2, A.terr1],
  },
  territory_move_to_parent_fkey: {
    what: "a territory moved under another tenant's territory",
    sql: `INSERT INTO crm.territory_move (tenant_id, territory_id, to_parent_id, effective_from)
          VALUES ($1, $2, $3, DATE '2026-05-01')`,
    params: [TENANT_FK_B, B.terr2, A.terr1],
  },
  territory_sales_line_fkey: {
    what: "a territory put in another tenant's sales line",
    sql: `INSERT INTO crm.territory (tenant_id, code, name, sales_line_id) VALUES ($1, 'FK-LINE-T', 'Probe', $2)`,
    params: [TENANT_FK_B, A.line],
  },
  sales_line_product_line_fkey: {
    what: "a product listed in another tenant's sales line",
    sql: `INSERT INTO crm.sales_line_product (tenant_id, sales_line_id, erp_item_id, valid_from)
          VALUES ($1, $2, 'item-fk-probe', DATE '2026-01-01')`,
    params: [TENANT_FK_B, A.line],
  },
  product_classification_class_id_fkey: {
    what: "a product classified under another tenant's class",
    sql: `INSERT INTO crm.product_classification (tenant_id, erp_item_id, class_id)
          VALUES ($1, 'item-fk-probe', $2)`,
    params: [TENANT_FK_B, A.klass],
  },
  // 0135-0137 (docs/ADR-0013). User triggers are off in a probe, so the four-eyes, territory and
  // pending-change guards do not answer first; the composite key is what refuses.
  pharmacy_created_by_fkey: {
    what: "a pharmacy added by another tenant's rep",
    sql: `INSERT INTO crm.pharmacy (id, tenant_id, name, status, source, created_by)
          VALUES (gen_random_uuid(), $1, 'FK probe pharmacy', 'active', 'admin', $2)`,
    params: [TENANT_FK_B, A.rep1],
  },
  pharmacy_decided_by_fkey: {
    what: "a pharmacy decided by another tenant's rep",
    sql: `INSERT INTO crm.pharmacy (id, tenant_id, name, status, source, created_by, decided_by, decided_at)
          VALUES (gen_random_uuid(), $1, 'FK probe pharmacy', 'active', 'admin', $2, $3, now())`,
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  pharmacy_assignment_pharmacy_id_fkey: {
    what: "another tenant's pharmacy assigned to a territory",
    sql: `INSERT INTO crm.pharmacy_assignment (tenant_id, pharmacy_id, territory_id, valid_from)
          VALUES ($1, $2, $3, DATE '2026-01-01')`,
    params: [TENANT_FK_B, A.pharm, B.terr1],
  },
  pharmacy_assignment_territory_id_fkey: {
    what: "a pharmacy assigned to another tenant's territory",
    sql: `INSERT INTO crm.pharmacy_assignment (tenant_id, pharmacy_id, territory_id, valid_from)
          VALUES ($1, $2, $3, DATE '2026-01-01')`,
    params: [TENANT_FK_B, B.pharm, A.terr1],
  },
  place_location_pharmacy_id_fkey: {
    what: "a pin for another tenant's pharmacy",
    sql: `INSERT INTO crm.place_location (tenant_id, place_kind, pharmacy_id, latitude, longitude, source, captured_by, import_reason)
          VALUES ($1, 'pharmacy', $2, 30.0, 31.0, 'import', $3, 'the fixture register import, by hand')`,
    params: [TENANT_FK_B, A.pharm, B.rep1],
  },
  place_location_captured_by_fkey: {
    what: "a pin captured by another tenant's rep",
    sql: `INSERT INTO crm.place_location (tenant_id, place_kind, erp_account_id, latitude, longitude, source, captured_by, import_reason)
          VALUES ($1, 'account', 'acct-fk-probe', 30.0, 31.0, 'import', $2, 'the fixture register import, by hand')`,
    params: [TENANT_FK_B, A.rep1],
  },
  place_location_change_place_location_id_fkey: {
    what: "a proposal to move another tenant's pin",
    sql: `INSERT INTO crm.place_location_change (tenant_id, place_location_id, latitude, longitude, distance_moved_m, reason, proposed_by)
          VALUES ($1, $2, 30.0, 31.0, 0, 'a cross-tenant probe of the key', $3)`,
    params: [TENANT_FK_B, A.place, B.rep1],
  },
  place_location_change_proposed_by_fkey: {
    what: "a proposal made by another tenant's rep",
    sql: `INSERT INTO crm.place_location_change (tenant_id, place_location_id, latitude, longitude, distance_moved_m, reason, proposed_by)
          VALUES ($1, $2, 30.0, 31.0, 0, 'a cross-tenant probe of the key', $3)`,
    params: [TENANT_FK_B, B.place, A.rep1],
  },
  place_location_change_decided_by_fkey: {
    what: "a proposal decided by another tenant's rep",
    sql: `INSERT INTO crm.place_location_change (tenant_id, place_location_id, latitude, longitude, distance_moved_m, reason,
                                                 proposed_by, status, decided_by, decided_at)
          VALUES ($1, $2, 30.0, 31.0, 0, 'a cross-tenant probe of the key', $3, 'approved', $4, now())`,
    params: [TENANT_FK_B, B.place, B.rep1, A.rep1],
  },
  visit_place_check_visit_id_fkey: {
    what: "a check-in verdict on another tenant's visit",
    sql: `INSERT INTO crm.visit_place_check (tenant_id, visit_id, rep_profile_id, far_threshold_m, max_accuracy_m, verdict)
          VALUES ($1, $2, $3, 300, 150, 'no_checkin')`,
    params: [TENANT_FK_B, A.vis, B.rep1],
  },
  visit_place_check_rep_profile_id_fkey: {
    what: "a check-in verdict naming another tenant's rep",
    sql: `INSERT INTO crm.visit_place_check (tenant_id, visit_id, rep_profile_id, far_threshold_m, max_accuracy_m, verdict)
          VALUES ($1, $2, $3, 300, 150, 'no_checkin')`,
    params: [TENANT_FK_B, B.vis, A.rep1],
  },
  visit_place_check_place_location_id_fkey: {
    what: "a check-in measured against another tenant's pin",
    sql: `INSERT INTO crm.visit_place_check (tenant_id, visit_id, rep_profile_id, place_location_id, distance_m,
                                             far_threshold_m, max_accuracy_m, verdict)
          VALUES ($1, $2, $3, $4, 10, 300, 150, 'near')`,
    params: [TENANT_FK_B, B.vis, B.rep1, A.place],
  },
  prescriber_pharmacy_link_pharmacy_id_fkey: {
    what: "a doctor linked to another tenant's pharmacy",
    sql: `INSERT INTO crm.prescriber_pharmacy_link (id, tenant_id, erp_account_id, pharmacy_id, valid_from, created_by)
          VALUES (gen_random_uuid(), $1, 'acct-fk', $2, DATE '2026-01-01', $3)`,
    params: [TENANT_FK_B, A.pharm, B.rep1],
  },
  prescriber_pharmacy_link_created_by_fkey: {
    what: "a pharmacy link recorded by another tenant's rep",
    sql: `INSERT INTO crm.prescriber_pharmacy_link (id, tenant_id, erp_account_id, pharmacy_id, valid_from, created_by)
          VALUES (gen_random_uuid(), $1, 'acct-fk', $2, DATE '2026-01-01', $3)`,
    params: [TENANT_FK_B, B.pharm, A.rep1],
  },
  prescriber_pharmacy_link_ended_by_fkey: {
    what: "a pharmacy link ended by another tenant's rep",
    sql: `INSERT INTO crm.prescriber_pharmacy_link (id, tenant_id, erp_account_id, pharmacy_id, valid_from, valid_to, created_by, ended_by)
          VALUES (gen_random_uuid(), $1, 'acct-fk', $2, DATE '2026-01-01', DATE '2026-02-01', $3, $4)`,
    params: [TENANT_FK_B, B.pharm, B.rep1, A.rep1],
  },
  // 0140-0142 (docs/ADR-0014). Version probes name B's SECOND item, which has no version, so the
  // one-open-version index cannot answer before the key does.
  content_item_created_by_fkey: {
    what: "a content item authored by another tenant's rep",
    sql: `INSERT INTO crm.content_item (tenant_id, code, kind, language, created_by) VALUES ($1, 'FK-PROBE', 'pdf', 'en', $2)`,
    params: [TENANT_FK_B, A.rep1],
  },
  content_version_item_id_fkey: {
    what: "a version of another tenant's content item",
    sql: `INSERT INTO crm.content_version (tenant_id, item_id, version_no, title, valid_from, valid_until, created_by)
          VALUES ($1, $2, 9, 'probe', DATE '2026-01-01', DATE '2026-12-31', $3)`,
    params: [TENANT_FK_B, A.citem, B.rep1],
  },
  content_version_created_by_fkey: {
    what: "a version written by another tenant's rep",
    sql: `INSERT INTO crm.content_version (tenant_id, item_id, version_no, title, valid_from, valid_until, created_by)
          VALUES ($1, $2, 9, 'probe', DATE '2026-01-01', DATE '2026-12-31', $3)`,
    params: [TENANT_FK_B, B.citem2, A.rep1],
  },
  content_version_submitted_by_fkey: {
    what: "a version submitted by another tenant's rep",
    sql: `INSERT INTO crm.content_version (tenant_id, item_id, version_no, title, valid_from, valid_until, created_by, submitted_by, submitted_at)
          VALUES ($1, $2, 9, 'probe', DATE '2026-01-01', DATE '2026-12-31', $3, $4, now())`,
    params: [TENANT_FK_B, B.citem2, B.rep1, A.rep1],
  },
  content_version_decided_by_fkey: {
    what: "a version reviewed by another tenant's rep",
    sql: `INSERT INTO crm.content_version (tenant_id, item_id, version_no, title, valid_from, valid_until, created_by, decided_by, decided_at)
          VALUES ($1, $2, 9, 'probe', DATE '2026-01-01', DATE '2026-12-31', $3, $4, now())`,
    params: [TENANT_FK_B, B.citem2, B.rep1, A.rep1],
  },
  content_version_withdrawn_by_fkey: {
    what: "a version withdrawn by another tenant's rep",
    sql: `INSERT INTO crm.content_version (tenant_id, item_id, version_no, title, valid_from, valid_until, created_by,
                                           status, submitted_by, submitted_at, decided_by, decided_at, approved_at,
                                           withdrawn_by, withdrawn_at, withdrawn_reason)
          VALUES ($1, $2, 9, 'probe', DATE '2026-01-01', DATE '2026-12-31', $3,
                  'withdrawn', $3, now(), $4, now(), now(), $5, now(), 'the composite-key probe')`,
    params: [TENANT_FK_B, B.citem2, B.rep1, B.rep2, A.rep1],
  },
  content_version_product_version_id_fkey: {
    what: "a product filed under another tenant's version",
    sql: `INSERT INTO crm.content_version_product (tenant_id, version_id, erp_item_id) VALUES ($1, $2, 'item-fk')`,
    params: [TENANT_FK_B, A.cver],
  },
  content_version_area_version_id_fkey: {
    what: "an area filed under another tenant's version",
    sql: `INSERT INTO crm.content_version_area (tenant_id, version_id, area_id) VALUES ($1, $2, $3)`,
    params: [TENANT_FK_B, A.cver, B.area],
  },
  content_version_area_area_id_fkey: {
    what: "a version filed under another tenant's therapeutic area",
    sql: `INSERT INTO crm.content_version_area (tenant_id, version_id, area_id) VALUES ($1, $2, $3)`,
    params: [TENANT_FK_B, B.cver, A.area],
  },
  content_review_event_version_id_fkey: {
    what: "a review event on another tenant's version",
    sql: `INSERT INTO crm.content_review_event (tenant_id, version_id, event) VALUES ($1, $2, 'submitted')`,
    params: [TENANT_FK_B, A.cver],
  },
  content_review_event_actor_fkey: {
    what: "a review event by another tenant's rep",
    sql: `INSERT INTO crm.content_review_event (tenant_id, version_id, event, actor) VALUES ($1, $2, 'submitted', $3)`,
    params: [TENANT_FK_B, B.cver, A.rep1],
  },
  content_file_version_id_fkey: {
    what: "a file of another tenant's version",
    sql: `INSERT INTO crm.content_file (tenant_id, version_id, role, content_type, byte_size, sha256)
          VALUES ($1, $2, 'page', 'image/png', 10, $3)`,
    params: [TENANT_FK_B, A.cver, SIG],
  },
  content_chunk_file_id_fkey: {
    what: "a chunk of another tenant's file",
    sql: `INSERT INTO crm.content_chunk (tenant_id, file_id, n, bytes) VALUES ($1, $2, 0, '\\x00'::bytea)`,
    params: [TENANT_FK_B, A.cfile],
  },
  content_presentation_rep_profile_id_fkey: {
    what: "a presentation by another tenant's rep",
    sql: `INSERT INTO crm.content_presentation (id, tenant_id, rep_profile_id, visit_id, started_at, ended_at, body_sha256)
          VALUES (gen_random_uuid(), $1, $2, $3, now(), now(), $4)`,
    params: [TENANT_FK_B, A.rep1, B.vis, SIG],
  },
  content_presentation_visit_id_fkey: {
    what: "a presentation at another tenant's visit",
    sql: `INSERT INTO crm.content_presentation (id, tenant_id, rep_profile_id, visit_id, started_at, ended_at, body_sha256)
          VALUES (gen_random_uuid(), $1, $2, $3, now(), now(), $4)`,
    params: [TENANT_FK_B, B.rep1, A.vis, SIG],
  },
  content_presentation_slide_presentation_id_fkey: {
    what: "a slide of another tenant's presentation",
    sql: `INSERT INTO crm.content_presentation_slide (tenant_id, presentation_id, position, version_id, shown_ms, standing)
          VALUES ($1, $2, 1, $3, 0, 'approved')`,
    params: [TENANT_FK_B, A.cpres, B.cver],
  },
  content_presentation_slide_version_id_fkey: {
    what: "a slide showing another tenant's version",
    sql: `INSERT INTO crm.content_presentation_slide (tenant_id, presentation_id, position, version_id, shown_ms, standing)
          VALUES ($1, $2, 1, $3, 0, 'approved')`,
    params: [TENANT_FK_B, B.cpres, A.cver],
  },
  // 0145–0147 (docs/ADR-0015). Triggers are off for the probe, so each row is written whole.
  marketing_approver_rep_profile_id_fkey: {
    what: "another tenant's rep made a marketing approver",
    sql: `INSERT INTO crm.marketing_approver (tenant_id, rep_profile_id, active) VALUES ($1, $2, true)`,
    params: [TENANT_FK_B, A.rep1],
  },
  marketing_budget_territory_id_fkey: {
    what: "a marketing budget for another tenant's territory",
    sql: `INSERT INTO crm.marketing_budget (tenant_id, erp_item_id, territory_id, period_start, period_end, amount, currency)
          VALUES ($1, 'item-fk', $2, DATE '2026-01-01', DATE '2026-12-31', 100.00, 'USD')`,
    params: [TENANT_FK_B, A.terr1],
  },
  marketing_request_rep_profile_id_fkey: {
    what: "a marketing request filed by another tenant's rep",
    sql: `${MR_INSERT} ('{manager}', 'submitted', $2, NULL, NULL, NULL, NULL, NULL)${MR_TAIL}`,
    params: [TENANT_FK_B, A.rep1],
  },
  marketing_request_territory_id_fkey: {
    what: "a marketing request stamped with another tenant's territory",
    sql: `${MR_INSERT} ('{manager}', 'submitted', $2, $3, NULL, NULL, NULL, NULL)${MR_TAIL}`,
    params: [TENANT_FK_B, B.rep1, A.terr1],
  },
  marketing_request_visit_id_fkey: {
    what: "a marketing request raised from another tenant's visit",
    sql: `${MR_INSERT} ('{manager}', 'submitted', $2, NULL, $3, NULL, NULL, NULL)${MR_TAIL}`,
    params: [TENANT_FK_B, B.rep1, A.vis],
  },
  marketing_request_manager_decided_by_fkey: {
    what: "a marketing request approved by another tenant's manager",
    sql: `${MR_INSERT} ('{manager}', 'approved', $2, NULL, NULL, $3, NULL, NULL)${MR_TAIL}`,
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  marketing_request_marketing_decided_by_fkey: {
    what: "a marketing request approved by another tenant's marketing approver",
    sql: `${MR_INSERT} ('{marketing}', 'approved', $2, NULL, NULL, NULL, $3, NULL)${MR_TAIL}`,
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  marketing_request_refused_by_fkey: {
    what: "a marketing request refused by another tenant's rep",
    sql: MR_INSERT_REFUSED,
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  marketing_request_actual_recorded_by_fkey: {
    what: "a marketing request's actual cost recorded by another tenant's rep",
    sql: MR_INSERT_COMPLETED,
    params: [TENANT_FK_B, B.rep1, B.rep2, A.rep1, B.claim],
  },
  marketing_request_expense_claim_id_fkey: {
    what: "a marketing request evidenced by another tenant's expense claim",
    sql: MR_INSERT_COMPLETED,
    params: [TENANT_FK_B, B.rep1, B.rep2, B.rep1, A.claim],
  },
  // 0180–0181 (docs/ADR-0018). Triggers are off for the probe, so each row is written whole.
  sample_count_adjustment_count_id_fkey: {
    what: "an approval request for another tenant's count",
    sql: sca("$2", "$3", "$3"),
    params: [TENANT_FK_B, A.cnt, B.rep1],
  },
  sample_count_adjustment_rep_profile_id_fkey: {
    what: "an approval request about another tenant's rep",
    sql: sca("$2", "$3", "$4"),
    params: [TENANT_FK_B, B.cnt, A.rep1, B.rep1],
  },
  sample_count_adjustment_requested_by_fkey: {
    what: "an approval request filed by another tenant's rep",
    sql: sca("$2", "$3", "$4"),
    params: [TENANT_FK_B, B.cnt, B.rep1, A.rep1],
  },
  sample_count_adjustment_decided_by_fkey: {
    what: "an approval request decided by another tenant's manager",
    sql: `INSERT INTO crm.sample_count_adjustment
            (tenant_id, count_id, rep_profile_id, requested_by, reasons, lines, auto_approve_units, escalate_after_hours,
             status, decided_by, decided_at, decided_as, rejection_reason)
          VALUES ($1, $2, $3, $3, '{over_threshold}', '[]'::jsonb, 0, 48, 'rejected', $4, now(), 'supervisor',
                  'fk probe rejection reason')`,
    params: [TENANT_FK_B, B.cnt, B.rep1, A.rep1],
  },
  hcp_licence_import_imported_by_fkey: {
    what: "a licence import by another tenant's rep",
    sql: `INSERT INTO crm.hcp_licence_import (tenant_id, imported_by, reason, sha256, row_count, created, updated, unchanged)
          VALUES ($1, $2, 'fk probe import reason', repeat('a', 64), 0, 0, 0, 0)`,
    params: [TENANT_FK_B, A.rep1],
  },
  hcp_licence_import_id_fkey: {
    what: "a licence from another tenant's import",
    sql: lic("import", "$2", "$3"),
    params: [TENANT_FK_B, A.limp, B.rep1],
  },
  hcp_licence_recorded_by_fkey: {
    what: "a licence recorded by another tenant's rep",
    sql: lic("manual", "NULL", "$2"),
    params: [TENANT_FK_B, A.rep1],
  },
  hcp_licence_revoked_by_fkey: {
    what: "a licence revoked by another tenant's rep",
    sql: `INSERT INTO crm.hcp_licence (tenant_id, erp_contact_id, hcp_name, licence_number, issuing_authority, country,
                                       valid_from, source, recorded_by, revoked_by, revoked_at, revocation_reason)
          VALUES ($1, 'contact-fk-2', 'Dr FK', 'FK-LIC-R', 'FK Authority', 'AE', DATE '2026-01-01', 'manual', $2, $3, now(),
                  'fk probe revocation reason')`,
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  hcp_licence_event_licence_id_fkey: {
    what: "a licence history entry for another tenant's licence",
    sql: `INSERT INTO crm.hcp_licence_event (tenant_id, licence_id, kind, actor, reason, after)
          VALUES ($1, $2, 'recorded', $3, 'fk probe event reason', '{}'::jsonb)`,
    params: [TENANT_FK_B, A.lic, B.rep1],
  },
  hcp_licence_event_actor_fkey: {
    what: "a licence history entry by another tenant's rep",
    sql: `INSERT INTO crm.hcp_licence_event (tenant_id, licence_id, kind, actor, reason, after)
          VALUES ($1, $2, 'recorded', $3, 'fk probe event reason', '{}'::jsonb)`,
    params: [TENANT_FK_B, B.lic, A.rep1],
  },
  hcp_licence_event_import_id_fkey: {
    what: "a licence history entry citing another tenant's import",
    sql: `INSERT INTO crm.hcp_licence_event (tenant_id, licence_id, kind, actor, reason, import_id, after)
          VALUES ($1, $2, 'recorded', $3, 'fk probe event reason', $4, '{}'::jsonb)`,
    params: [TENANT_FK_B, B.lic, B.rep1, A.limp],
  },
  hcp_adoption_event_set_by_fkey: {
    what: "an adoption stage set by another tenant's rep",
    sql: `INSERT INTO crm.hcp_adoption_event (tenant_id, erp_account_id, erp_contact_id, hcp_name, erp_item_id,
                                              stage_code, effective_on, reason, set_by)
          VALUES ($1, 'acct-fk', 'contact-fk', 'Dr FK', 'item-fk', 'aware', DATE '2026-01-10', 'fk probe', $2)`,
    params: [TENANT_FK_B, A.rep1],
  },
  tov_consent_recorded_by_fkey: {
    what: "a disclosure consent recorded by another tenant's rep",
    sql: `INSERT INTO crm.tov_consent (tenant_id, erp_contact_id, hcp_name, reporting_year, decision, reason, recorded_by)
          VALUES ($1, 'contact-fk', 'Dr FK', 2026, 'refused', 'fk probe consent reason', $2)`,
    params: [TENANT_FK_B, A.rep1],
  },
  tov_disclosure_prepared_by_fkey: {
    what: "a disclosure prepared by another tenant's rep",
    sql: tovd("NULL", "NULL", "NULL"),
    params: [TENANT_FK_B, A.rep1],
  },
  tov_disclosure_approved_by_fkey: {
    what: "a disclosure approved by another tenant's rep",
    sql: tovd("$3", "NULL", "NULL").replace("2026, 'AE'", "2027, 'AE'"),
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  tov_disclosure_discarded_by_fkey: {
    what: "a disclosure discarded by another tenant's rep",
    sql: tovd("NULL", "$3", "NULL"),
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  tov_disclosure_supersedes_id_fkey: {
    what: "a disclosure superseding another tenant's export",
    sql: tovd("NULL", "NULL", "$3"),
    params: [TENANT_FK_B, B.rep1, A.tovd],
  },
  tov_disclosure_event_disclosure_id_fkey: {
    what: "a disclosure history entry for another tenant's export",
    sql: `INSERT INTO crm.tov_disclosure_event (tenant_id, disclosure_id, kind, actor, content_sha256)
          VALUES ($1, $2, 'prepared', $3, repeat('c', 64))`,
    params: [TENANT_FK_B, A.tovd, B.rep1],
  },
  tov_disclosure_event_actor_fkey: {
    what: "a disclosure history entry by another tenant's rep",
    sql: `INSERT INTO crm.tov_disclosure_event (tenant_id, disclosure_id, kind, actor, content_sha256)
          VALUES ($1, $2, 'prepared', $3, repeat('c', 64))`,
    params: [TENANT_FK_B, B.tovd, A.rep1],
  },
  // 0230 (docs/ADR-0023). Triggers are off for the probe, so each row is written whole.
  rep_absence_rep_profile_id_fkey: {
    what: "an absence of another tenant's rep",
    sql: ABS("$2", "NULL", "$3"),
    params: [TENANT_FK_B, A.rep1, B.rep1],
  },
  rep_absence_delegate_rep_profile_id_fkey: {
    what: "an absence handing approvals to another tenant's rep",
    sql: ABS("$2", "$3", "$2"),
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  rep_absence_recorded_by_fkey: {
    what: "an absence recorded by another tenant's rep",
    sql: ABS("$2", "NULL", "$3"),
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  rep_absence_cancelled_by_fkey: {
    what: "an absence cancelled by another tenant's rep",
    sql: `INSERT INTO crm.rep_absence (tenant_id, rep_profile_id, starts_on, ends_on, starts_at, ends_at, reason, recorded_by,
                                       cancelled_by, cancelled_at, cancel_reason)
          VALUES ($1, $2, DATE '2026-03-01', DATE '2026-03-02', TIMESTAMPTZ '2026-03-01 00:00Z', TIMESTAMPTZ '2026-03-03 00:00Z',
                  'fk probe absence', $2, $3, now(), 'fk probe cancel')`,
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  // 0250 (docs/ADR-0025). Triggers are off for the probe, so each row is written whole.
  rep_absence_delegate_stock_count_rep_profile_id_fkey: {
    what: "an absence handing stock-count approvals to another tenant's rep",
    sql: ABS("$2", "$3", "$2", "delegate_stock_count_rep_profile_id"),
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  rep_absence_delegate_marketing_rep_profile_id_fkey: {
    what: "an absence handing marketing approvals to another tenant's rep",
    sql: ABS("$2", "$3", "$2", "delegate_marketing_rep_profile_id"),
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  rep_absence_delegate_four_eyes_rep_profile_id_fkey: {
    what: "an absence handing four-eyes approvals to another tenant's rep",
    sql: ABS("$2", "$3", "$2", "delegate_four_eyes_rep_profile_id"),
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  marketing_request_manager_decided_for_fkey: {
    what: "a marketing request's manager step signed on behalf of another tenant's rep",
    sql: `INSERT INTO crm.marketing_request
            (tenant_id, rep_profile_id, erp_account_id, erp_contact_id, hcp_name, erp_item_id, request_type, planned_on,
             estimated_cost, currency, justification, tov_category, required_steps, state,
             manager_decided_by, manager_decided_at, manager_decided_for)
          VALUES ($1, $2, 'acct-fk', 'contact-fk', 'Dr FK', 'item-fk', 'other', DATE '2026-03-01', 50.00, 'USD',
                  'the composite-key probe needs a request', 'other', '{manager}', 'approved', $3, now(), $4)`,
    params: [TENANT_FK_B, B.rep1, B.rep2, A.rep1],
  },
  marketing_request_marketing_decided_for_fkey: {
    what: "a marketing request's marketing step signed on behalf of another tenant's rep",
    sql: `INSERT INTO crm.marketing_request
            (tenant_id, rep_profile_id, erp_account_id, erp_contact_id, hcp_name, erp_item_id, request_type, planned_on,
             estimated_cost, currency, justification, tov_category, required_steps, state,
             marketing_decided_by, marketing_decided_at, marketing_decided_for)
          VALUES ($1, $2, 'acct-fk', 'contact-fk', 'Dr FK', 'item-fk', 'other', DATE '2026-03-01', 50.00, 'USD',
                  'the composite-key probe needs a request', 'other', '{marketing}', 'approved', $3, now(), $4)`,
    params: [TENANT_FK_B, B.rep1, B.rep2, A.rep1],
  },
  marketing_request_refused_for_fkey: {
    what: "a marketing request refused on behalf of another tenant's rep",
    sql: `INSERT INTO crm.marketing_request
            (tenant_id, rep_profile_id, erp_account_id, erp_contact_id, hcp_name, erp_item_id, request_type, planned_on,
             estimated_cost, currency, justification, tov_category, required_steps, state,
             refused_by, refused_at, refused_step, refusal_reason, refused_for)
          VALUES ($1, $2, 'acct-fk', 'contact-fk', 'Dr FK', 'item-fk', 'other', DATE '2026-03-01', 50.00, 'USD',
                  'the composite-key probe needs a request', 'other', '{manager}', 'refused',
                  $3, now(), 'manager', 'the composite-key probe refuses it', $4)`,
    params: [TENANT_FK_B, B.rep1, B.rep2, A.rep1],
  },  // 0280 (docs/ADR-0028). Triggers are off for the probe, so each row is written whole.
  rep_absence_delegate_expense_rep_profile_id_fkey: {
    what: "an absence handing expense-claim approvals to another tenant's rep",
    sql: ABS("$2", "$3", "$2", "delegate_expense_rep_profile_id"),
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  rep_calendar_rep_profile_id_fkey: {
    what: "a time zone kept for another tenant's rep",
    sql: `INSERT INTO crm.rep_calendar (tenant_id, rep_profile_id, time_zone, set_by) VALUES ($1, $2, 'Asia/Dubai', $3)`,
    params: [TENANT_FK_B, A.rep1, B.rep1],
  },
  rep_calendar_set_by_fkey: {
    what: "a time zone set by another tenant's rep",
    sql: `INSERT INTO crm.rep_calendar (tenant_id, rep_profile_id, time_zone, set_by) VALUES ($1, $2, 'Asia/Dubai', $3)`,
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  expense_claim_approved_for_fkey: {
    what: "an expense claim approved on behalf of another tenant's rep",
    sql: `INSERT INTO crm.expense_claim (tenant_id, rep_profile_id, crm_category, amount, currency, incurred_on,
                                         erp_ledger_account_code, state, approved_at, approved_by, approved_for)
          VALUES ($1, $2, 'travel', 10.00, 'USD', DATE '2026-01-10', '6000', 'approved', now(), $3, $4)`,
    params: [TENANT_FK_B, B.rep1, B.rep2, A.rep1],
  },
  expense_claim_rejected_for_fkey: {
    what: "an expense claim rejected on behalf of another tenant's rep",
    sql: `INSERT INTO crm.expense_claim (tenant_id, rep_profile_id, crm_category, amount, currency, incurred_on,
                                         erp_ledger_account_code, state, rejected_at, rejected_by, rejected_for)
          VALUES ($1, $2, 'travel', 10.00, 'USD', DATE '2026-01-10', '6000', 'rejected', now(), $3, $4)`,
    params: [TENANT_FK_B, B.rep1, B.rep2, A.rep1],
  },
  marketing_all_away_episode_marketing_request_id_fkey: {
    what: "an all-away episode for another tenant's marketing request",
    sql: `INSERT INTO crm.marketing_all_away_episode (tenant_id, marketing_request_id, step) VALUES ($1, $2, 'manager')`,
    params: [TENANT_FK_B, A.mreq],
  },
  // 0300 (docs/ADR-0030).
  rep_calendar_change_rep_profile_id_fkey: {
    what: "a time zone change recorded against another tenant's rep",
    sql: `INSERT INTO crm.rep_calendar_change (tenant_id, rep_profile_id, new_time_zone, changed_by) VALUES ($1, $2, 'Asia/Dubai', $3)`,
    params: [TENANT_FK_B, A.rep1, B.rep1],
  },
  rep_calendar_change_changed_by_fkey: {
    what: "a time zone change made by another tenant's rep",
    sql: `INSERT INTO crm.rep_calendar_change (tenant_id, rep_profile_id, new_time_zone, changed_by) VALUES ($1, $2, 'Asia/Dubai', $3)`,
    params: [TENANT_FK_B, B.rep1, A.rep1],
  },
  tov_late_told_rep_profile_id_fkey: {
    what: "another tenant's rep recorded as told a disclosure year is late",
    sql: `INSERT INTO crm.tov_late_told (tenant_id, reporting_year, rep_profile_id, countries) VALUES ($1, 2025, $2, '{AE}')`,
    params: [TENANT_FK_B, A.rep1],
  },
};

/** Thrown when a probe's row was NOT refused, to force the probe transaction to roll back. */
class Accepted extends Error {
  constructor(constraint: string) {
    super(`the database ACCEPTED a cross-tenant row that ${constraint} must refuse`);
    this.name = "Accepted";
  }
}

interface PgError {
  readonly code?: string;
  readonly constraint?: string;
  readonly message?: string;
}

describe("a cross-tenant reference is refused by the database", () => {
  let pool: Pool;
  let client: PoolClient;

  const seed = async (tenant: string, f: Fixture): Promise<void> => {
    await withTenantContext(client, tenant, async (tx) => {
      await tx.query(
        `INSERT INTO crm.rep_profile (id, tenant_id, subject, employee_number, display_name)
         VALUES ($1, $3, 'fk-rep1', 'FK-E1', 'FK Rep One'), ($2, $3, 'fk-rep2', 'FK-E2', 'FK Rep Two')`,
        [f.rep1, f.rep2, tenant],
      );
      await tx.query(
        `INSERT INTO crm.territory (id, tenant_id, code, name) VALUES ($1, $2, 'FK-T1', 'FK Terr One')`,
        [f.terr1, tenant],
      );
      await tx.query(
        `INSERT INTO crm.territory (id, tenant_id, code, name, parent_id)
         VALUES ($1, $2, 'FK-T2', 'FK Terr Two', $3)`,
        [f.terr2, tenant, f.terr1],
      );
      // 0132's sales line: a parent for the two references into it. Unattributed, like the
      // territories above, because a fixture tenant whose organisation was never changed from the
      // app is unmanaged (0133) and its provisioning writes are the pre-app world.
      await tx.query(
        `INSERT INTO crm.sales_line (id, tenant_id, code, name_en, name_ar) VALUES ($1, $2, 'FK-LINE', 'FK Line', 'خط اختبار')`,
        [f.line, tenant],
      );
      // The visit fixture needs the rep to actually cover the account, because
      // `visit_check_territory` asks — so the coverage graph is real rather than bypassed.
      await tx.query(
        `INSERT INTO crm.territory_assignment (tenant_id, territory_id, rep_profile_id, role, valid_from)
         VALUES ($1, $2, $3, 'primary', DATE '2020-01-01')`,
        [tenant, f.terr1, f.rep1],
      );
      await tx.query(
        `INSERT INTO crm.account_assignment (tenant_id, erp_account_id, territory_id, valid_from)
         VALUES ($1, 'acct-fk', $2, DATE '2020-01-01')`,
        [tenant, f.terr1],
      );
      await tx.query(
        `INSERT INTO crm.cycle (id, tenant_id, code, name, starts_on, ends_on)
         VALUES ($1, $2, 'FK-C1', 'FK Cycle', DATE '2026-01-01', DATE '2026-03-31')`,
        [f.cyc, tenant],
      );
      await tx.query(
        `INSERT INTO crm.call_plan (id, tenant_id, cycle_id, rep_profile_id) VALUES ($1, $2, $3, $4)`,
        [f.plan, tenant, f.cyc, f.rep1],
      );
      await tx.query(
        `INSERT INTO crm.visit (id, tenant_id, rep_profile_id, erp_account_id, planned_for)
         VALUES ($1, $2, $3, 'acct-fk', DATE '2026-02-02')`,
        [f.vis, tenant, f.rep1],
      );
      await tx.query(
        `INSERT INTO crm.sample_lot (id, tenant_id, erp_item_id, lot_number, material_kind)
         VALUES ($1, $2, 'item-fk', 'FK-LOT-1', 'promo_material')`,
        [f.lot, tenant],
      );
      // `adjustment_in` with a reason: the one kind the validate trigger admits without a
      // warehouse, an account or a counterparty. Its apply trigger seeds the balance row.
      await tx.query(
        `INSERT INTO crm.sample_transaction (id, tenant_id, lot_id, rep_profile_id, kind, quantity, reason, occurred_at)
         VALUES ($1, $2, $3, $4, 'adjustment_in', 10, 'fk fixture opening balance', now())`,
        [f.tx, tenant, f.lot, f.rep1],
      );
      await tx.query(
        `INSERT INTO crm.sample_count (id, tenant_id, rep_profile_id, counted_by, counted_at)
         VALUES ($1, $2, $3, $3, now())`,
        [f.cnt, tenant, f.rep1],
      );
      // 0181: an import and a licence from it, the parents the register's own references name.
      await tx.query(
        `INSERT INTO crm.hcp_licence_import (id, tenant_id, imported_by, reason, sha256, row_count, created, updated, unchanged)
         VALUES ($1, $2, $3, 'the composite-key fixture needs an import', repeat('b', 64), 1, 1, 0, 0)`,
        [f.limp, tenant, f.rep1],
      );
      await tx.query(
        `INSERT INTO crm.hcp_licence (id, tenant_id, erp_contact_id, hcp_name, licence_number, issuing_authority, country,
                                      valid_from, source, import_id, recorded_by)
         VALUES ($1, $2, 'contact-fk', 'Dr FK', 'FK-LIC-1', 'FK Authority', 'AE', DATE '2026-01-01', 'import', $3, $4)`,
        [f.lic, tenant, f.limp, f.rep1],
      );
      // 0210: a draft disclosure export, the parent its history and a correction name.
      await tx.query(
        `INSERT INTO crm.tov_disclosure (id, tenant_id, reporting_year, country, currency, prepared_by, content, csv,
                                         content_sha256, blocking_issues)
         VALUES ($1, $2, 2025, 'AE', 'AED', $3, '{}'::jsonb, 'x', repeat('d', 64), 0)`,
        [f.tovd, tenant, f.rep1],
      );
      // 0226: an entry of the specialty list. Attributed configuration, so the fixture names its
      // author for this one statement and then clears it again.
      await tx.query(
        "SELECT set_config('app.change_actor', $1, true), set_config('app.change_reason', 'the composite-key fixture needs a specialty', true)",
        [f.rep1],
      );
      await tx.query(
        `INSERT INTO crm.doctor_specialty (id, tenant_id, code, name_en, name_ar) VALUES ($1, $2, 'FK', 'FK specialty', 'تخصص')`,
        [f.dsp, tenant],
      );
      await tx.query("SELECT set_config('app.change_actor', '', true), set_config('app.change_reason', '', true)");
      // 0280: a marketing request, the parent an all-away episode names. Its own triggers ask
      // about coverage, budgets and approvers this fixture does not build, so they are off for it.
      await tx.query("ALTER TABLE crm.marketing_request DISABLE TRIGGER USER");
      await tx.query(
        `INSERT INTO crm.marketing_request
           (id, tenant_id, rep_profile_id, erp_account_id, erp_contact_id, hcp_name, erp_item_id, request_type, planned_on,
            estimated_cost, currency, justification, tov_category, required_steps, state)
         VALUES ($1, $2, $3, 'acct-fk', 'contact-fk', 'Dr FK', 'item-fk', 'other', DATE '2026-03-01', 50.00, 'USD',
                 'the composite-key fixture needs a request', 'other', '{manager}', 'submitted')`,
        [f.mreq, tenant, f.rep1],
      );
      await tx.query("ALTER TABLE crm.marketing_request ENABLE TRIGGER USER");
      await tx.query(
        `INSERT INTO crm.sample_issue (id, tenant_id, erp_movement_id, rep_profile_id, erp_location_id, erp_item_id,
                                       quantity, issued_at, lot_id, status)
         VALUES ($1, $2, $3, $4, 'loc-fk', 'item-fk', 1, now(), $5, 'awaiting_receipt')`,
        [f.issue, tenant, `sm-fk-${tenant.slice(0, 8)}`, f.rep1, f.lot],
      );
      await tx.query(
        `INSERT INTO crm.sample_unit (id, tenant_id, lot_id, serial) VALUES ($1, $2, $3, 'SN-FK-1')`,
        [f.unit, tenant, f.lot],
      );
      await tx.query(
        `INSERT INTO crm.disposal_obligation (tenant_id, id, rep_profile_id, lot_id, quantity_at_discovery,
                                              expired_on, discovered_on, due_by)
         VALUES ($1, $2, $3, $4, 5, DATE '2026-01-05', DATE '2026-01-06', DATE '2026-02-05')`,
        [tenant, f.obl, f.rep1, f.lot],
      );
      await tx.query(
        `INSERT INTO crm.notification (id, tenant_id, recipient_rep_profile_id, kind, severity,
                                       subject, body, dedup_key)
         VALUES ($1, $2, $3, 'erp_write_failed', 'warning', 'FK fixture', 'FK fixture body', 'fk-fixture-1')`,
        [f.ntf, tenant, f.rep1],
      );
      await tx.query(
        // Attributed, because 0060 refuses an endpoint that names nobody — a fixture is not
        // exempt from the rule that a route out of a tenant has an author.
        `INSERT INTO crm.notification_endpoint
           (id, tenant_id, channel, url, secret_env, created_by, created_reason)
         VALUES ($1, $2, 'webhook', 'https://fk.example.test/hook', 'FK_FIXTURE_SECRET', $3,
                 'the composite-key fixture needs an endpoint to reference')`,
        [f.endp, tenant, f.rep1],
      );
      await tx.query(
        // 0090. Seeded after the notification, so the fan-out trigger finds no live device
        // and writes no delivery this fixture would then have to account for.
        `INSERT INTO crm.push_device (id, tenant_id, rep_profile_id, installation_id, platform, token)
         VALUES ($1, $2, $3, 'fk-fixture-install', 'android', 'fk-fixture-token-0123456789')`,
        [f.dev, tenant, f.rep1],
      );
      await tx.query(
        // A PENDING proposal, because that is all the two logs' references need and because
        // a decided one would have to name a second rep and satisfy the four-eyes CHECK —
        // detail this fixture does not use. `four_eyes_columns` and `role` are written out
        // rather than taken from `crm.four_eyes_rule`: the store stamps them from the
        // register, and a fixture that went through the register would be testing it here
        // instead of in the suite that is about it.
        `INSERT INTO crm.config_proposal
           (id, tenant_id, table_name, row_key, changes, four_eyes_columns, role,
            proposed_by, proposed_reason)
         VALUES ($1, $2, 'disposal_policy', jsonb_build_object('tenant_id', $2::uuid),
                 '{"auto_writeoff_promo": true}'::jsonb, ARRAY['auto_writeoff_promo'],
                 'compliance', $3, 'the composite-key fixture needs a proposal to reference')`,
        [f.prop, tenant, f.rep1],
      );
      // An `expense_receipt` is the attachment purpose with no cryptographic commitment to
      // satisfy, so a draft claim is all the subject it needs — a `disbursement_signature`
      // would have to hash to whatever the ledger row committed to (0033).
      await tx.query(
        `INSERT INTO crm.expense_claim (id, tenant_id, rep_profile_id, crm_category, amount,
                                        currency, incurred_on)
         VALUES ($1, $2, $3, 'travel', 12.00, 'USD', DATE '2026-01-09')`,
        [f.claim, tenant, f.rep1],
      );
      // Seeded with the triggers LIVE, like the visit fixture above: `attachment_validate`
      // asks `crm.rep_can_supervise(uploaded_by, <the claim's rep>)`, so the uploader has to
      // really be entitled to attach rather than be waved through. rep1 owns the claim, and
      // owning counts.
      await tx.query(
        `INSERT INTO crm.attachment (id, tenant_id, purpose, subject_table, subject_id,
                                     content_type, byte_size, content_sha256, uploaded_by)
         VALUES ($1, $2, 'expense_receipt', 'crm.expense_claim', $3, 'image/png', 64, $4, $5)`,
        [f.att, tenant, f.claim, SIG, f.rep1],
      );

      // 0094's taxonomy: an area and a class under it, attributed because 0061's rule covers both
      // tables and a fixture is not exempt from it.
      await withAttribution(
        tx,
        { repProfileId: f.rep1, reason: "the composite-key fixture needs a taxonomy to reference" },
        async (t) => {
          await t.query(
            `INSERT INTO crm.therapeutic_area (id, tenant_id, code, name_en, name_ar)
             VALUES ($1, $2, 'FK-AREA', 'FK Area', 'مجال اختبار')`,
            [f.area, tenant],
          );
          await t.query(
            `INSERT INTO crm.therapeutic_class (id, tenant_id, area_id, code, name_en, name_ar)
             VALUES ($1, $2, $3, 'FK-CLASS', 'FK Class', 'فئة اختبار')`,
            [f.klass, tenant, f.area],
          );
        },
      );

      // 0135's register row and its pin, as an import would write them.
      await tx.query(
        `INSERT INTO crm.pharmacy (id, tenant_id, name, status, source, created_by)
         VALUES ($1, $2, 'FK Pharmacy', 'active', 'import', $3)`,
        [f.pharm, tenant, f.rep1],
      );
      await tx.query(
        `INSERT INTO crm.place_location (id, tenant_id, place_kind, pharmacy_id, latitude, longitude, source, captured_by, import_reason)
         VALUES ($1, $2, 'pharmacy', $3, 30.05, 31.25, 'import', $4, 'the fixture register import, by hand')`,
        [f.place, tenant, f.pharm, f.rep1],
      );

      // 0140-0142's content library: an item with a draft version and one file of it, a second
      // item with none, and a presentation at the visit above (rep1's own, so the guard admits
      // it). Seeded with the triggers live: a draft is what a version starts as, and a file may
      // be added only to a draft.
      await tx.query(
        `INSERT INTO crm.content_item (id, tenant_id, code, kind, language, created_by)
         VALUES ($1, $3, 'FK-ITEM', 'pdf', 'en', $4), ($2, $3, 'FK-ITEM-2', 'pdf', 'en', $4)`,
        [f.citem, f.citem2, tenant, f.rep1],
      );
      await tx.query(
        `INSERT INTO crm.content_version (id, tenant_id, item_id, version_no, title, valid_from, valid_until, created_by)
         VALUES ($1, $2, $3, 1, 'FK fixture', DATE '2026-01-01', DATE '2026-12-31', $4)`,
        [f.cver, tenant, f.citem, f.rep1],
      );
      await tx.query(
        `INSERT INTO crm.content_file (id, tenant_id, version_id, role, content_type, byte_size, sha256)
         VALUES ($1, $2, $3, 'document', 'application/pdf', 10, $4)`,
        [f.cfile, tenant, f.cver, SIG],
      );
      await tx.query(
        `INSERT INTO crm.content_presentation (id, tenant_id, rep_profile_id, visit_id, started_at, ended_at, body_sha256)
         VALUES ($1, $2, $3, $4, now(), now(), $5)`,
        [f.cpres, tenant, f.rep1, f.vis, SIG],
      );

      // 0052's receipt, which needs its tenant marked `erp_deleted` first (that trigger is
      // the pairing 0050 and 0052 build between a stop, an ERP tombstone and a CRM one). These
      // two tenants exist only for this suite, so stopping them costs nothing — and the
      // registry row is written here rather than assumed, because `crm.tenant` is empty in
      // every test database.
      await tx.query(
        `INSERT INTO crm.tenant (tenant_id, display_name) VALUES ($1, 'FK probe tenant')
         ON CONFLICT (tenant_id) DO NOTHING`,
        [tenant],
      );
      await tx.query(
        `UPDATE crm.tenant
            SET status = 'erp_deleted', erp_tombstone_id = $2, erp_tombstone_kind = 'tenant_deletion',
                erp_tombstone_deleted_at = now(), erp_tombstone_proof_sha256 = $3,
                erp_tombstone_observed_at = now()
          WHERE tenant_id = $1 AND status <> 'erp_deleted'`,
        [tenant, f.erpTomb, SIG],
      );
      await tx.query(
        `INSERT INTO crm.tenant_tombstone
           (id, tenant_id, erp_tombstone_id, content_manifest_sha256, proof_sha256,
            executed_by, approved_by, rows_erased, rows_retained)
         VALUES ($1,$2,$3,$4,$4,'ops:probe','compliance:probe',0,0)`,
        [f.tomb, tenant, f.erpTomb, SIG],
      );
    });
  };

  /**
   * Deletes in reverse dependency order. `crm.sample_transaction` and `crm.rep_role` are
   * append-only by trigger, `crm.sample_holding` refuses direct writes, and the three
   * attachment tables refuse every DELETE outright (0033 — an attachment IS the regulated
   * record, so it is superseded rather than removed), so the teardown disables user triggers
   * for the duration: a fixture has to be removable even when the table it is in is not.
   */
  const SILENCED = [
    "sample_transaction", "sample_holding", "rep_role", "visit", "call_plan",
    "attachment", "attachment_blob", "attachment_access",
    // 0052: append-only, for the same reason the attachments are — a receipt whose only job is
    // being there afterwards. A fixture still has to be removable.
    "tenant_tombstone", "tenant_tombstone_attestation",
    // 0061 and 0062, the same shape again: the configuration log is append-only and the
    // policy's log is too, so a fixture handing back a tenant it borrowed says so.
    "config_change", "disposal_policy_change",
    // 0082-0084: the issue and the unit are custody records that refuse deletion, the unit
    // movements and reconciliation runs are append-only, and a stock location is attributed.
    "sample_issue", "sample_unit", "sample_unit_movement", "sample_reconciliation", "rep_stock_location",
    // 0094: attributed configuration, so a fixture's DELETE would otherwise need an author.
    "product_classification", "therapeutic_class", "therapeutic_area",
    // 0135-0137: a pin, a pharmacy and a link refuse deletion, and a frozen check is a record.
    "visit_place_check", "prescriber_pharmacy_link", "place_location_change", "place_location",
    "pharmacy_assignment", "pharmacy",
    // 0140-0142: a version, its review log, a complete file and a presentation refuse deletion.
    "content_presentation_slide", "content_presentation", "content_chunk", "content_file",
    "content_review_event", "content_version_area", "content_version_product", "content_version",
    // 0180-0181: the approval request and the licence register refuse deletion; history is append-only.
    "sample_count_adjustment", "hcp_licence_event", "hcp_licence", "hcp_licence_import",
    // 0210: an export refuses deletion and its history and consent are append-only.
    "tov_disclosure_event", "tov_disclosure", "tov_consent",
    // 0230: an absence is cancelled, never deleted.
    "rep_absence",
    // 0146: a marketing request refuses deletion.
    "marketing_request",
  ];

  const unseed = async (tenant: string): Promise<void> => {
    await withTenantContext(client, tenant, async (tx) => {
      for (const t of SILENCED) {
        await tx.query(`ALTER TABLE crm.${t} DISABLE TRIGGER USER`);
      }
      for (const t of [
        // Attachments first: they are RESTRICT onto `crm.rep_profile` and onto each other,
        // and `crm.attachment` is the parent of the other two.
        "attachment_access", "attachment_blob", "attachment",
        // 0180-0181: the register's history before the licence, the licence before its import.
        "sample_count_adjustment", "hcp_licence_event", "hcp_licence", "hcp_licence_import",
        // 0210: the export's history before the export; consent names a rep.
        "tov_disclosure_event", "tov_disclosure", "tov_consent",
        // 0230: an absence names reps; 0280's kept time zone does too.
        "rep_absence", "rep_calendar_change", "rep_calendar", "tov_late_told",
        // 0280: an all-away episode names its request; the request names reps and a visit.
        "marketing_all_away_episode", "marketing_request",
        // 0135-0137, children before parents: the links and the checks name the pin and the
        // pharmacy, and the pin names the pharmacy.
        "visit_place_check", "prescriber_pharmacy_link", "place_location_change", "place_location",
        "pharmacy_assignment", "pharmacy",
        // 0140-0142: before the visit, the reps and the therapeutic areas they reference.
        "content_presentation_slide", "content_presentation", "content_chunk", "content_file",
        "content_review_event", "content_version_area", "content_version_product", "content_version",
        "content_item",
        "notification_endpoint_probe",
        "notification_delivery", "notification", "notification_endpoint",
        "disposal_obligation", "sample_reconciliation", "rep_stock_location",
        "sample_movement_unmirrored", "sample_poll_watermark", "hcp_reference",
        "sample_count_unit", "sample_unit_movement", "sample_count_line", "sample_count",
        "sample_holding", "sample_transaction", "sample_issue", "sample_unit", "sample_lot",
        "visit_product", "visit",
        "call_plan_product", "call_plan_target", "call_plan", "cycle",
        // 0062's proposal is a parent of both configuration logs and names two reps, so the
        // logs go before it and it goes before the profiles. `config_change` is append-only,
        // which is what `SILENCED` is for.
        "config_change", "disposal_policy_change", "config_proposal",
        "expense_claim", "outbox", "rep_role",
        "account_assignment", "territory_assignment", "territory_move", "sales_line_product",
        "tenant_tombstone_attestation", "tenant_tombstone",
        "product_classification", "therapeutic_class", "therapeutic_area",
        // 0226: a doctor's filing before the list entry it names; 0260's import record names a rep.
        "contact_specialty", "doctor_specialty", "contact_specialty_import",
      ]) {
        await tx.query(`DELETE FROM crm.${t} WHERE tenant_id = $1`, [tenant]);
      }
      // Children first: `parent_id` is RESTRICT, so the root goes last.
      await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1 AND parent_id IS NOT NULL", [tenant]);
      await tx.query("DELETE FROM crm.territory WHERE tenant_id = $1", [tenant]);
      await tx.query("DELETE FROM crm.sales_line WHERE tenant_id = $1", [tenant]);
      await tx.query("DELETE FROM crm.rep_profile WHERE tenant_id = $1", [tenant]);
      // THE REGISTRY ROW STAYS, since 0075. It used to be deleted here — with
      // `withRegistryTriggersOff`, because this suite stops its tenants to seed a 0052 receipt
      // and 0053 makes a stopped tenant's row undeletable — and the delete is now the wrong
      // move rather than a blocked one: every tenant-scoped table references the registry, so
      // the next `seed()` would be inserting reps for a tenant that no longer exists. Which is
      // exactly what happened on the first run after 0075, and the error named the key:
      // `rep_profile_tenant_id_fkey`. The row is reset to `active` instead, which is all this
      // teardown ever needed from it.
      await withRegistryTriggersOff(tx, () =>
        tx.query(
          `UPDATE crm.tenant SET status = 'active', erp_tombstone_id = NULL,
                  erp_tombstone_kind = NULL, erp_tombstone_deleted_at = NULL,
                  erp_tombstone_proof_sha256 = NULL, erp_tombstone_observed_at = NULL
            WHERE tenant_id = $1`,
          [tenant],
        ),
      );
      for (const t of SILENCED) {
        await tx.query(`ALTER TABLE crm.${t} ENABLE TRIGGER USER`);
      }
    });
  };

  beforeAll(async () => {
    pool = appPool();
    client = await pool.connect();
    // Since 0075 every tenant-scoped table references crm.tenant, so a fixture that writes
    // rows for a tenant the registry has never heard of is writing a state the schema now
    // forbids — which is the production hole this suite was quietly modelling.
    await registerFixtureTenant(client, TENANT_FK_A, "db — TENANT_FK_A");
    await registerFixtureTenant(client, TENANT_FK_B, "db — TENANT_FK_B");
    await unseed(TENANT_FK_A);
    await unseed(TENANT_FK_B);
    await seed(TENANT_FK_A, A);
    await seed(TENANT_FK_B, B);
  });

  afterAll(async () => {
    if (client !== undefined) {
      await unseed(TENANT_FK_A);
      await unseed(TENANT_FK_B);
      client.release();
    }
    await pool?.end();
  });

  /**
   * Attempts the row and reports what the database said. Always rolls back: on refusal
   * because `withTenantContext` does, and on acceptance because the probe throws `Accepted`
   * rather than returning, so a hole in the schema cannot leave a row behind either.
   */
  const attempt = async (constraint: string, probe: Probe): Promise<PgError> => {
    const hardened = HARDENED[constraint];
    if (hardened === undefined) throw new Error(`${constraint} is not in HARDENED`);
    try {
      await withTenantContext(client, TENANT_FK_B, async (tx) => {
        await tx.query(`ALTER TABLE crm.${hardened.table} DISABLE TRIGGER USER`);
        await tx.query(probe.sql, [...probe.params]);
        // A deferred constraint is checked at COMMIT, which is outside this callback — so
        // ask for it here instead, where the error belongs to the probe rather than to the
        // wrapper. Only `call_plan.superseded_by` needs it; harmless for the rest.
        await tx.query("SET CONSTRAINTS ALL IMMEDIATE");
        throw new Accepted(constraint);
      });
      throw new Error("withTenantContext returned from a callback that always throws");
    } catch (err) {
      if (err instanceof Accepted) return { code: "ACCEPTED", constraint: "(none)", message: err.message };
      const e = err as PgError;
      return { code: e.code ?? "", constraint: e.constraint ?? "", message: e.message ?? "" };
    }
  };

  for (const [constraint, probe] of Object.entries(PROBES)) {
    it(`${constraint} refuses ${probe.what}`, async () => {
      const outcome = await attempt(constraint, probe);
      // 23503 is foreign_key_violation. Asserting the CODE and the CONSTRAINT NAME together
      // is what makes this a test of the foreign key: a CHECK that happened to fire, or a
      // trigger, or a unique-violation from a badly chosen fixture value, all fail here.
      expect(
        { code: outcome.code, constraint: outcome.constraint },
        `expected a foreign-key violation on ${constraint}; got: ${outcome.message}`,
      ).toEqual({ code: "23503", constraint });
    });
  }

  /**
   * The shipped bug, end to end, with NOTHING disabled — no trigger turned off, RLS live,
   * connected as `crm_app`. This is the one that would have failed before migration 0035
   * and it is deliberately the plainest statement of the rule in the file.
   */
  it("reproduces the shipped bug: a tenant cannot name another tenant's rep as grantor", async () => {
    const grant = async (grantedBy: string): Promise<void> => {
      await withTenantContext(client, TENANT_FK_B, async (tx) => {
        await tx.query(
          `INSERT INTO crm.rep_role (tenant_id, rep_profile_id, role, granted_by, valid_from)
           VALUES ($1, $2, 'administrator', $3, CURRENT_DATE)`,
          [TENANT_FK_B, B.rep2, grantedBy],
        );
        // Never keep it: `crm.rep_role` is append-only, so a committed probe row could not
        // be deleted afterwards.
        throw new Accepted("rep_role_granted_by_fkey");
      });
    };

    await expect(grant(A.rep1)).rejects.toMatchObject({
      code: "23503",
      constraint: "rep_role_granted_by_fkey",
    });
    // The same statement with a grantor in the CALLER'S tenant must still work, or this
    // would be passing because the insert is broken rather than because the tenant is wrong.
    await expect(grant(B.rep1)).rejects.toBeInstanceOf(Accepted);
  });

  /**
   * `crm.attachment_access`, WITH NOTHING DISABLED — because the backlog said it had a hole.
   *
   * 0033 gave this table no insert-time guard, and 0037's own header calls that out: "It
   * carries NO insert-time guard at all, so these two are the clearest case in this file —
   * nothing but RLS was between an access record and another tenant's attachment, and
   * referential checks bypass RLS." The note left over from that reading was that the table
   * still needs a trigger in the shape of `attachment_blob_verify`, which refuses
   * `att.tenant_id <> NEW.tenant_id` in so many words.
   *
   * IT DOES NOT, and the two composite foreign keys 0037 installed are why. The probes in
   * `PROBES` above already say so, but they say it with `DISABLE TRIGGER USER` in force,
   * which is right for testing a constraint in isolation and is exactly the wrong evidence
   * for "does this table need a trigger": a reader cannot tell from them whether the refusal
   * survives the live table. These three run with every trigger enabled, as `crm_app`, under
   * FORCE ROW LEVEL SECURITY, which is the arrangement a request actually meets — so a
   * future migration that drops a composite key and adds a verify trigger instead, or drops
   * one and adds nothing, fails here rather than in production.
   *
   * WHY A FOREIGN KEY CAN DO THIS JOB AT ALL is the asymmetry 0035, 0037 and 0039 all turn
   * on, and it is worth restating where it is being relied upon: a referential check runs
   * with row security DISABLED, so it sees the parent that RLS hides and answers "same
   * tenant?" at the same moment as "does it exist?". The bulk `VALIDATE` scan of a NEWLY
   * ADDED key is an ordinary query and sees nothing under FORCE RLS with no tenant context,
   * which is why 0037 opens with a per-tenant pre-flight — but that is a statement about
   * adopting a key, not about enforcing one, and these inserts are enforcement.
   */
  it("attachment_access refuses another tenant's attachment with every trigger live", async () => {
    const record = async (attachment: string): Promise<void> => {
      await withTenantContext(client, TENANT_FK_B, async (tx) => {
        await tx.query(
          "INSERT INTO crm.attachment_access (tenant_id, attachment_id, read_by) VALUES ($1, $2, $3)",
          [TENANT_FK_B, attachment, B.rep1],
        );
        // Never keep it: the table is append-only (0033), so a committed probe row could not
        // be removed afterwards without lifting the guard that makes it an audit trail.
        throw new Accepted("attachment_access_attachment_id_fkey");
      });
    };

    await expect(record(A.att)).rejects.toMatchObject({
      code: "23503",
      constraint: "attachment_access_attachment_id_fkey",
    });
    // The same statement against this tenant's own attachment must reach the Accepted
    // throw, or the refusal above would be about a broken insert rather than about tenancy.
    await expect(record(B.att)).rejects.toBeInstanceOf(Accepted);
  });

  it("attachment_access refuses another tenant's reader with every trigger live", async () => {
    const record = async (reader: string): Promise<void> => {
      await withTenantContext(client, TENANT_FK_B, async (tx) => {
        await tx.query(
          "INSERT INTO crm.attachment_access (tenant_id, attachment_id, read_by) VALUES ($1, $2, $3)",
          [TENANT_FK_B, B.att, reader],
        );
        throw new Accepted("attachment_access_read_by_fkey");
      });
    };

    await expect(record(A.rep1)).rejects.toMatchObject({
      code: "23503",
      constraint: "attachment_access_read_by_fkey",
    });
    await expect(record(B.rep1)).rejects.toBeInstanceOf(Accepted);
  });

  /**
   * And with no tenant context at all, the policy refuses the row before a key is consulted.
   *
   * `crm.apply_tenant_isolation` creates its policy with a `USING` clause and no
   * `WITH CHECK`, so Postgres uses the same expression for writes — and `NULLIF(…, '')::uuid`
   * is NULL on a connection that never set the GUC and on a pooled one that reset it, so the
   * predicate is NULL and the INSERT is refused outright. That is the 42501 below. It is the
   * first thing a psql prompt meets, which is why the foreign keys above had to be probed
   * from INSIDE a tenant: without a context there is nothing for them to refuse.
   */
  it("attachment_access refuses any row at all with no tenant context, before a key is reached", async () => {
    await client.query("BEGIN");
    try {
      await client.query("SELECT set_config('app.current_tenant_id', '', true)");
      await expect(
        client.query(
          "INSERT INTO crm.attachment_access (tenant_id, attachment_id, read_by) VALUES ($1, $2, $3)",
          [TENANT_FK_B, A.att, B.rep1],
        ),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await client.query("ROLLBACK");
    }
  });

  /**
   * The shape of the answer, pinned: the guard is the two keys and NOT a trigger.
   *
   * `attachment_blob_verify` is a BEFORE INSERT trigger that compares the parent's tenant
   * itself, and it is the shape the backlog note asked for here. This table has no
   * INSERT-time trigger and does not need one, so the absence is asserted rather than left
   * to be rediscovered: if someone adds one, this test says where the rule already lives,
   * and if someone drops a key believing a trigger covers it, the two tests above fail.
   */
  /**
   * `crm.notification_delivery`, WITH NOTHING DISABLED — because 0046 dropped a key here.
   *
   * The reference to `crm.notification` is gone (see the note in `HARDENED`), so this table
   * has a tenant-scoped column that this file's drift guard can no longer see. The guard did
   * not disappear with the key: `crm.notification_delivery_context` is a BEFORE INSERT
   * trigger that resolves the notification under the CALLER'S row security, which is the
   * tighter half of the asymmetry — a referential check runs with row security disabled and
   * would have found the foreign parent and accepted the row, where an invisible row reads as
   * absent here.
   *
   * Every trigger enabled, as `crm_app`, under FORCE ROW LEVEL SECURITY: the arrangement a
   * request actually meets. A future migration that removes the trigger believing the key
   * still covers it fails here.
   */
  it("notification_delivery refuses another tenant's notification, with every trigger live", async () => {
    const push = async (notification: string): Promise<void> => {
      await withTenantContext(client, TENANT_FK_B, async (tx) => {
        await tx.query(
          `INSERT INTO crm.notification_delivery (tenant_id, notification_id, endpoint_id)
           VALUES ($1, $2, $3)`,
          [TENANT_FK_B, notification, B.endp],
        );
        throw new Accepted("notification_delivery_context");
      });
    };

    // 23514 is check_violation, which is what the trigger raises — deliberately NOT 23503:
    // there is no foreign key here any more and reporting one would be a lie about the
    // mechanism. The message is asserted too, so a CHECK that happened to fire first, or a
    // unique violation from a badly chosen fixture, fails rather than passes for it.
    await expect(push(A.ntf)).rejects.toMatchObject({ code: "23514" });
    await expect(push(A.ntf)).rejects.toThrow(/delivery-foreign-notification/);
    // The same statement against this tenant's own notification must reach the Accepted
    // throw, or the refusal above would be about a broken insert rather than about tenancy.
    await expect(push(B.ntf)).rejects.toBeInstanceOf(Accepted);
  });

  /**
   * And the SECOND parent, as of 0048 — the same rule, the same trigger, the other leg.
   *
   * `notification_delivery_endpoint_id_fkey` was the last foreign key on this table, and it
   * was `ON DELETE CASCADE`, so deleting an endpoint erased the record of everything ever
   * sent to it. Dropping it leaves `endpoint_id` in the same position `notification_id` has
   * been in since 0046: a tenant-scoped column this file's drift guard cannot see, whose
   * guard moved into the context trigger rather than disappearing.
   */
  it("notification_delivery refuses another tenant's endpoint, with every trigger live", async () => {
    const push = async (endpoint: string): Promise<void> => {
      await withTenantContext(client, TENANT_FK_B, async (tx) => {
        await tx.query(
          `INSERT INTO crm.notification_delivery (tenant_id, notification_id, endpoint_id)
           VALUES ($1, $2, $3)`,
          [TENANT_FK_B, B.ntf, endpoint],
        );
        throw new Accepted("notification_delivery_context");
      });
    };
    await expect(push(A.endp)).rejects.toMatchObject({ code: "23514" });
    await expect(push(A.endp)).rejects.toThrow(/delivery-foreign-endpoint/);
    await expect(push(B.endp)).rejects.toBeInstanceOf(Accepted);
  });

  /**
   * The absence itself, asserted — because both references this table would plausibly carry
   * were dropped on purpose (0046, 0048), and the guards moved into the context trigger.
   *
   * SINCE 0075 IT HAS EXACTLY ONE KEY, and it is the opposite kind: `tenant_id` into the
   * registry. Every reference 0046 and 0048 removed was a PARENT whose deletion took the
   * record with it — a delivery erased because somebody tidied up the destination it went
   * to. `crm.tenant (tenant_id)` with `ON DELETE RESTRICT` can only stop the registry row
   * going away. So the claim is unchanged and its wording is not: no parent, one registry
   * reference, asserted by name so a third cannot appear quietly.
   */
  it("notification_delivery declares no PARENT key, only the registry's, on purpose", async () => {
    const { rows } = await client.query<{ conname: string }>(
      `SELECT conname FROM pg_constraint
        WHERE conrelid = 'crm.notification_delivery'::regclass AND contype = 'f'
        ORDER BY conname`,
    );
    expect(rows.map((r) => r.conname)).toEqual(["notification_delivery_tenant_id_fkey"]);
  });

  it("has no insert-time trigger on attachment_access, because the two composite keys are the guard", async () => {
    const { rows } = await client.query<{ tgname: string; on_insert: boolean }>(
      `SELECT tgname, (tgtype & 4) <> 0 AS on_insert
         FROM pg_trigger
        WHERE tgrelid = 'crm.attachment_access'::regclass AND NOT tgisinternal
        ORDER BY tgname`,
    );
    expect(rows.map((r) => r.tgname)).toEqual(["attachment_access_append_only"]);
    expect(rows.every((r) => !r.on_insert)).toBe(true);
  });
});

describe("no reference in crm escapes its tenant", () => {
  let pool: Pool;
  let client: PoolClient;

  /**
   * Every foreign key in `crm`, with the shape the catalog reports. Read from
   * `pg_constraint` rather than from the migration text: what matters is the constraint the
   * database is enforcing, which is what a write will actually meet.
   */
  interface LiveFk {
    readonly conname: string;
    readonly child: string;
    readonly child_cols: string;
    readonly parent: string;
    readonly parent_cols: string;
    readonly on_delete: string;
    readonly on_update: string;
    readonly deferrable: boolean;
    readonly deferred: boolean;
    readonly match_type: string;
    readonly parent_tenant_scoped: boolean;
  }

  let live: readonly LiveFk[] = [];

  beforeAll(async () => {
    pool = appPool();
    client = await pool.connect();
    const { rows } = await client.query<LiveFk>(`
      SELECT con.conname,
             child.relname  AS child,
             (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
                FROM unnest(con.conkey) WITH ORDINALITY k(att, ord)
                JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.att) AS child_cols,
             parent.relname AS parent,
             (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
                FROM unnest(con.confkey) WITH ORDINALITY k(att, ord)
                JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.att) AS parent_cols,
             con.confdeltype AS on_delete,
             con.confupdtype AS on_update,
             con.condeferrable AS deferrable,
             con.condeferred AS deferred,
             con.confmatchtype AS match_type,
             EXISTS (SELECT 1 FROM pg_attribute a
                      WHERE a.attrelid = con.confrelid AND a.attname = 'tenant_id'
                        AND NOT a.attisdropped) AS parent_tenant_scoped
        FROM pg_constraint con
        JOIN pg_class child  ON child.oid  = con.conrelid
        JOIN pg_class parent ON parent.oid = con.confrelid
        JOIN pg_namespace n  ON n.oid      = child.relnamespace
       WHERE con.contype = 'f' AND n.nspname = 'crm'
       ORDER BY con.conname`);
    live = rows;
  });

  afterAll(async () => {
    client?.release();
    await pool?.end();
  });

  it("finds foreign keys at all", () => {
    // Without this the comparisons below could all pass on an empty result set.
    expect(live.length).toBeGreaterThanOrEqual(Object.keys(HARDENED).length);
  });

  /**
   * THE DRIFT GUARD. Any reference by single-column id into a tenant-scoped table is a
   * cross-tenant reference waiting to be written, so the set of them must be exactly the
   * named debt in `AWAITING_CONVERSION` — nothing may join it silently.
   */
  it("every reference into a tenant-scoped table is tenant-scoped, except the named debt", () => {
    const stillBlind = live
      .filter(
        (f) =>
          f.parent_tenant_scoped &&
          f.child_cols.split(",").length === 1 &&
          f.parent_cols === "id",
      )
      .map((f) => f.conname)
      .sort();

    const known = Object.keys(AWAITING_CONVERSION).sort();
    expect(
      stillBlind,
      "a foreign key referencing a tenant-scoped table by id ALONE: nothing but RLS stops " +
        "it naming another tenant's row, and referential checks bypass RLS. Make it " +
        "(tenant_id, <col>) REFERENCES <target> (tenant_id, id) in a migration — or, if it " +
        "genuinely cannot be converted yet, add it to AWAITING_CONVERSION with the reason " +
        "and the migration that owes it.",
    ).toEqual(known);
  });

  /**
   * The one reference the drift guard above is RIGHT not to see, said out loud.
   *
   * 0053 added `crm.tenant_tombstone.tenant_id -> crm.tenant (tenant_id)` — the first
   * reference into the registry in this schema's history, and a single-column one. The guard
   * does not flag it because it filters on `parent_cols = 'id'`, and that filter is exactly
   * right rather than accidentally lucky: the hazard it polices is a reference naming a ROW in
   * another tenant, and here the referenced value IS the tenant. There is no second column to
   * carry and nothing to escape.
   *
   * Asserted so the pass is a rule and not an emergent accident. A future single-column
   * reference into the registry has to appear here with its own argument; one into anything
   * else still fails the guard.
   */
  it("references the tenant registry by tenant_id, from EVERY tenant-scoped table (0075)", async () => {
    const byTenantId = live.filter((f) => f.parent === "tenant" && f.parent_cols === "tenant_id");

    // DERIVED, not listed. 0053 added the first of these and this test named it; 0075 added the
    // other 45, and a list of 46 constraint names would be a maintenance chore that says less
    // than the rule does. The rule is: every tenant-scoped table in `crm` has exactly one, and
    // `crm.tenant` itself has none — it carries `tenant_id` as its PRIMARY KEY, which is why
    // every catalog query here has to exclude it by name rather than by shape.
    const { rows: scoped } = await client.query<{ relname: string }>(`
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'crm' AND c.relkind = 'r' AND c.relname <> 'tenant'
         AND EXISTS (SELECT 1 FROM pg_attribute a
                      WHERE a.attrelid = c.oid AND a.attname = 'tenant_id'
                        AND a.attnum > 0 AND NOT a.attisdropped)
       ORDER BY c.relname`);
    expect(scoped.length, "no tenant-scoped tables found, so this assertion would be vacuous")
      .toBeGreaterThan(40);
    expect(
      byTenantId.map((f) => f.child).sort(),
      "every tenant-scoped table must reference crm.tenant (tenant_id): a row for a tenant the " +
        "registry has never heard of is unscanned by 0035's pre-flight, unserved by every " +
        "per-tenant job, and UNERASABLE, since the erasure plan reads the registry for the " +
        "status and the ERP tombstone",
    ).toEqual(scoped.map((r) => r.relname));

    // ALL RESTRICT, and 0053's reason is now 46 times as load-bearing: CASCADE would make one
    // `DELETE FROM crm.tenant` destroy every tenant-scoped row in the schema with no
    // attestation, no receipt and no four-eyes — the uncontrolled deletion 0051, 0052 and 0054
    // exist to make impossible, reachable by a single statement. `confdeltype` is a single char
    // here, which is how this row of the catalog reads.
    expect(
      [...new Set(byTenantId.map((f) => f.on_delete))],
      "a registry reference that is not RESTRICT turns one DELETE into an unattested erasure",
    ).toEqual(["r"]);
  });

  it("every hardened reference is still composite", () => {
    const composite = live
      .filter((f) => f.child_cols.split(",").length === 2)
      .map((f) => f.conname)
      .sort();
    expect(composite).toEqual(Object.keys(HARDENED).sort());
  });

  it("each hardened reference carries tenant_id first, on both sides", () => {
    const wrong = live
      .filter((f) => HARDENED[f.conname] !== undefined)
      .flatMap((f) => {
        const want = HARDENED[f.conname];
        if (want === undefined) return [];
        const expected = `${f.child}(tenant_id,${want.column}) -> ${want.parent}(tenant_id,id)`;
        const actual = `${f.child}(${f.child_cols}) -> ${f.parent}(${f.parent_cols})`;
        return expected === actual ? [] : [`${f.conname}: expected ${expected}, found ${actual}`];
      });
    // tenant_id FIRST is not cosmetic: the index behind (tenant_id, id) can serve a
    // tenant-scoped scan, where (id, tenant_id) would be a prefix of the primary key and
    // therefore pure overhead.
    expect(wrong).toEqual([]);
  });

  /**
   * ON DELETE is the business rule — RESTRICT where the child is the audit trail, CASCADE
   * where the child is part of the parent — and 0035 and 0037 between them rewrote all 46
   * constraints, which is exactly where one gets silently changed. Asserted per constraint so
   * a future migration that "tidies" a RESTRICT into a CASCADE has to argue with a test, and
   * so that deferrability is pinned too: 0037's catalog survey found
   * `attachment_superseded_by_attachment_id_fkey` deferrable where the debt list had never
   * recorded it, and recreating it immediate would have broken superseding at the first
   * attempt rather than at migration time.
   */
  it("ON DELETE, ON UPDATE, deferrability and match type are what each reference declares", () => {
    const ON_DELETE: Readonly<Record<string, "RESTRICT" | "CASCADE">> = { r: "RESTRICT", c: "CASCADE" };
    const drift = live
      .filter((f) => HARDENED[f.conname] !== undefined)
      .flatMap((f) => {
        const want = HARDENED[f.conname];
        if (want === undefined) return [];
        const found = {
          onDelete: ON_DELETE[f.on_delete] ?? `confdeltype=${f.on_delete}`,
          // 'a' is NO ACTION. Nothing in this schema updates a primary key, and all 46 were
          // NO ACTION before being converted.
          onUpdate: f.on_update,
          deferred: f.deferrable && f.deferred,
          // 's' is MATCH SIMPLE, which is load-bearing: under it a reference whose column is
          // NULL is not checked, which is what keeps every nullable FK here optional. MATCH
          // FULL would refuse every row with a null reference, since tenant_id never is.
          match: f.match_type,
        };
        const expected = {
          onDelete: want.onDelete,
          onUpdate: "a",
          deferred: want.deferred === true,
          match: "s",
        };
        return JSON.stringify(found) === JSON.stringify(expected)
          ? []
          : [`${f.conname}: expected ${JSON.stringify(expected)}, found ${JSON.stringify(found)}`];
      });
    expect(drift).toEqual([]);
  });

  it("every hardened reference has a probe that proves it refuses", () => {
    // A reference documented in HARDENED but never attempted would be a claim with no
    // evidence, which is the failure mode this whole file exists to avoid.
    expect(Object.keys(PROBES).sort()).toEqual(Object.keys(HARDENED).sort());
  });

  it("the tenant-scoped targets exist as referenceable unique constraints", async () => {
    // What makes a composite reference possible at all: Postgres only lets a foreign key
    // name columns covered by a unique index. These are redundant as uniqueness claims —
    // `id` is already a primary key — and exist solely to be referenced.
    //
    // THE LIST IS NOW EMPTY, AND IT USED TO NAME `crm.notification`. This test argued that
    // its key should be KEPT although 0046 had dropped the only reference to it: "one index
    // on a growing table, and what any future composite reference into the inbox would need
    // — dropping and re-adding it would be a second migration over a large table". 0072
    // dropped it, and the argument that settled it is the DIRECTION OF TRAVEL: 0046, 0048 and
    // 0070 each detached a child from its parent so the child's record could outlive it, so a
    // NEW composite reference into the inbox would be against the grain of three migrations.
    // Weighed against that, a second index maintained on every inbox write — and an expiry
    // sweep writes thousands in one transaction — is a real cost paid for a hypothetical.
    //
    // The list stays as a list rather than being deleted, so the next unreferenced target is
    // a declared exception with a reason attached instead of a silent one. Empty is the
    // stronger assertion: every `(tenant_id, id)` unique constraint in `crm` is referenced.
    const UNREFERENCED_TARGETS: readonly string[] = [];
    const parents = [
      ...new Set([...Object.values(HARDENED).map((h) => h.parent), ...UNREFERENCED_TARGETS]),
    ].sort();
    expect(parents.length).toBeGreaterThan(5);
    const { rows } = await client.query<{ relname: string }>(
        `SELECT child.relname
           FROM pg_constraint con JOIN pg_class child ON child.oid = con.conrelid
           JOIN pg_namespace n ON n.oid = child.relnamespace
          WHERE n.nspname = 'crm' AND con.contype = 'u'
            AND (SELECT string_agg(a.attname, ',' ORDER BY k.ord)
                   FROM unnest(con.conkey) WITH ORDINALITY k(att, ord)
                   JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.att) = 'tenant_id,id'
          ORDER BY child.relname`,
    );
    expect(rows.map((r) => r.relname)).toEqual(parents);
  });

  it("no foreign key reaches outside crm, in either direction", async () => {
    // ADR-0001 Q1: the CRM is 3-degraded and holds no foreign key into the ERP, because the
    // deployed ERP keeps every record in one JSONB table. An `erp_*_id` is a CHECKed TEXT
    // domain, not a reference, and 0035 deliberately left all of them alone.
    const { rows } = await client.query<{ pair: string }>(
        `SELECT n1.nspname || '.' || s.relname || ' -> ' || n2.nspname || '.' || t.relname AS pair
           FROM pg_constraint con
           JOIN pg_class s ON s.oid = con.conrelid
           JOIN pg_class t ON t.oid = con.confrelid
           JOIN pg_namespace n1 ON n1.oid = s.relnamespace
           JOIN pg_namespace n2 ON n2.oid = t.relnamespace
          WHERE con.contype = 'f' AND (n1.nspname = 'crm') <> (n2.nspname = 'crm')`,
    );
    expect(rows.map((r) => r.pair)).toEqual([]);
  });
});
