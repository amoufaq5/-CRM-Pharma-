# ADR-0012: The sales organisation is built and kept in the app

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-21) |
| **Date** | 2026-12-21 |
| **Related** | 0019 (territories and supervision), 0061 (configuration attribution), 0062 (four eyes on configuration), the administrative roles in `packages/role` |
| **Migrations** | `0130_sales_operations_builds_the_organisation.sql`, `0131_the_tree_remembers_its_shape.sql`, `0132_a_sales_line_is_its_own_tree.sql`, `0133_every_organisation_change_is_recorded.sql` (`0134` is reserved and unused) |
| **Verified** | contract tests on PostgreSQL 16 (`packages/territory/src/structure.contract.test.ts`, `packages/api/src/organisation.contract.test.ts`, the four-eyes and composite-FK registers); the real API as `crm_app` against a JWKS stand-in; the field app in headless Chromium at 1280px and at 390px in Arabic |

Until now a tenant's territories, the reps in them, their managers and the accounts placed in them
were written by SQL or by a sync: nobody could build or change the sales organisation from the
app, and the tree had no memory — `parent_id` was the only fact, so moving a district answered
every question about last month as if the district had always been where it is today. A sales
operations team that reorganises twice a year needs to do it itself, with each change recorded and
the risky ones seen by a second person. This records how.

---

## 1. Who

A new administrative role, **`sales_operations`**, granted like the others in `packages/role`
(dated, four-eyes, never to oneself). It **writes** the organisation; an `administrator` and
sales operations both **read** it. A rep sees none of these screens.

## 2. The tree remembers its shape (0131)

A move is a dated row, `crm.territory_move (territory_id, to_parent_id, effective_from)`, and
`crm.territory.parent_id` becomes today's projection of those rows, kept by a trigger and by
`crm.sync_territory_parents()`. `crm.territory_parent_on(date)` and `crm.territory_subtree_ids(root,
date)` answer the shape on any day, and `visible_territory_ids`, `managed_territory_ids` and
`supervisors_of` now read it **as of the date they are asked about**, so a manager's view of March
is March's tree.

A move is refused **by name**, before anybody is asked to approve it: a cycle on its date
(`territory-cycle`), a move into another sales line (`territory-move-across-lines`), a move that
changes nothing, a second move of one node on one day, a move out of order with one already
recorded, a move under or of a closed node. A recorded move is immutable; a mistake is corrected by
another move.

A node is **closed** (`territory.closed_on`), never deleted. Closing refuses while people, accounts
or child nodes are still in it on that date (`territory-close-occupied`) unless a destination is
named, in which case `crm.organisation_close_node` ends each assignment and placement the day
before and re-opens it in the destination, and moves the children, in one statement. Nothing is
assigned into a closed node.

Level names are the tenant's own (`crm.organisation_settings`, English and Arabic arrays, default
Region / District / Territory — الإقليم / القطاع / المنطقة البيعية); a level beyond the list
reuses the last name.

## 3. A sales line is its own tree (0132)

Several field forces cover the same geography — cardio and respiratory, say. A **sales line** is a
root-level tree: `territory.sales_line_id` is set on a root and inherited by everything under it,
so a node cannot be in two lines and a move cannot cross lines. An **account is placed once per
line** (the overlap exclusion on `account_assignment` now includes the line), so the same pharmacy
sits in the cardio district and in the respiratory one at once, and moving it within one line
leaves the other alone.

A line may list its products (`sales_line_product`, dated). Once **any** line a rep is assigned in
lists products, that rep's catalogue is **restricted** to the products of their lines
(`crm.rep_catalogue_restricted`, `crm.rep_line_item_ids`), and `GET /v1/products` filters by it. A
tenant that lists no products sees no change.

## 4. Every change is recorded; the risky ones need a second person (0133)

The six organisation tables carry 0061's attribution: each write records who, why and the change
in `crm.config_change`. Two rules make that a guarantee rather than a habit:

- **Once managed, always managed.** After the first attributed organisation change, an
  unattributed write to any of the six tables is refused (`organisation-unattributed:`), so a sync
  or a hand-run script cannot quietly rewrite a tree people now maintain in the app.
- **The bootstrap is free.** While no rep assignment existed before the current transaction, a
  tenant is *building* its first structure: nothing needs a second person, so a new tenant can
  import its whole organisation in one go.

After that, four acts go through 0062's four-eyes machinery, as pseudo-tables in
`crm.four_eyes_rule`:

| Act | Needs a second person when | Checked values |
|---|---|---|
| `organisation_manager` | granting a manager, or lengthening a manager's term (an earlier start, a later or removed end) | `valid_from`, `valid_to` |
| `organisation_move` | the node (or anything under it) is staffed from that date | `to_parent_id`, `effective_from` |
| `organisation_closure` | the node is staffed on its closing date | `closed_on`, `move_to` |
| `organisation_import` | the tenant is past its bootstrap | the file's `sha256` |

