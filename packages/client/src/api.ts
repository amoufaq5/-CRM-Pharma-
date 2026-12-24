import { z } from "zod";

/**
 * The wire contracts this client speaks, as the API declares them.
 *
 * WHY THESE ARE DECLARED AGAIN HERE. `packages/api` builds its request schemas inside
 * `buildRoutes` and depends on `pg`, so importing them would drag the server — and a
 * Postgres driver — into a browser bundle. So the client carries its own copy, with two
 * consequences accepted deliberately:
 *
 *   1. it VALIDATES WHAT IT RECEIVES rather than trusting it. A response that does not
 *      parse is a bug worth surfacing at the boundary, not three screens later as
 *      `undefined is not a function`;
 *   2. it can drift from the server. Nothing compares the two statically, so
 *      `scripts/verify-client-live.sh` drives this client's own code against a real
 *      running API — agreement proven by use, which is stronger than two files that look
 *      alike. A generated client is the real fix and is recorded as open.
 *
 * The shapes below are copied from `packages/api/src/handlers/routes.ts` at the commit
 * that added this package; the regexes are its `ERP_ID` and `ISO_DATE` verbatim, because
 * a client that accepts an id the server's CHECK constraint refuses has only moved the
 * failure to the far side of a queue.
 */

/** `crm.erp_record_id`'s domain constraint, verbatim. */
export const ErpRecordId = z.string().regex(/^[A-Za-z0-9_-]{1,200}$/, "not a valid ERP record id");
export const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");
export const Uuid = z.string().uuid();

export const VISIT_STATUSES = ["planned", "in_progress", "completed", "cancelled", "missed"] as const;
export const VISIT_TYPES = [
  "detailing",
  "follow_up",
  "sample_drop",
  "training",
  "cycle_meeting",
  "other",
] as const;
export const VISIT_OUTCOMES = ["successful", "no_access", "rescheduled", "declined"] as const;
export const PRODUCT_REACTIONS = ["positive", "neutral", "negative", "not_discussed"] as const;

export type VisitStatus = (typeof VISIT_STATUSES)[number];
export type VisitType = (typeof VISIT_TYPES)[number];

/**
 * What `POST /v1/visits` and each element of `POST /v1/sync/visits` accept.
 *
 * `id` is required and minted on the DEVICE — `crm.visit.id` has no default, and that is
 * what makes a replay idempotent: the server upserts by this id, so the same visit sent
 * twice after a dropped connection collapses into one row instead of two call reports.
 */
export const VisitBody = z.object({
  id: Uuid,
  erpAccountId: ErpRecordId,
  erpContactId: ErpRecordId.nullish(),
  visitType: z.enum(VISIT_TYPES).optional(),
  status: z.enum(VISIT_STATUSES).optional(),
  plannedFor: IsoDate.nullish(),
  occurredAt: z.string().datetime({ offset: true }).nullish(),
  durationMinutes: z.number().int().min(0).max(1440).nullish(),
  checkin: z
    .object({
      latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180),
      accuracyM: z.number().min(0).optional(),
    })
    .nullish(),
  outcome: z.enum(VISIT_OUTCOMES).nullish(),
  notes: z.string().max(10_000).nullish(),
  products: z
    .array(
      z.object({
        erpItemId: ErpRecordId,
        keyMessage: z.string().max(2000).optional(),
        reaction: z.enum(PRODUCT_REACTIONS).optional(),
      }),
    )
    .max(50)
    .optional(),
});
export type VisitBody = z.infer<typeof VisitBody>;

/**
 * The batch cap the server enforces (`z.array(VisitBody).max(200)`).
 *
 * Declared here because the client must split its own queue to respect it: a 201-row
 * batch is refused WHOLE, so an outbox that has been offline for a fortnight would never
 * drain if it sent everything it had.
 */
export const SYNC_BATCH_MAX = 200;

export const Me = z.object({
  repProfileId: Uuid,
  displayName: z.string(),
  erpEmployeeId: z.string().nullable(),
  territories: z.array(Uuid),
  accountCount: z.number().int(),
});
export type Me = z.infer<typeof Me>;

export const Account = z.object({
  erp_account_id: z.string(),
  // LEFT JOINed against the snapshot, so every label can be null: an account assigned
  // before the snapshot caught up appears unlabelled rather than vanishing, and the UI
  // has to render that rather than assume a name.
  name: z.string().nullable(),
  status: z.string().nullable(),
  country: z.string().nullable(),
  synced_from: z.string().nullable(),
});
export type Account = z.infer<typeof Account>;

export const AccountList = z.object({ data: z.array(Account) });

export const Visit = z
  .object({
    id: Uuid,
    erp_account_id: z.string(),
    status: z.enum(VISIT_STATUSES),
    visit_type: z.string(),
    occurred_at: z.string().nullable(),
    planned_for: z.string().nullable(),
    outcome: z.string().nullable(),
  })
  .passthrough();
export type Visit = z.infer<typeof Visit>;

export const VisitResponse = z.object({ visit: Visit, products: z.array(z.unknown()) });
export const VisitList = z.object({ data: z.array(Visit) });

/** One row's verdict from `POST /v1/sync/visits`. */
export const SyncRowResult = z.object({
  id: z.string(),
  ok: z.boolean(),
  /** The problem KIND, not the full type URL — the server sends `problem.kind` here. */
  type: z.string().optional(),
  error: z.string().optional(),
  /**
   * `/v1/sync/places` only: a queued pharmacy refused as a duplicate of one already in the
   * register, when that match is unambiguous and the rep may link it (docs/ADR-0022). The device
   * re-points the links it queued with the refused pharmacy at this one.
   */
  duplicateOf: z.string().uuid().optional(),
});
export type SyncRowResult = z.infer<typeof SyncRowResult>;

export const SyncResponse = z.object({
  accepted: z.number().int(),
  rejected: z.number().int(),
  results: z.array(SyncRowResult),
});
export type SyncResponse = z.infer<typeof SyncResponse>;

/** RFC 9457, the API's one error shape. */
export const Problem = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string().optional(),
});
export type Problem = z.infer<typeof Problem>;

export const PROBLEM_BASE = "https://crm.pharma/errors";

/**
 * The kind out of a problem `type` URL.
 *
 * The API sends `https://crm.pharma/errors/<kind-with-dashes>`; the per-row `type` in a
 * sync response sends the kind directly. Both reach `classifyRowOutcome`, so this
 * normalises the URL form into the other and returns the tail of an unrecognised type
 * rather than null — an unknown kind must still be classifiable, and defaulting it to
 * "retry forever" or "drop" are both worse than naming it.
 */
export function problemKind(type: string): string {
  const tail = type.startsWith(`${PROBLEM_BASE}/`) ? type.slice(PROBLEM_BASE.length + 1) : type;
  return tail.replaceAll("-", "_");
}

// ---- samples --------------------------------------------------------------

/**
 * A quantity on the wire, as the server's `numeric(16,3)` columns accept it.
 *
 * Named once here because three bodies now carry one, and the rule is not obvious: it is
 * TEXT, not a number, because a float cannot represent 0.1 and a third decimal place of a
 * drug sample is not a rounding detail.
 */
/**
 * The serials of a controlled lot's units (0083) — the server's own pattern.
 *
 * A controlled lot is counted one unit at a time, so every movement of one names the units
 * it moves, and the server refuses a movement whose serials do not number its quantity.
 */
export const SERIAL_PATTERN = /^[A-Za-z0-9._/-]{1,64}$/;
export const Serials = z.array(z.string().regex(SERIAL_PATTERN, "not a valid serial")).min(1).max(500);

export const DecimalQuantity = z
  .string()
  .regex(/^\d{1,13}(\.\d{1,3})?$/, "expected a decimal quantity");

/**
 * What `POST /v1/samples/disbursements` and each element of `POST /v1/sync/disbursements`
 * accept — the act at the centre of a pharma field visit, and the one with legal weight.
 *
 * `signatureSha256` IS THE DESIGN, and it shapes everything the client does here. The
 * ledger row commits to the digest of bytes the device captured; the bytes themselves go
 * up separately, to a route that 404s until this row exists. So a disbursement recorded
 * at a clinic desk with no signal is TWO queued things in a fixed order, and the second
 * cannot be sent until the first has been accepted. That is why the outbox grew
 * dependencies.
 *
 * `quantity` is a string here rather than a number, and deliberately: the column is
 * `numeric(16,3)` and a float cannot represent 0.1. The server accepts either; sending
 * the decimal as text is the only form that cannot lose a third decimal place on the way.
 */
export const DisbursementBody = z.object({
  id: Uuid,
  lotId: Uuid,
  quantity: DecimalQuantity,
  occurredAt: z.string().datetime(),
  erpAccountId: ErpRecordId,
  erpContactId: ErpRecordId.nullish(),
  recipientName: z.string().min(1).max(200),
  signatureSha256: z.string().regex(/^[0-9a-f]{64}$/, "expected a lowercase sha256 hex digest"),
  visitId: Uuid.nullish(),
  /** The units handed over, for a controlled lot (0083): one serial per unit, `quantity` of them. */
  serials: Serials.optional(),
});
export type DisbursementBody = z.infer<typeof DisbursementBody>;

export const ATTACHMENT_CONTENT_TYPES = ["image/png", "image/jpeg", "application/pdf"] as const;

/** `MAX_ATTACHMENT_BYTES` in @crm/storage, which the API enforces. 512 KiB. */
export const MAX_ATTACHMENT_BYTES = 524_288;
export const MAX_ATTACHMENT_BASE64_CHARS = 4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3);

/**
 * The signature itself, for `POST /v1/samples/disbursements/:id/signature`.
 *
 * There is no `sha256` field and that is the server's choice, not an omission: it computes
 * the digest from the bytes it received and compares it to what the ledger committed. A
 * client that sent its own digest would be asserting the thing under test.
 */
export const SignatureBody = z.object({
  id: Uuid,
  contentType: z.enum(ATTACHMENT_CONTENT_TYPES),
  contentBase64: z.string().min(1).max(MAX_ATTACHMENT_BASE64_CHARS),
});
export type SignatureBody = z.infer<typeof SignatureBody>;

/** A row of `GET /v1/samples/holdings`: what this rep is carrying. */
export const Holding = z.object({
  rep_profile_id: Uuid,
  lot_id: Uuid,
  erp_item_id: z.string(),
  lot_number: z.string(),
  expiry_date: z.string().nullable(),
  material_kind: z.string(),
  // Text, because the column is numeric(16,3) and JSON numbers are doubles. Parsing it
  // into a float to show it would reintroduce exactly the error the column type avoids.
  quantity_on_hand: z.string(),
  quantity_in_transit: z.string(),
  /**
   * The ERP warehouse this rep last received this lot from, or null.
   *
   * Optional on the way in, because a cache written by an earlier build has none and a
   * device that threw on an older record would lose a rep's queue on an upgrade. Null and
   * absent mean the same thing here — there is nowhere to return this material to.
   */
  last_received_from: z.string().nullish(),
  /**
   * A controlled lot (0083): counted unit by unit, so a hand-over has to name the serials.
   * Optional because a cache written before this field existed has none, and absent reads as
   * "not controlled" only for the screen's choice of form — the server decides either way.
   */
  controlled: z.boolean().optional(),
});
export type Holding = z.infer<typeof Holding>;

export const HoldingList = z.object({ data: z.array(Holding) });

export const Disbursement = z
  .object({ id: Uuid, lot_id: Uuid, quantity: z.string(), signature_sha256: z.string() })
  .passthrough();

// ---- transfers ------------------------------------------------------------

/**
 * What `POST /v1/samples/transfers` accepts: material leaving this rep for another.
 *
 * `toRepProfileId` is the only field naming a person, and the server supplies the sender
 * from the token — so a device cannot transfer somebody else's stock even by asking.
 *
 * A transfer is NOT the end of the story on either device. It moves the quantity out of
 * `quantity_on_hand` and into `quantity_in_transit`, where it stays until the receiver
 * accepts it or the sender recalls it. Both of those are separate movements, which is why
 * this client has three transfer-shaped outbox kinds rather than one.
 */
export const TransferBody = z.object({
  id: Uuid,
  lotId: Uuid,
  quantity: DecimalQuantity,
  occurredAt: z.string().datetime(),
  toRepProfileId: Uuid,
  serials: Serials.optional(),
});
export type TransferBody = z.infer<typeof TransferBody>;

/**
 * What `POST /v1/samples/transfers/:id/accept` accepts — and what it deliberately does not.
 *
 * No lot and no quantity: both are read off the transfer by the server, because an
 * acceptance that disagreed with what was sent would not be an acceptance. The route's own
 * comment says it removes the chance to try, and this body is the shape of that decision.
 */