A database guard (`*_zz_organisation_guard`) calls `crm.require_four_eyes` for these; the name
sorts last so the merit checks (cycle, closed node, line) fire first and a doomed change is never
sent for approval. An approved proposal, spent in the transaction that performs it, sets
`app.organisation_authorised`; `crm.organisation_authorised()` checks it against the proposal row
(approved, applied in this transaction) rather than trusting the setting.

The API **attempts, then proposes**: it performs the act; if the database answers
`four-eyes-required`, it stores a proposal with the request, notifies the other sales operations
people, and answers **202**. The proposer cannot approve their own (the generic approval route
refuses with 409). Approval spends the proposal, performs the stored act as the approver's change,
and only on success clears the authority — a refused act (an overlap that appeared since) is a
409 and the proposal stays unspent. Ending or shortening a manager's term, renaming, assigning reps and
placing accounts need one signature.

## 5. The bulk import

`POST /v1/admin/organisation/import` takes a CSV (`record,territory,name,parent,line,employee,
account,role,valid_from,valid_to`; at most 512 KB and 5,000 rows) with `dryRun`. Nodes are
ordered parents-first; a file that contains a cycle is refused. It is **all or nothing**: rows run
in savepoints, a problem is reported **by line**, and any problem rolls the whole file back (422).
Re-importing the same file is idempotent (`unchanged`). The import never re-parents an existing
node or changes its line — that is a dated move, refused by line with that sentence. Past the
bootstrap the file is rehearsed, then proposed **whole** (by its SHA-256) for a second person, and
the approval re-runs the same bytes; rows that would need approval on their own are counted as
`needingApproval`, not reported as problems.

## 6. The API

All under `/v1/admin/organisation`: the tree on a date (`?on=`), with per-node primary and
secondary headcount, subtree headcount, managers, accounts and scheduled moves; a node with its
people, accounts, moves and change history; a rep search; level names; sales lines and their
products; the pending organisation approvals (the import's CSV is not echoed). Writes: create,
rename, move, close, assign and end people (primary, secondary, manager, `valid_from`/`valid_to`),
place and end accounts, import, create lines, set a tree's line, add and end line products.
Refusals map to one error shape: a rule refused is 409 with its sentence, an unknown id 404, a
malformed import 422.

## 7. The screens

`apps/field/src/screens/organisation/`, reached from **More → Sales organisation**: the tree on a
chosen date (levels, managers, headcount, closed nodes, lines), a node editor (rename, people with
end dates, assign somebody by name or employee number, accounts, dated move, close with a
destination, history), the CSV import with a dry run that lists problems by line, and the approval
list with approve/reject and a reason. English and Arabic, right to left in Arabic; usable on a
phone, laid out for a tablet or desk.

## 8. Verified

- **Contract tests** (PostgreSQL 16, as `crm_app`): the tree with depth and headcount; level
  names; a dated move answering both sides of its date; a cycle refused before approval; an empty
  node moved on one signature and a staffed one sent for a second; closure refused while occupied
  and performed with its people moved; a manager needing a second person and ended on one; an
  overlapping manager refused on its merits rather than sent for approval (and an approval that
  meets an overlap since is a clean 409); an unattributed write refused once managed; one line per
  tree; an account in two lines and moved within one; an account placed again from a date its
  current placement already starts on refused by name; the catalogue restricted by line; the import
  dry, real, idempotent, refused by line and refusing a re-parent; the end-to-end API story; the
  register of four-eyes rules and composite foreign keys.
- **Live**: the API on a throwaway cluster as `crm_app`, signed in through a JWKS stand-in — 26
  checks from line creation and a bootstrap import through staffed moves (202), self-approval
  refused, approval by the second person, the tree answering before and after the move's date,
  closure moving one rep and one account, a manager granted with approval, the product list
  narrowing to the rep's line, a later import proposed and approved, and the node's history naming
  each proposal. Then the field app in Chromium: the menu entry, the tree with level names and
  managers, the closed node, approving from the approvals screen, the node editor, placing an
  account, Arabic right to left with Arabic level names at 390px with no horizontal overflow, and a
  dry run from the phone listing the problem by line.

## Open

- **The import compares a node's parent as of today**, not as of the row's `valid_from`, so a file
  written for a date after a scheduled move reads as a re-parent and is refused.
- **Notifications are in-app only**: the other sales operations people are told a change awaits
  them in the inbox; nothing is emailed.
- **A closed node cannot be reopened**; a mistaken closure is undone by creating a new node and
  moving its people back.
- **The catalogue restriction narrows what a rep is offered, not what a visit may record**:
  `GET /v1/products` filters by the rep's lines today, and the visit path does not check a detailed
  product against them, so a device that cached the catalogue earlier can still record a product
  outside its line.
- **The overlap sentence for a rep is the older store's**: a second primary placement of a rep
  covering the same day is refused (409) with `OverlappingAssignmentError`'s text, which names
  `reassignAccount`, a function this screen does not offer. Accounts placed from this screen are
  refused with their own sentence (`account-placement-overlaps`); the rep side is not yet.