export const AcceptBody = z.object({ id: Uuid, occurredAt: z.string().datetime() });
export type AcceptBody = z.infer<typeof AcceptBody>;

/** What `POST /v1/samples/transfers/:id/recall` accepts: the sender taking it back. */
export const RecallBody = z.object({
  id: Uuid,
  occurredAt: z.string().datetime(),
  reason: z.string().max(500).nullish(),
});
export type RecallBody = z.infer<typeof RecallBody>;

/** A row of `GET /v1/samples/transfer-peers`: somebody a transfer can be addressed to. */
export const TransferPeer = z.object({
  rep_profile_id: Uuid,
  display_name: z.string(),
  employee_number: z.string(),
});
export type TransferPeer = z.infer<typeof TransferPeer>;

export const TransferPeerList = z.object({ data: z.array(TransferPeer) });

/**
 * A row of `GET /v1/samples/transfers/incoming`: material on its way TO this rep.
 *
 * `occurred_at` is a string because that is what JSON carries; it is not parsed into a
 * `Date` here, since the only thing the screen does with it is show it and the only thing
 * the server does with it is order by it.
 */
export const IncomingTransfer = z.object({
  transaction_id: Uuid,
  lot_id: Uuid,
  lot_number: z.string(),
  erp_item_id: z.string(),
  expiry_date: z.string().nullable(),
  quantity: z.string(),
  sent_by: Uuid,
  sent_by_name: z.string(),
  occurred_at: z.string(),
  days_in_transit: z.number().int(),
});
export type IncomingTransfer = z.infer<typeof IncomingTransfer>;

export const IncomingTransferList = z.object({ data: z.array(IncomingTransfer) });

/**
 * A row of `GET /v1/samples/transfers/recallable`: material this rep sent that nobody has
 * taken yet. The mirror of the row above, and the two are separate lists because only one
 * side can act on each.
 */
export const RecallableTransfer = z.object({
  transaction_id: Uuid,
  lot_id: Uuid,
  lot_number: z.string(),
  erp_item_id: z.string(),
  expiry_date: z.string().nullable(),
  quantity: z.string(),
  sent_to: Uuid,
  sent_to_name: z.string(),
  occurred_at: z.string(),
  days_in_transit: z.number().int(),
});
export type RecallableTransfer = z.infer<typeof RecallableTransfer>;

export const RecallableTransferList = z.object({ data: z.array(RecallableTransfer) });

// ---- counts ---------------------------------------------------------------

/**
 * What `POST /v1/samples/counts` accepts: the count DOCUMENT, opened before its lines.
 *
 * `id` is required here, unlike on the server, where it is optional for a caller that has
 * a network. A device has to mint it: `POST /v1/samples/counts/:id/lines` needs the id in
 * its path, and a count is the one custody document whose whole purpose is to happen where
 * the stock is — a car park, a clinic corridor — rather than where the signal is. Sending
 * the same open twice opens one count: the server reads the existing row back (0056).
 *
 * `countedAt` is when the counting happened, not when it synced, and it is the clock the
 * resulting adjustments are dated with.
 */
export const CountBody = z.object({
  id: Uuid,
  countedAt: z.string().datetime(),
  note: z.string().max(2000).nullish(),
});
export type CountBody = z.infer<typeof CountBody>;

/**
 * One counted lot, for `POST /v1/samples/counts/:id/lines`.
 *
 * No id of its own, and that is the server's shape rather than an omission: a line's
 * identity is `(count_id, lot_id)`, which is a UNIQUE constraint and an upsert — so
 * counting a lot twice replaces the figure instead of adding a second line. This client
 * keys its queue the same way for the same reason.
 *
 * `deviceExpectedQuantity` is what the screen was showing when the rep counted. It is kept
 * BESIDE the server's own snapshot, never over it (0056): a count taken offline snapshots
 * a balance that is hours stale by the time the line arrives, and a client able to
 * overwrite the server's figure could make any variance disappear from review while the
 * ledger still wrote the adjustment.
 */
export const CountLineBody = z.object({
  lotId: Uuid,
  countedQuantity: DecimalQuantity,
  deviceExpectedQuantity: DecimalQuantity.nullish(),
});
export type CountLineBody = z.infer<typeof CountLineBody>;

/** A row of `GET /v1/samples/counts`. */
export const Count = z
  .object({
    id: Uuid,
    rep_profile_id: Uuid,
    counted_by: Uuid,
    // `awaiting_approval` since 0180 (docs/ADR-0018): a difference waiting for a manager.
    status: z.enum(["open", "awaiting_approval", "committed", "cancelled"]),
    counted_at: z.string(),
    committed_at: z.string().nullable(),
    note: z.string().nullable(),
  })
  .passthrough();
export type Count = z.infer<typeof Count>;

export const CountList = z.object({ data: z.array(Count) });

/**
 * What `POST /v1/samples/counts/:id/commit` answers: the finding, as a number — and, since 0180
 * (docs/ADR-0018), whether it was applied or is waiting for a manager. The two later fields are
 * optional so a reply from a server that predates them still parses.
 */
export const CommitResult = z.object({
  adjustments: z.number().int(),
  status: z.enum(["committed", "awaiting_approval"]).optional(),
  adjustmentId: Uuid.nullable().optional(),
});

// ---- getting material out of custody --------------------------------------

export const WRITE_OFF_KINDS = ["destruction", "expiry_writeoff"] as const;
export type WriteOffKind = (typeof WRITE_OFF_KINDS)[number];

/**
 * What `POST /v1/samples/write-offs` accepts: material leaving custody for good.
 *
 * TWO KINDS, KEPT APART ON PURPOSE, as the route's own comment says: `destruction` says it
 * was destroyed, `expiry_writeoff` says it stopped being counted. A reader who needs to
 * tell those apart can, and nothing in this client collapses them into one word.
 *
 * `reason` is REQUIRED by the server (`length BETWEEN 1 AND 500`), and this is the one
 * write in the whole client where that is true of a free-text field. It is the only record
 * of why regulated material no longer exists, so a device that let it through empty would
 * be queueing a row the server must refuse — hours later, from inside a queue.
 *
 * `occurredAt` is when the material actually went, which for a write-off recorded in a car
 * park is not when it syncs. It is also the date the expiry sweep now records the
 * obligation as resolved on (0057), so it is the difference between a disposal logged as
 * early and the same disposal logged as overdue.
 */
export const WriteOffBody = z.object({
  id: Uuid,
  lotId: Uuid,
  quantity: DecimalQuantity,
  occurredAt: z.string().datetime(),
  kind: z.enum(WRITE_OFF_KINDS),
  reason: z.string().min(1).max(500),
  serials: Serials.optional(),
  /** Required by the server to destroy a controlled unit: a second person saw it go (0083). */
  witnessRepProfileId: Uuid.optional(),
});
export type WriteOffBody = z.infer<typeof WriteOffBody>;

/**
 * A row of `GET /v1/samples/obligations`: material this rep must get rid of, and by when.
 *
 * `days_overdue` is positive once past the deadline and negative while there is still time,
 * so one number sorts and reads for both — and `status` is the server's own word for it.
 *
 * `quantity_on_hand` comes from the holding rather than from the obligation, which makes a
 * zero here meaningful: the material is gone and the obligation is simply waiting for the
 * nightly sweep to confirm it. The screen says that rather than showing a deadline for
 * something already dealt with.
 */
export const Obligation = z
  .object({
    id: Uuid,
    rep_profile_id: Uuid,
    lot_id: Uuid,
    erp_item_id: z.string(),
    lot_number: z.string(),
    material_kind: z.string(),
    expired_on: z.string(),
    discovered_on: z.string(),
    due_by: z.string(),
    days_overdue: z.number().int(),
    status: z.enum(["open", "overdue"]),
    quantity_on_hand: z.string(),
  })
  .passthrough();
export type Obligation = z.infer<typeof Obligation>;

export const ObligationList = z.object({ data: z.array(Obligation) });

/**
 * `GET /v1/me/roles`: the administrative roles the caller holds, so a device can decide
 * which screens to show.
 *
 * The route has existed since 0023 with that sentence in its own comment and no consumer.
 * `.catch([])` rather than a required field: a server older than the route answers 404 and
 * the reader keeps an empty set, which is the right default for an administrative screen —
 * a device that guessed yes would offer a form every write would refuse.
 */
export const MyRoles = z.object({ roles: z.array(z.string()).catch([]) });
export type MyRoles = z.infer<typeof MyRoles>;

/**
 * `GET /v1/samples/disposal-policy`: the deadline a rep is held to, and who set it.
 *
 * The provenance is as load-bearing as the numbers. "Thirty days" is not an answer to "what
 * am I held to" without who decided, when, and on what grounds — and all four are null for a
 * tenant that has never changed anything, which is a fact rather than missing data: the
 * policy is the shipped default and nobody set it.
 */
export const DisposalPolicy = z
  .object({
    grace_days: z.number().int(),
    auto_writeoff_promo: z.boolean(),
    changed_at: z.string().nullish(),
    changed_by: Uuid.nullish(),
    changed_by_name: z.string().nullish(),
    reason: z.string().nullish(),
  })
  .passthrough();
export type DisposalPolicy = z.infer<typeof DisposalPolicy>;

/** A row of `GET /v1/samples/disposal-policy/history`: one change, with both halves. */
export const PolicyChange = z
  .object({
    id: Uuid,
    changed_at: z.string(),
    changed_by: Uuid,
    changed_by_name: z.string(),
    reason: z.string(),
    grace_days_from: z.number().int(),
    grace_days_to: z.number().int(),
    auto_writeoff_promo_from: z.boolean(),
    auto_writeoff_promo_to: z.boolean(),
  })
  .passthrough();
export type PolicyChange = z.infer<typeof PolicyChange>;

export const PolicyChangeList = z.object({ data: z.array(PolicyChange) });

/**
 * A row of `GET /v1/admin/config-changes`: one attributed change to tenant configuration.
 *
 * GENERIC where `PolicyChange` above is typed, and the difference is the whole of migration
 * 0061's design note. That log has `grace_days_from`/`grace_days_to` because a SCREEN draws
 * "30 → 7 day(s)" out of it, and a jsonb dig would be a worse contract for a device to depend
 * on. This one records whichever tables are under `crm.require_config_attribution` — today the
 * notification policy and the expense account map, tomorrow more — so the only honest shape is
 * "here is what moved, and here are both documents".
 *
 * `changed_columns` is therefore the field a reader uses and `before`/`after` are looked up
 * THROUGH it, never enumerated: a client that iterated the documents would print every column
 * the table happens to have, including the ones nobody touched.
 *
 * `row_key` is loose for the same reason — `crm.notification_policy` keys on `tenant_id` alone
 * and `crm.expense_account_map` on `(tenant_id, crm_category)`.
 */
export const ConfigChange = z
  .object({
    id: Uuid,
    table_name: z.string(),
    row_key: z.record(z.unknown()),
    action: z.enum(["created", "amended"]),
    changed_at: z.string(),
    changed_by: Uuid,
    changed_by_name: z.string(),
    reason: z.string(),
    changed_columns: z.array(z.string()),
    // Null on a creation, which `action` also says. Both are carried because the server
    // carries both, and a client inferring one from the other would be a second opinion.
    before: z.record(z.unknown()).nullish(),
    after: z.record(z.unknown()),
  })
  .passthrough();
export type ConfigChange = z.infer<typeof ConfigChange>;

export const ConfigChangeList = z.object({ data: z.array(ConfigChange) });

/**
 * A row of `GET /v1/admin/four-eyes`: a change one person asked for and cannot make alone.
 *
 * `four_eyes_columns` is the subset of `changes` that is the REASON this needs two people;
 * `changes` is the whole intended change, because that is what an approver has to see. A
 * screen that showed only the four-eyed column would hide the rest of what it is agreeing to —
 * a re-pointing carries the cost centre alongside the account code, and the upsert replaces it.
 *
 * `eligible_deciders` is carried because ZERO is the answer that needs saying: a tenant with
 * one compliance officer cannot arm the unattended write-off job, and an officer staring at a
 * proposal that will never move deserves to be told why rather than left to infer it.
 */
/** One figure on a proposal's row that moved after the proposal was made (0250). */
export const ProposalDrift = z.object({ atProposal: z.unknown(), now: z.unknown(), proposed: z.unknown() }).passthrough();
export type ProposalDrift = z.infer<typeof ProposalDrift>;

export const ConfigProposal = z
  .object({
    id: Uuid,
    table_name: z.string(),
    row_key: z.record(z.unknown()),
    changes: z.record(z.unknown()),
    four_eyes_columns: z.array(z.string()),
    role: z.enum(["administrator", "compliance", "sales_operations"]),
    proposed_by: Uuid,
    proposed_by_name: z.string(),
    proposed_at: z.string(),
    proposed_reason: z.string(),
    decision: z.enum(["approved", "rejected", "withdrawn"]).nullish(),
    decided_by: Uuid.nullish(),
    decided_by_name: z.string().nullish(),
    decided_at: z.string().nullish(),
    decided_reason: z.string().nullish(),
    applied_at: z.string().nullish(),
    eligible_deciders: z.number().int(),
    /**
     * When it should have been decided by, and whether it has been (0064).
     *
     * `overdue` is the SERVER's answer, computed against the server's clock, and the device
     * renders it rather than deciding it — a phone with a wrong clock disagreeing with the
     * sweep about which requests are late would put a red flag on one screen and not another.
     * The date is carried too, because "overdue" without "since when" is a scolding.
     */
    decide_by: z.string(),
    overdue: z.boolean(),
    /**
     * What moved on the proposal's row since it was made and approving would overwrite (0250,
     * docs/ADR-0025): column -> {atProposal, now, proposed}. Absent from an older server, `{}`
     * when nothing moved, null once decided. Approving needs `confirmChangedSince` naming every
     * `now` value shown.
     */
    drift: z.record(ProposalDrift).nullish(),
    confirmed_drift: z.record(ProposalDrift).nullish(),
    /** Everybody who could decide is recorded as away right now; they still may (0250). */
    deciders_away: z.boolean().nullish(),
  })
  .passthrough();
export type ConfigProposal = z.infer<typeof ConfigProposal>;

export const ConfigProposalList = z.object({ data: z.array(ConfigProposal) });

/**
 * What the three decision routes accept.
 *
 * A reason, and nothing else. The DECIDER's own sentence rather than the proposer's, because
 * "we needed this" and "I agree, and here is what I checked" are different statements and the
 * record keeps both. Ten characters is the column's own floor, as everywhere else in this
 * lineage; the actor comes from the token, never from the body.
 */
export const DecisionBody = z.object({
  reason: z.string().min(10).max(1000),
  /** On an approval only: the values in force now that the approver confirms overwriting (0250). */
  confirmChangedSince: z.record(z.unknown()).optional(),
});
export type DecisionBody = z.infer<typeof DecisionBody>;

/**
 * What `PUT /v1/admin/samples/disposal-policy` accepts.
 *
 * THE REASON IS NOT OPTIONAL, and the ten-character floor is the column's own CHECK rather
 * than a UI preference: this is the authority a regulated deadline is set under, and 0023's
 * header named "no record of who changed what" as the debt it was clearing. The author is
 * NOT in the body — the server takes it from the token, like every other attributed write —
 * so a device cannot file one officer's decision under another's name.
 */
export const PolicyBody = z
  .object({
    graceDays: z.number().int().min(0).max(365).optional(),
    autoWriteoffPromo: z.boolean().optional(),
    reason: z.string().min(10).max(1000),
  })
  .refine((v) => v.graceDays !== undefined || v.autoWriteoffPromo !== undefined, {
    message: "supply a grace period, the promo switch, or both",
  });
export type PolicyBody = z.infer<typeof PolicyBody>;

/**
 * A row of `GET /v1/samples/warehouses`: a depot a return can be addressed to.
 *
 * The list that makes a return possible for material this rep never received from a depot
 * — stock handed over by a colleague, which before this had no destination a device could
 * name and could only be written off. `erp_warehouse_id` is the opaque ERP id the movement
 * is posted against; `code` is what a rep recognises and what the picker shows.
 *
 * `status` is carried although the route returns only active depots: the list and the write
 * enforce the same rule, and a client that showed a status it had not been told would be
 * inventing one. Passthrough, like every other read schema here, so a server that adds a
 * column does not break a device.
 */
export const Warehouse = z
  .object({
    erp_warehouse_id: ErpRecordId,
    code: z.string(),
    name: z.string(),
    warehouse_type: z.string().nullish(),
    city: z.string().nullish(),
    country: z.string().nullish(),
    status: z.string().nullish(),
  })
  .passthrough();
export type Warehouse = z.infer<typeof Warehouse>;

export const WarehouseList = z.object({ data: z.array(Warehouse) });

/**
 * What `POST /v1/samples/returns` accepts: material going back into ERP stock.
 *
 * THE FIRST WRITE IN THIS CLIENT THAT THE ERP MUST HEAR ABOUT. Everything else a rep
 * records is CRM-only — a visit, a disbursement, a transfer between reps, a count, a
 * write-off — because the material had already left the warehouse and the ERP's balance was
 * already right. A return puts it back, so the route mirrors it as a `receipt` on the ERP
 * side, and the mirror can fail independently of the movement being recorded: the route
 * answers 201 either way, deliberately, because the CRM ledger IS correct and a 4xx would
 * tell the rep their return was not written when it was.
 *
 * Which is why this client reads `GET /v1/erp-writes/failed` after a drain. A return the
 * ERP never hears about leaves a warehouse short in its own books, with nothing on this
 * device saying so.
 *
 * `erpWarehouseId` IS NOW A CHOICE, and a checked one. It used to be the warehouse the
 * material came from and nothing else — off the holding's `last_received_from` — because
 * the CRM modelled no warehouses, so the only id a device could name without inventing one
 * was a depot that had demonstrably sent this lot here. The consequence was that stock
 * received from a COLLEAGUE could not be returned at all: no receipt, no destination, and
 * the only exit was a write-off of material a depot could have put back on a shelf.
 *
 * `GET /v1/samples/warehouses` closes that (0058). The device offers the list, defaults to
 * `last_received_from` when the lot has one, and the server checks the id against the same
 * list — so a depot that does not exist is refused at the point of entry rather than by the
 * ERP hours later from inside the relay queue.
 */
export const ReturnBody = z.object({
  id: Uuid,
  lotId: Uuid,
  quantity: DecimalQuantity,
  occurredAt: z.string().datetime(),
  erpWarehouseId: ErpRecordId,
  reason: z.string().max(500).nullish(),
  serials: Serials.optional(),
});
export type ReturnBody = z.infer<typeof ReturnBody>;

/**
 * A row of `GET /v1/erp-writes/failed`: something this rep recorded that the ERP will never
 * hear about unless somebody retries it.
 *
 * Named for what it means rather than for the table behind it, which is the route's own
 * choice: a rep does not know what an outbox is, they know they recorded something and it
 * did not arrive.
 */
export const FailedErpWrite = z
  .object({
    id: Uuid,
    entity: z.string(),
    operation: z.string(),
    source_table: z.string(),
    attempts: z.number().int(),
    revive_count: z.number().int(),
    dead_at: z.string().nullable(),
    dead_reason: z.string().nullable(),
    /**
     * The ERP's structured refusal, when it sent one (docs/ADR-0009). For `stock_insufficient`,
     * `{shortfall: StockShortfall}`; read with `shortfallOf`. Optional, so a server from before
     * 0105 still parses.
     */
    dead_facts: z.record(z.unknown()).nullish(),
  })
  .passthrough();
export type FailedErpWrite = z.infer<typeof FailedErpWrite>;

/**
 * What the ERP said was short when it refused a stock movement (its ADR-0522's
 * `stock_insufficient.shortfall`): which item, which warehouse, how much was there and how much
 * the movement took, and the lot when the movement named one. Quantities are decimal text.
 */
export const StockShortfall = z
  .object({
    itemId: z.string(),
    sku: z.string().nullable(),
    warehouseId: z.string(),
    warehouseCode: z.string().nullable(),
    available: z.string(),
    requested: z.string(),
    lotNumber: z.string().nullable(),
  })
  .passthrough();
export type StockShortfall = z.infer<typeof StockShortfall>;

/** The shortfall in a failed write's facts, or null when there is none or it does not parse. */
export function shortfallOf(facts: unknown): StockShortfall | null {
  if (typeof facts !== "object" || facts === null) return null;
  const parsed = StockShortfall.safeParse((facts as Record<string, unknown>)["shortfall"]);
  return parsed.success ? parsed.data : null;
}

export const FailedErpWriteList = z.object({ data: z.array(FailedErpWrite) });

/** What a retry answers: queued, and how many times it has been asked for. */
export const RetryResult = z.object({ id: Uuid, queued: z.boolean(), reviveCount: z.number().int() });

/**
 * `GET /v1/admin/notify-addresses`: who this tenant could email, and who it could not (0065).
 *
 * `suggestion` is `crm.rep_profile.work_email_hint`, which 0003 declares a RECONCILIATION HINT
 * that must never be load-bearing — the ERP reconciler writes it from whatever the Employee
 * record happens to say. It arrives under a name that cannot be mistaken for a destination,
 * for an administrator to confirm or replace, and nothing in this system ever sends to it.
 *
 * `endpoints` is the count of enabled endpoints on the `email_recipient` channel, and it is
 * what tells a reader whether the list matters at all: a tenant with none has no gap, because
 * nothing would have mailed any of these people either way.
 */
export const NotifyAddressGap = z
  .object({
    rep_profile_id: Uuid,
    display_name: z.string(),
    employee_number: z.string(),
    status: z.string(),
    address: z.string().nullish(),
    suggestion: z.string().nullish(),
  })
  .passthrough();
export type NotifyAddressGap = z.infer<typeof NotifyAddressGap>;

export const NotifyAddressCoverage = z
  .object({
    endpoints: z.number().int(),
    reps: z.number().int(),
    addressed: z.number().int(),
    missing: z.array(NotifyAddressGap),
    summary: z.string(),
  })
  .passthrough();
export type NotifyAddressCoverage = z.infer<typeof NotifyAddressCoverage>;

/**
 * `GET /v1/me/notify-address`: where MY signals go, or that they go nowhere.
 *
 * A null address is the answer a rep most needs, and it covers both "never set" and
 * "withdrawn" — neither is somewhere mail can go, so the screen says the same thing about
 * both.
 */
export const MyNotifyAddress = z
  .object({
    repProfileId: Uuid,
    address: z.string().nullish(),
    updatedAt: z.string().nullish(),
  })
  .passthrough();
export type MyNotifyAddress = z.infer<typeof MyNotifyAddress>;

// ---- custody that starts in the ERP (0082–0084) ------------------------------------

/**
 * Where an ERP issue stands, in the server's words (0082).
 *
 * A rep cannot receive stock by saying so. The warehouse issues it in the ERP, the CRM finds
 * the issue on its poll, and the rep CONFIRMS what arrived — or reports what did not.
 *
 *   - `awaiting_lot`     the ERP movement carried no lot the CRM could read, so a manager has
 *                        to name it before anybody can confirm it;
 *   - `awaiting_receipt` the rep's to confirm or dispute;
 *   - `received`         confirmed: the receipt is in the custody ledger;
 *   - `disputed`         the rep reported a difference; nothing is in the ledger until a
 *                        manager resolves it;
 *   - `resolved`         a manager decided, and the ledger carries whatever was decided.
 */
export const ISSUE_STATUSES = ["awaiting_lot", "awaiting_receipt", "received", "disputed", "resolved"] as const;
export type IssueStatus = (typeof ISSUE_STATUSES)[number];

export const DISCREPANCY_KINDS = ["short", "damaged", "wrong_lot", "wrong_expiry", "wrong_serials"] as const;
export type DiscrepancyKind = (typeof DISCREPANCY_KINDS)[number];

export const ISSUE_RESOLUTIONS = ["accept_reported", "confirm_issued", "nothing_received"] as const;
export type IssueResolution = (typeof ISSUE_RESOLUTIONS)[number];

/** A row of `GET /v1/samples/issues` and `GET /v1/team/samples/issues`. */
export const SampleIssue = z
  .object({
    id: Uuid,
    rep_profile_id: Uuid,
    rep_name: z.string(),
    erp_item_id: z.string(),
    quantity: z.string(),
    issued_at: z.string(),
    source_erp_warehouse_id: z.string().nullable(),
    erp_reference: z.string().nullable(),
    lot_number: z.string().nullable(),
    expiry_date: z.string().nullable(),
    lot_id: Uuid.nullable(),
    controlled: z.boolean(),
    material_kind: z.string().nullish(),
    status: z.enum(ISSUE_STATUSES),
    confirmed_at: z.string().nullable(),
    discrepancy_kind: z.enum(DISCREPANCY_KINDS).nullable(),
    discrepancy_received_quantity: z.string().nullable(),
    observed_lot_number: z.string().nullable(),
    observed_expiry_date: z.string().nullable(),
    discrepancy_note: z.string().nullable(),
    disputed_at: z.string().nullable(),
    resolution: z.enum(ISSUE_RESOLUTIONS).nullable(),
    resolved_quantity: z.string().nullable(),
    resolution_note: z.string().nullable(),
    resolved_at: z.string().nullable(),
    /**
     * The serials the warehouse issued (the ERP's `serial_numbers`, docs/ADR-0009). When present,
     * the rep confirms these units rather than typing serials. Optional so an older server parses.
     */
    issued_serials: z.array(z.string()).nullish(),
    /** On a `wrong_serials` report: the serials that arrived instead. */
    observed_serials: z.array(z.string()).nullish(),
    /** `movement` (the ERP said), `reason` (the legacy text convention) or `manager`. */
    lot_source: z.enum(["movement", "reason", "manager"]).nullish(),
    /** How the depot was found: the ERP's link (`link`) or the legacy reference match. */
    source_pairing: z.enum(["link", "reference"]).nullish(),
    /** The item's ERP tracking: `none`, `lot` or `serial`. */
    erp_tracking: z.string().nullish(),
  })
  .passthrough();
export type SampleIssue = z.infer<typeof SampleIssue>;

export const SampleIssueList = z.object({ data: z.array(SampleIssue) });

/**
 * What `POST /v1/samples/issues/:id/confirm` accepts: "it arrived, all of it".
 *
 * No lot and no quantity — both are the ISSUE's, read by the server, because a confirmation
 * that disagreed with the issue would be a discrepancy and has its own route. `serials` is
 * for a controlled lot whose issue named none, whose units the rep reads off the packs; when the
 * warehouse issued serials (`issued_serials`) they are omitted and the server confirms those
 * units — or, if sent, they must be the same set (docs/ADR-0009).
 */
export const IssueConfirmBody = z.object({
  id: Uuid,
  occurredAt: z.string().datetime(),
  serials: Serials.optional(),
});
export type IssueConfirmBody = z.infer<typeof IssueConfirmBody>;

/**
 * What `POST /v1/samples/issues/:id/discrepancy` accepts: "this is not what came".
 *
 * Writes NOTHING to the custody ledger. A rep who reports a short delivery holds none of it
 * until a manager resolves the report, which is the owner's rule: a rep does not decide what
 * they hold.
 */
export const IssueDiscrepancyBody = z
  .object({
    id: Uuid,
    kind: z.enum(DISCREPANCY_KINDS),
    receivedQuantity: DecimalQuantity,
    observedLotNumber: z.string().regex(SERIAL_PATTERN).nullish(),
    observedExpiryDate: IsoDate.nullish(),
    /** On `wrong_serials`: every serial that arrived, one per unit received. */
    observedSerials: Serials.nullish(),
    note: z.string().trim().min(1).max(500),
    occurredAt: z.string().datetime(),
  })
  .refine((b) => b.kind !== "wrong_lot" || (b.observedLotNumber ?? null) !== null, {
    message: "say which lot arrived",
    path: ["observedLotNumber"],
  })
  .refine((b) => b.kind !== "wrong_expiry" || (b.observedExpiryDate ?? null) !== null, {
    message: "say which expiry the packs carry",
    path: ["observedExpiryDate"],
  })
  .refine((b) => b.kind !== "wrong_serials" || (b.observedSerials ?? null) !== null, {
    message: "name the serials that arrived",
    path: ["observedSerials"],
  });
export type IssueDiscrepancyBody = z.infer<typeof IssueDiscrepancyBody>;

/** A manager naming the lot of an issue the ERP sent without one. */
export const IssueLotBody = z.object({
  lotNumber: z.string().regex(SERIAL_PATTERN),
  expiryDate: IsoDate,
  materialKind: z.enum(["drug_sample", "promo_material"]),
  controlled: z.boolean(),
});
export type IssueLotBody = z.infer<typeof IssueLotBody>;

/** A manager settling a disputed issue. */
export const IssueResolveBody = z.object({
  id: Uuid,
  resolution: z.enum(ISSUE_RESOLUTIONS),
  note: z.string().trim().min(1).max(500),
  occurredAt: z.string().datetime(),
  serials: Serials.optional(),
});
export type IssueResolveBody = z.infer<typeof IssueResolveBody>;

/** A row of a custody ledger: `GET /v1/samples/ledger` and `GET /v1/team/samples/ledger`. */
export const LedgerEntry = z
  .object({
    id: Uuid,
    lot_id: Uuid,
    rep_profile_id: Uuid,
    kind: z.string(),
    quantity: z.string(),
    erp_account_id: z.string().nullable(),
    recipient_name: z.string().nullable(),
    signature_sha256: z.string().nullable(),
    erp_warehouse_id: z.string().nullable(),
    counterparty_rep_profile_id: Uuid.nullable(),
    transfer_of: Uuid.nullable(),
    reason: z.string().nullable(),
    issue_id: Uuid.nullable().optional(),
    declared_by: Uuid.nullable().optional(),
    occurred_at: z.string(),
    recorded_at: z.string(),
    // Read by the server so a lot handed out in full, or a colleague this device has never
    // listed, is still named. Optional: a server a build behind sends neither.
    lot_number: z.string().optional(),
    erp_item_id: z.string().optional(),
    rep_name: z.string().optional(),
    counterparty_name: z.string().nullable().optional(),
  })
  .passthrough();
export type LedgerEntry = z.infer<typeof LedgerEntry>;

export const LedgerList = z.object({ data: z.array(LedgerEntry) });

/** A row of `GET /v1/samples/expiring` (and the team's, which names the rep). */
export const ExpiringHolding = z
  .object({
    rep_profile_id: Uuid,
    display_name: z.string().optional(),
    lot_id: Uuid,
    erp_item_id: z.string(),
    lot_number: z.string(),
    expiry_date: z.string(),
    days_remaining: z.number().int(),
    quantity_on_hand: z.string(),
  })
  .passthrough();
export type ExpiringHolding = z.infer<typeof ExpiringHolding>;

export const ExpiringHoldingList = z.object({ data: z.array(ExpiringHolding) });

/** A row of `GET /v1/team/samples/exposure`: one rep's bag, as a manager sees it. */
export const TeamExposure = z
  .object({
    rep_profile_id: Uuid,
    display_name: z.string(),
    lots_held: z.number().int(),
    units_on_hand: z.string(),
    units_in_transit: z.string(),
    earliest_expiry: z.string().nullable(),
    expired_lots: z.number().int(),
    last_counted_at: z.string().nullable(),
  })
  .passthrough();
export type TeamExposure = z.infer<typeof TeamExposure>;

export const TeamExposureList = z.object({ data: z.array(TeamExposure) });

/** `GET /v1/team/samples/obligations` rows carry the rep's name as well. */
export const TeamObligation = Obligation.and(z.object({ display_name: z.string() }).passthrough());
export type TeamObligation = z.infer<typeof TeamObligation>;
export const TeamObligationList = z.object({ data: z.array(TeamObligation) });

/** A row of `GET /v1/samples/obligations/:lotId/history`: one obligation in a chain. */
export const ObligationHistoryEntry = z
  .object({
    id: Uuid,
    sequence_number: z.number().int(),
    continues_obligation_id: Uuid.nullable(),
    quantity_at_discovery: z.string(),
    expired_on: z.string(),
    discovered_on: z.string(),
    due_by: z.string(),
    status: z.enum(["open", "overdue", "resolved"]),
    resolved_on: z.string().nullable(),
    resolution: z.string().nullable(),
    resolving_transaction_id: Uuid.nullable(),
    resolving_transaction_kind: z.string().nullable(),
  })
  .passthrough();
export type ObligationHistoryEntry = z.infer<typeof ObligationHistoryEntry>;

export const ObligationHistoryList = z.object({ data: z.array(ObligationHistoryEntry) });

/** A row of `GET /v1/samples/disbursements/:id/signature`: a signature filed for a hand-over. */
export const SignatureRecord = z
  .object({
    id: Uuid,
    content_type: z.string(),
    byte_size: z.number().int(),
    content_sha256: z.string(),
    status: z.string(),
    uploaded_by: Uuid,
    uploaded_at: z.string(),
    supersedes_attachment_id: Uuid.nullable(),
    superseded_by_attachment_id: Uuid.nullable(),
    superseded_reason: z.string().nullable(),
  })
  .passthrough();
export type SignatureRecord = z.infer<typeof SignatureRecord>;

export const SignatureRecordList = z.object({ data: z.array(SignatureRecord) });

export const UNIT_STATUSES = [
  "registered",
  "held",
  "in_transit",
  "disbursed",
  "returned",
  "destroyed",
  "written_off",
  "missing",
] as const;
export type UnitStatus = (typeof UNIT_STATUSES)[number];

/** A row of `GET /v1/samples/units`: one unit of a controlled lot, and who answers for it. */
export const SampleUnit = z
  .object({
    id: Uuid,
    lot_id: Uuid,
    lot_number: z.string(),
    serial: z.string(),
    status: z.string(),
    holder_rep_profile_id: Uuid.nullable(),
    holder_name: z.string().nullable(),
    updated_at: z.string(),
  })
  .passthrough();
export type SampleUnit = z.infer<typeof SampleUnit>;

export const SampleUnitList = z.object({ data: z.array(SampleUnit) });

/** One step of a unit's history, in `GET /v1/samples/units/:id/history`. */
export const UnitMovement = z
  .object({
    transaction_id: Uuid,
    kind: z.string(),
    from_status: z.string(),
    to_status: z.string(),
    accountable_rep_profile_id: Uuid,
    accountable_name: z.string(),
    witness_rep_profile_id: Uuid.nullable(),
    witness_name: z.string().nullable(),
    erp_account_id: z.string().nullable(),
    recipient_name: z.string().nullable(),
    occurred_at: z.string(),
  })
  .passthrough();
export type UnitMovement = z.infer<typeof UnitMovement>;

export const UnitMovementList = z.object({ data: z.array(UnitMovement) });

/** `GET /v1/samples/units/:id/history`: the unit as it stands now, and every step that brought it there. */
export const SampleUnitHistory = SampleUnit.extend({ history: z.array(UnitMovement) });
export type SampleUnitHistory = z.infer<typeof SampleUnitHistory>;

/** `GET /v1/samples/counts/:id`: the document, its lines and, for a controlled lot, its units. */
export const CountDetail = Count.and(
  z
    .object({
      lines: z.array(
        z
          .object({
            lot_id: Uuid,
            lot_number: z.string(),
            counted_quantity: z.string(),
            expected_quantity: z.string(),
            variance: z.string(),
            device_expected_quantity: z.string().nullable(),
            device_variance: z.string().nullable(),
          })
          .passthrough(),
      ),
      units: z.array(z.object({ lot_id: Uuid, serial: z.string() }).passthrough()).optional(),
    })
    .passthrough(),
);
export type CountDetail = z.infer<typeof CountDetail>;

/** `POST /v1/samples/counts/:id/units`: the serials of one controlled lot that were found. */
export const CountUnitsBody = z.object({
  lotId: Uuid,
  serials: z.array(z.string().regex(SERIAL_PATTERN)).max(500),
});
export type CountUnitsBody = z.infer<typeof CountUnitsBody>;

/** One finding of a reconciliation between the CRM and the ERP (0084). */
export const ReconciliationFinding = z
  .object({
    kind: z.string(),
    erp_item_id: z.string().nullable(),
    detail: z.string(),
    erp_quantity: z.string().optional(),
    crm_quantity: z.string().optional(),
    pending_quantity: z.string().optional(),
    subject_id: z.string().optional(),
    /** `erp_refused_stock_insufficient`: what the ERP said was short (docs/ADR-0009). */
    shortfall: StockShortfall.optional(),
    /** `erp_refused_stock_movement` and `count_adjustment_not_delivered`: the ERP's refusal code. */
    refusal_code: z.string().optional(),
    /** `count_adjustment_not_delivered`: the CRM movement whose mirror never reached the ERP (docs/ADR-0023). */
    transaction_id: z.string().optional(),
    /** `exit_not_mirrored`: why. */
    unmirrored_reason: z.string().optional(),
    /** `location_disagrees`. */
    override_location_id: z.string().optional(),
    erp_location_id: z.string().optional(),
    /** `tracking_disagrees`. */
    lot_number: z.string().optional(),
    erp_tracking: z.string().optional(),
    controlled: z.boolean().optional(),
  })
  .passthrough();
export type ReconciliationFinding = z.infer<typeof ReconciliationFinding>;

/** A row of `GET /v1/team/samples/reconciliation`. */
export const Reconciliation = z
  .object({
    id: Uuid,
    rep_profile_id: Uuid,
    display_name: z.string(),
    erp_location_id: z.string(),
    run_at: z.string(),
    difference_count: z.number().int(),
    findings: z.array(ReconciliationFinding),
  })
  .passthrough();
export type Reconciliation = z.infer<typeof Reconciliation>;

export const ReconciliationList = z.object({ data: z.array(Reconciliation) });
