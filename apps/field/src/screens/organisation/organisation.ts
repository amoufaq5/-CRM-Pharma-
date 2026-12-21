import { captureFormDraft, clearFormDraft } from "../../app/draft.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { locale } from "../../i18n/index.js";
import { formatDate, formatDateTime } from "../../i18n/format.js";
import { href } from "../../router.js";
import { render } from "../../shell/render.js";
import { actions, button, errorState, field, list, listItem, loadingState, notice, offlineState, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";

/**
 * The sales organisation, built and kept from the app (0130–0133, docs/ADR-0012).
 *
 * Four screens over one area's state: the tree on a date, one territory's people and accounts,
 * the spreadsheet import with its rehearsal, and the changes waiting for a second person. Read
 * from the server on entry and not kept on the device, like the taxonomy: this is sales
 * operations' working surface, and a stale tree offline would show a structure that has moved.
 *
 * A write that needs a second person comes back 202 with a proposal; the screen says so and the
 * change appears on the approvals screen, where somebody else in sales operations decides it.
 */

type Role = "primary" | "secondary" | "manager";

interface Person {
  readonly assignmentId: string;
  readonly repProfileId: string;
  readonly displayName: string;
  readonly employeeNumber: string;
  readonly role: Role;
  readonly validFrom: string;
  readonly validTo: string | null;
}
interface TreeNode {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly depth: number;
  readonly salesLineId: string | null;
  readonly closedOn: string | null;
  readonly managers: readonly Person[];
  readonly headcount: number;
  readonly accounts: number;
  readonly scheduledMoves: readonly { readonly toParentId: string | null; readonly effectiveFrom: string }[];
}
interface SalesLine {
  readonly id: string;
  readonly code: string;
  readonly nameEn: string;
  readonly nameAr: string;
  readonly rootIds: readonly string[];
  readonly products: readonly { readonly id: string; readonly erpItemId: string; readonly name: string | null }[];
}
interface Tree {
  readonly on: string;
  readonly levels: { readonly en: readonly string[]; readonly ar: readonly string[]; readonly named: boolean };
  readonly nodes: readonly TreeNode[];
  readonly lines: readonly SalesLine[];
  readonly bootstrapping: boolean;
}
interface NodeDetail {
  readonly id: string;
  readonly code: string;
  readonly name: string;
  readonly parentId: string | null;
  readonly closedOn: string | null;
  readonly assignments: readonly Person[];
  readonly accounts: readonly { readonly id: string; readonly erpAccountId: string; readonly name: string | null; readonly validFrom: string }[];
  readonly history: readonly {
    readonly tableName: string;
    readonly action: string;
    readonly changedByName: string;
    readonly changedAt: string;
    readonly reason: string;
    readonly proposalId: string | null;
  }[];
}
interface Rep {
  readonly id: string;
  readonly displayName: string;
  readonly employeeNumber: string;
}
interface ImportReport {
  readonly nodesCreated: number;
  readonly nodesRenamed: number;
  readonly assignmentsCreated: number;
  readonly accountsPlaced: number;
  readonly unchanged: number;
  readonly needingApproval: number;
  readonly problems: readonly { readonly line: number; readonly message: string }[];
  readonly applied: boolean;
  readonly dryRun: boolean;
}
interface Proposal {
  readonly id: string;
  readonly table_name: string;
  readonly row_key: Readonly<Record<string, unknown>>;
  readonly changes: Readonly<Record<string, unknown>>;
  readonly proposed_by: string;
  readonly proposed_by_name: string;
  readonly proposed_at: string;
  readonly proposed_reason: string;
  readonly decision: "approved" | "rejected" | "withdrawn" | null;
  readonly decided_by_name: string | null;
  readonly overdue: boolean;
  readonly eligible_deciders: number;
}

const org: {
  failed: string | null;
  tree: Tree | null;
  on: string | null;
  node: NodeDetail | null;
  reps: readonly Rep[];
  report: ImportReport | null;
  reportProposed: boolean;
  approvals: readonly Proposal[] | null;
  me: string;
} = { failed: null, tree: null, on: null, node: null, reps: [], report: null, reportProposed: false, approvals: null, me: "" };

export const canRead = (): boolean => state.roles.includes("sales_operations") || state.roles.includes("administrator");
export const canEdit = (): boolean => state.roles.includes("sales_operations");

const lineName = (l: SalesLine): string => (locale() === "ar" ? l.nameAr : l.nameEn);
const today = (): string => new Date().toISOString().slice(0, 10);

function levelName(depth: number): string {
  const names = org.tree === null ? [] : locale() === "ar" ? org.tree.levels.ar : org.tree.levels.en;
  if (names.length === 0) return "";
  return names[Math.min(depth, names.length - 1)] ?? "";
}

function failure(result: { readonly kind: string; readonly status?: number | undefined; readonly detail?: string | undefined }): string {
  return result.kind === "network" ? t("offline") : t("serverSaid", { detail: result.detail ?? String(result.status ?? "") });
}

// ---- loading ----------------------------------------------------------------------------

export async function loadTree(on?: string): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  if (on !== undefined) org.on = on;
  const result = await transport.request("GET", `/v1/admin/organisation${org.on === null ? "" : `?on=${encodeURIComponent(org.on)}`}`);
  if (result.kind !== "ok") {
    org.failed = failure(result);
    render();
    return;
  }
  const body = result.body as Partial<Tree> | null;
  if (body === null || !Array.isArray(body.nodes) || !Array.isArray(body.lines)) {
    org.failed = t("loadFailed");
    render();
    return;
  }
  org.tree = body as Tree;
  org.failed = null;
  render();
}

export async function loadNode(id: string): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  org.node = null;
  const [detail] = await Promise.all([transport.request("GET", `/v1/admin/organisation/nodes/${encodeURIComponent(id)}`), loadTree()]);
  if (detail.kind !== "ok") {
    org.failed = failure(detail);
    render();
    return;
  }
  org.node = detail.body as NodeDetail;
  render();
}

export async function loadApprovals(): Promise<void> {
  const transport = runtime.transport;
  if (transport === null) return;
  const result = await transport.request("GET", "/v1/admin/organisation/approvals");
  if (result.kind !== "ok") {
    org.failed = failure(result);
    render();
    return;
  }
  const body = result.body as { data?: unknown; me?: unknown } | null;
  org.approvals = Array.isArray(body?.data) ? (body.data as Proposal[]) : [];
  org.me = typeof body?.me === "string" ? body.me : "";
  org.failed = null;
  render();
}

// ---- rendering --------------------------------------------------------------------------

function guarded(body: () => string): string {
  if (!canRead()) return section({ body: notice("note", th("forSalesOperations")) });
  if (org.failed !== null) return state.online ? errorState(escapeHtml(org.failed), "org-retry") : offlineState();
  return body();
}

function reasonField(name: string): string {
  return field(th("yourReason"), `<input type="text" name="${name}" maxlength="1000" placeholder="${escapeHtml(t("reasonPlaceholder"))}" />`);
}

function nodeOptions(opts: { readonly none?: string; readonly except?: string; readonly selected?: string | null }): string {
  const nodes = ordered(org.tree?.nodes ?? []).filter((n) => n.closedOn === null && n.id !== opts.except);
  const none = opts.none === undefined ? "" : `<option value="">${escapeHtml(opts.none)}</option>`;
  return `${none}${nodes
    .map(
      (n) =>
        `<option value="${escapeHtml(n.id)}"${n.id === opts.selected ? " selected" : ""}>${escapeHtml(
          `${"— ".repeat(n.depth)}${n.code} ${n.name}`,
        )}</option>`,
    )
    .join("")}`;
}

/** Depth-first, children under their parent, so the list reads as the tree it is. */
function ordered(nodes: readonly TreeNode[]): TreeNode[] {
  const children = new Map<string | null, TreeNode[]>();
  for (const n of nodes) {
    const key = nodes.some((m) => m.id === n.parentId) ? n.parentId : null;
    children.set(key, [...(children.get(key) ?? []), n]);
  }
  const out: TreeNode[] = [];
  const seen = new Set<string>();
  const walk = (parent: string | null): void => {
    for (const n of children.get(parent) ?? []) {
      if (seen.has(n.id)) continue;
      seen.add(n.id);
      out.push(n);
      walk(n.id);
    }
  };
  walk(null);
  return out;
}

export function renderTree(): string {
  return guarded(() => {
    const tree = org.tree;
    if (tree === null) return loadingState();
    const byId = new Map(tree.nodes.map((n) => [n.id, n]));
    const lines = new Map(tree.lines.map((l) => [l.id, l]));
    const header = `<form id="org-date-form">${field(
      th("onDate"),
      `<input type="date" name="org-on" value="${escapeHtml(tree.on)}" />`,
    )}${actions(button({ label: th("show"), id: "org-show", variant: "secondary" }))}</form>${
      tree.bootstrapping ? notice("note", th("bootstrapping")) : notice("note", th("twoPeople"))
    }${canEdit() ? "" : notice("note", th("readOnly"))}`;
    const items = ordered(tree.nodes).map((n) => {
      const metas = [
        th("nodeLine", {
          level: levelName(n.depth),
          headcount: t("headcount", { count: n.headcount }),
          accounts: t("accountCount", { count: n.accounts }),
        }),
        n.managers.length > 0 ? th("managedBy", { names: n.managers.map((m) => m.displayName).join(", ") }) : th("noManager"),
      ];
      const line = n.salesLineId === null ? undefined : lines.get(n.salesLineId);
      if (n.depth === 0 && line !== undefined) metas.push(th("lineLabel", { line: lineName(line) }));
      if (n.closedOn !== null) metas.push(th("closedOn", { date: formatDate(n.closedOn) }));
      for (const m of n.scheduledMoves) {
        const parent = m.toParentId === null ? t("topLevel") : (byId.get(m.toParentId)?.name ?? m.toParentId);
        metas.push(th("movesOn", { parent, date: formatDate(m.effectiveFrom) }));
      }
      return listItem({
        name: `<span style="padding-inline-start:${String(n.depth * 1.25)}em"><bdi>${escapeHtml(n.code)}</bdi> — ${escapeHtml(n.name)}</span>`,
        meta: metas,
        actions: `<a class="button secondary" href="${href("/organisation/nodes/:id", { id: n.id })}">${th("open")}</a>`,
      });
    });
    const treeSection = section({
      heading: th("treeHeading"),
      body: items.length === 0 ? notice("note", th("noNodes")) : list(items),
    });
    const links = section({
      heading: th("linksHeading"),
      body: `<ul class="list"><li><a class="menu-link grow" href="${href("/organisation/approvals")}">${th("approvalsLink")}</a></li>${
        canEdit() ? `<li><a class="menu-link grow" href="${href("/organisation/import")}">${th("importLink")}</a></li>` : ""
      }</ul>`,
    });
    return `${header}${treeSection}${renderLines(tree)}${links}${canEdit() ? `${renderAddNode(tree)}${renderLevels(tree)}${renderAddLine()}` : ""}`;
  });
}

function renderLines(tree: Tree): string {
  const items = tree.lines.map((l) =>
    listItem({
      name: `<bdi>${escapeHtml(l.code)}</bdi> — ${escapeHtml(lineName(l))}`,
      meta: l.products.length === 0 ? th("allProducts") : t("lineProducts", { count: l.products.length }),
      ...(canEdit()
        ? {
            extra: `<form id="org-line-product-${escapeHtml(l.id)}">${field(
              th("productId"),
              `<input type="text" name="org-lp-item-${escapeHtml(l.id)}" maxlength="200" dir="ltr" />`,
            )}${field(th("from"), `<input type="date" name="org-lp-from-${escapeHtml(l.id)}" value="${today()}" />`)}</form>`,
            actions: actions(button({ label: th("addProductButton"), data: { orgLineProduct: l.id }, variant: "secondary", disabled: !state.online })),
          }
        : {}),
    }),
  );
  return section({
    heading: th("linesHeading"),
    body: `${notice("note", th("linesNote"))}${items.length === 0 ? notice("note", th("noLines")) : list(items)}${
      canEdit() && items.length > 0 ? reasonField("org-lp-reason") : ""
    }`,
  });
}

function renderAddNode(tree: Tree): string {
  const lineOptions = `<option value="">${th("noLine")}</option>${tree.lines
    .map((l) => `<option value="${escapeHtml(l.id)}">${escapeHtml(`${l.code} — ${lineName(l)}`)}</option>`)
    .join("")}`;
  return section({
    heading: th("addNodeHeading"),
    body: `<form id="org-node-form">
      ${field(th("code"), `<input type="text" name="org-node-code" maxlength="64" dir="ltr" autocomplete="off" spellcheck="false" />`)}
      <p class="meta">${th("codeHint")}</p>
      ${field(th("name"), `<input type="text" name="org-node-name" maxlength="200" />`)}
      ${field(th("parent"), `<select name="org-node-parent">${nodeOptions({ none: t("noParent") })}</select>`)}
      ${field(th("line"), `<select name="org-node-line">${lineOptions}</select>`)}
      <p class="meta">${th("lineHint")}</p>
      ${reasonField("org-node-reason")}
      ${actions(button({ label: th("add"), id: "org-add-node", disabled: !state.online }))}
    </form>`,
  });
}

function renderLevels(tree: Tree): string {
  return section({
    heading: th("levelsHeading"),
    body: `<form id="org-levels-form">${notice("note", th("levelsNote"))}
      ${field(th("levelsEn"), `<textarea name="org-levels-en" rows="4" dir="ltr" lang="en">${escapeHtml(tree.levels.en.join("\n"))}</textarea>`)}
      ${field(th("levelsAr"), `<textarea name="org-levels-ar" rows="4" dir="rtl" lang="ar">${escapeHtml(tree.levels.ar.join("\n"))}</textarea>`)}
      ${reasonField("org-levels-reason")}
      ${actions(button({ label: th("saveLevels"), id: "org-save-levels", disabled: !state.online }))}
    </form>`,
  });
}

function renderAddLine(): string {
  return section({
    heading: th("addLineHeading"),
    body: `<form id="org-line-form">
      ${field(th("lineCode"), `<input type="text" name="org-line-code" maxlength="32" dir="ltr" autocomplete="off" spellcheck="false" />`)}
      <p class="meta">${th("lineCodeHint")}</p>
      ${field(th("nameEn"), `<input type="text" name="org-line-name-en" maxlength="200" dir="ltr" lang="en" />`)}
      ${field(th("nameAr"), `<input type="text" name="org-line-name-ar" maxlength="200" dir="rtl" lang="ar" />`)}
      ${reasonField("org-line-reason")}
      ${actions(button({ label: th("add"), id: "org-add-line", disabled: !state.online }))}
    </form>`,
  });
}

function rangeText(p: { validFrom: string; validTo: string | null }): string {
  return p.validTo === null
    ? th("rangeOpen", { from: formatDate(p.validFrom) })
    : th("range", { from: formatDate(p.validFrom), to: formatDate(p.validTo) });
}

export function renderNode(): string {
  return guarded(() => {
    const node = org.node;
    if (node === null) return loadingState();
    const edit = canEdit();
    const details = section({
      heading: th("detailsHeading"),
      body: `<p class="name"><bdi>${escapeHtml(node.code)}</bdi> — ${escapeHtml(node.name)}</p>${
        node.closedOn !== null ? notice("note", th("closedOn", { date: formatDate(node.closedOn) })) : ""
      }${
        edit && node.closedOn === null
          ? `<form id="org-rename-form">${field(th("name"), `<input type="text" name="org-rename-name" maxlength="200" value="${escapeHtml(node.name)}" />`)}${reasonField("org-rename-reason")}${actions(
              button({ label: th("rename"), id: "org-rename", variant: "secondary", disabled: !state.online }),
            )}</form>`
          : ""
      }`,
    });

    const people = node.assignments.map((p) =>
      listItem({
        name: `${escapeHtml(p.displayName)} <bdi class="meta">${escapeHtml(p.employeeNumber)}</bdi>`,
        meta: [th(`role_${p.role}`), rangeText(p)],
        ...(edit && (p.validTo === null || p.validTo > today())
          ? { actions: actions(button({ label: th("end"), data: { orgEnd: p.assignmentId }, variant: "secondary", disabled: !state.online })) }
          : {}),
      }),
    );
    const peopleSection = section({
      heading: th("peopleHeading"),
      body: `${people.length === 0 ? notice("note", th("noPeople")) : list(people)}${
        edit && people.length > 0
          ? `<form id="org-end-form">${field(th("endOn"), `<input type="date" name="org-end-on" value="${today()}" />`)}${reasonField("org-end-reason")}</form>`
          : ""
      }`,
    });

    const repOptions = org.reps.map((r) => `<option value="${escapeHtml(r.id)}">${escapeHtml(`${r.displayName} (${r.employeeNumber})`)}</option>`).join("");
    const addPerson =
      edit && node.closedOn === null
        ? section({
            heading: th("addPersonHeading"),
            body: `<form id="org-person-form">
              ${field(th("findRep"), `<input type="search" name="org-rep-q" maxlength="100" />`)}
              ${actions(button({ label: th("search"), id: "org-rep-search", variant: "secondary", disabled: !state.online }))}
              ${field(th("pickRep"), `<select name="org-person-rep">${repOptions === "" ? `<option value="">${th("pickRepFirst")}</option>` : repOptions}</select>`)}
              ${field(
                th("role"),
                `<select name="org-person-role"><option value="primary">${th("role_primary")}</option><option value="secondary">${th(
                  "role_secondary",
                )}</option><option value="manager">${th("role_manager")}</option></select>`,
              )}
              ${field(th("from"), `<input type="date" name="org-person-from" value="${today()}" />`)}
              ${field(th("to"), `<input type="date" name="org-person-to" />`)}
              ${reasonField("org-person-reason")}
              ${actions(button({ label: th("assign"), id: "org-assign", disabled: !state.online }))}
            </form>`,
          })
        : "";

    const accounts = node.accounts.map((a) =>
      listItem({
        name: escapeHtml(a.name ?? a.erpAccountId),
        meta: [`<bdi>${escapeHtml(a.erpAccountId)}</bdi>`, th("rangeOpen", { from: formatDate(a.validFrom) })],
      }),
    );
    const accountsSection = section({
      heading: th("accountsHeading"),
      body: `${accounts.length === 0 ? notice("note", th("noAccounts")) : list(accounts)}${
        edit && node.closedOn === null
          ? `<form id="org-account-form"><h3>${th("placeAccountHeading")}</h3>${field(
              th("accountId"),
              `<input type="text" name="org-account-id" maxlength="200" dir="ltr" />`,
            )}${field(th("from"), `<input type="date" name="org-account-from" value="${today()}" />`)}${reasonField("org-account-reason")}${actions(
              button({ label: th("place"), id: "org-place-account", variant: "secondary", disabled: !state.online }),
            )}</form>`
          : ""
      }`,
    });

    const move =
      edit && node.closedOn === null
        ? section({
            heading: th("moveHeading"),
            body: `<form id="org-move-form">${notice("note", th("moveNote"))}
              ${field(th("newParent"), `<select name="org-move-parent">${nodeOptions({ none: t("topLevel"), except: node.id, selected: node.parentId })}</select>`)}
              ${field(th("effectiveFrom"), `<input type="date" name="org-move-from" value="${today()}" />`)}
              ${reasonField("org-move-reason")}
              ${actions(button({ label: th("moveButton"), id: "org-move", disabled: !state.online }))}
            </form>`,
          })
        : "";
    const close =
      edit && node.closedOn === null
        ? section({
            heading: th("closeHeading"),
            body: `<form id="org-close-form">${notice("warn", th("closeNote"))}
              ${field(th("closedOnField"), `<input type="date" name="org-close-on" value="${today()}" />`)}
              ${field(th("moveTo"), `<select name="org-close-to">${nodeOptions({ none: t("noMoveTo"), except: node.id })}</select>`)}
              ${reasonField("org-close-reason")}
              ${actions(button({ label: th("closeButton"), id: "org-close", variant: "secondary", disabled: !state.online }))}
            </form>`,
          })
        : "";

    const history = node.history.map((h) =>
      listItem({
        name: th("historyLine", {
          who: h.changedByName,
          when: formatDateTime(h.changedAt),
          what: `${h.tableName} ${h.action}`,
          reason: h.reason,
        }),
        ...(h.proposalId !== null ? { meta: th("approved") } : {}),
      }),
    );
    const historySection = section({
      heading: th("historyHeading"),
      body: history.length === 0 ? notice("note", th("noHistory")) : list(history),
    });
    return `${details}${peopleSection}${addPerson}${accountsSection}${move}${close}${historySection}`;
  });
}

export const IMPORT_EXAMPLE = [
  "record,territory,name,parent,line,employee,account,role,valid_from,valid_to",
  "node,GULF,Gulf region,,CARDIO,,,,,",
  "node,AUH,Abu Dhabi,GULF,,,,,,",
  "rep,AUH,,,,E-1042,,primary,2026-01-01,",
  "rep,GULF,,,,E-0007,,manager,2026-01-01,",
  "account,AUH,,,,,acct_771,,2026-01-01,",
].join("\n");

export function renderImport(): string {
  if (!canEdit()) return section({ body: notice("note", th("forSalesOperations")) });
  const report = org.report;
  const reportSection =
    report === null
      ? ""
      : section({
          heading: th("reportHeading"),
          body: `<p>${th("reportCounts", {
            created: report.nodesCreated,
            renamed: report.nodesRenamed,
            assigned: report.assignmentsCreated,
            accounts: report.accountsPlaced,
            unchanged: report.unchanged,
            approval: report.needingApproval,
          })}</p>${
            report.problems.length > 0
              ? `<h3>${th("problemsHeading")}</h3>${list(report.problems.map((p) => listItem({ name: th("problemLine", { line: p.line, message: p.message }) })))}`
              : notice("good", org.reportProposed ? th("reportProposed") : report.applied ? th("reportApplied") : th("reportClean"))
          }`,
        });
  return `${section({
    body: `<form id="org-import-form">${notice("note", th("importNote"))}
      <p class="meta">${th("example")}</p><pre dir="ltr" style="overflow-x:auto;max-inline-size:100%">${escapeHtml(IMPORT_EXAMPLE)}</pre>
      ${field(th("chooseFile"), `<input type="file" name="org-import-file" accept=".csv,text/csv" />`)}
      ${field(th("csv"), `<textarea name="org-import-csv" rows="10" dir="ltr" spellcheck="false"></textarea>`)}
      ${reasonField("org-import-reason")}
      ${actions(
        button({ label: th("dryRun"), id: "org-import-dry", variant: "secondary", disabled: !state.online }),
        button({ label: th("apply"), id: "org-import-apply", disabled: !state.online }),
      )}
    </form>`,
  })}${reportSection}`;
}

function describeChanges(p: Proposal): string {
  if (p.table_name === "organisation_import") return th("changeLine", { key: "sha256", value: String(p.changes["sha256"] ?? "").slice(0, 12) });
  const names = new Map((org.tree?.nodes ?? []).map((n) => [n.id, `${n.code} ${n.name}`]));
  const show = (v: unknown): string => (typeof v === "string" ? (names.get(v) ?? v) : v === null ? "—" : String(v));
  return [...Object.entries(p.row_key), ...Object.entries(p.changes)]
    .map(([k, v]) => th("changeLine", { key: k, value: show(v) }))
    .join(" · ");
}

export function renderApprovals(): string {
  return guarded(() => {
    const all = org.approvals;
    if (all === null) return loadingState();
    const pending = all.filter((p) => p.decision === null);
    const decided = all.filter((p) => p.decision !== null).slice(0, 20);
    const edit = canEdit();
    const pendingItems = pending.map((p) => {
      const mine = p.proposed_by === org.me;
      const buttons = !edit
        ? ""
        : mine
          ? actions(button({ label: th("withdraw"), data: { orgDecide: `${p.id}:withdraw` }, variant: "secondary", disabled: !state.online }))
          : actions(
              button({ label: th("approve"), data: { orgDecide: `${p.id}:approve` }, disabled: !state.online }),
              button({ label: th("reject"), data: { orgDecide: `${p.id}:reject` }, variant: "secondary", disabled: !state.online }),
            );
      const metas = [
        th("proposedBy", { who: p.proposed_by_name, when: formatDateTime(p.proposed_at), reason: p.proposed_reason }),
        describeChanges(p),
      ];
      if (mine) metas.push(th("yours"));
      if (p.eligible_deciders === 0) metas.push(th("nobodyElse"));
      return listItem({
        name: `${th(`kind_${p.table_name}` as "kind_organisation_move")}${p.overdue ? ` · ${th("overdue")}` : ""}`,
        meta: metas,
        actions: buttons,
      });
    });
    const decidedItems = decided.map((p) =>
      listItem({
        name: th(`kind_${p.table_name}` as "kind_organisation_move"),
        meta: [
          th("decidedBy", { decision: t(`decision_${p.decision ?? "approved"}` as "decision_approved"), who: p.decided_by_name ?? "" }),
          describeChanges(p),
        ],
      }),
    );
    return `${section({
      heading: th("pendingHeading"),
      body: `${pendingItems.length === 0 ? notice("good", th("noPending")) : `<form id="org-decide-form">${list(pendingItems)}${edit ? reasonField("org-decide-reason") : ""}</form>`}`,
    })}${section({ heading: th("decidedHeading"), body: decidedItems.length === 0 ? notice("note", th("noDecided")) : list(decidedItems) })}`;
  });
}

// ---- actions ----------------------------------------------------------------------------

function value(name: string): string {
  const el = document.querySelector(`[name="${CSS.escape(name)}"]`);
  return el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement ? el.value.trim() : "";
}

/**
 * One write: the reason check every organisation write shares, then the request, then a reload.
 * A 202 is a proposal, said as such — the change has NOT happened yet, and a screen that said
 * "saved" for it would be the one place the app and the database disagree about the tree.
 */
async function write(
  method: string,
  path: string,
  body: Record<string, unknown>,
  after: () => Promise<void>,
): Promise<{ status: number; body: unknown } | null> {
  const transport = runtime.transport;
  if (transport === null) return null;
  const reason = typeof body["reason"] === "string" ? body["reason"] : "";
  if (reason.length < 10) {
    captureFormDraft();
    say("error", t("sayWhy"));
    render();
    return null;
  }
  const result = await transport.request(method, path, body);
  if (result.kind !== "ok") {
    captureFormDraft();
    say(result.kind === "network" ? "warn" : "error", result.kind === "network" ? t("noNetwork") : t("serverSaid", { detail: result.detail ?? String(result.status) }));
    render();
    return null;
  }
  clearFormDraft();
  say("good", result.status === 202 ? t("sentForApproval") : t("saved"));
  await after();
  return { status: result.status, body: result.body };
}

function lines(name: string): string[] {
  return value(name)
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

function needAll(...values: string[]): boolean {
  if (values.every((v) => v !== "")) return true;
  captureFormDraft();
  say("error", t("fillAll"));
  render();
  return false;
}

export function wireTree(root: HTMLElement): void {
  root.querySelector("#org-retry")?.addEventListener("click", () => void loadTree());
  root.querySelector("#org-show")?.addEventListener("click", () => void loadTree(value("org-on") || undefined));
  root.querySelector("#org-add-node")?.addEventListener("click", () => {
    const code = value("org-node-code");
    const name = value("org-node-name");
    if (!needAll(code, name)) return;
    const parentId = value("org-node-parent");
    const salesLineId = value("org-node-line");
    void write(
      "POST",
      "/v1/admin/organisation/nodes",
      {
        code,
        name,
        parentId: parentId === "" ? null : parentId,
        ...(parentId === "" && salesLineId !== "" ? { salesLineId } : {}),
        reason: value("org-node-reason"),
      },
      () => loadTree(),
    );
  });
  root.querySelector("#org-save-levels")?.addEventListener("click", () => {
    void write("PUT", "/v1/admin/organisation/levels", { en: lines("org-levels-en"), ar: lines("org-levels-ar"), reason: value("org-levels-reason") }, () => loadTree());
  });
  root.querySelector("#org-add-line")?.addEventListener("click", () => {
    const code = value("org-line-code").toUpperCase();
    const nameEn = value("org-line-name-en");
    const nameAr = value("org-line-name-ar");
    if (!needAll(code, nameEn, nameAr)) return;
    void write("POST", "/v1/admin/organisation/lines", { code, nameEn, nameAr, reason: value("org-line-reason") }, () => loadTree());
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-org-line-product]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["orgLineProduct"] ?? "";
      const item = value(`org-lp-item-${id}`);
      const from = value(`org-lp-from-${id}`);
      if (!needAll(item, from)) return;
      void write("POST", `/v1/admin/organisation/lines/${encodeURIComponent(id)}/products`, { erpItemId: item, validFrom: from, reason: value("org-lp-reason") }, () => loadTree());
    });
  }
}

export function wireNode(root: HTMLElement, id: string): void {
  const reload = (): Promise<void> => loadNode(id);
  const base = `/v1/admin/organisation/nodes/${encodeURIComponent(id)}`;
  root.querySelector("#org-retry")?.addEventListener("click", () => void reload());
  root.querySelector("#org-rename")?.addEventListener("click", () => {
    const name = value("org-rename-name");
    if (!needAll(name)) return;
    void write("PATCH", base, { name, reason: value("org-rename-reason") }, reload);
  });
  root.querySelector("#org-rep-search")?.addEventListener("click", () => {
    void (async () => {
      const transport = runtime.transport;
      if (transport === null) return;
      captureFormDraft();
      const result = await transport.request("GET", `/v1/admin/organisation/reps?q=${encodeURIComponent(value("org-rep-q"))}`);
      const data = result.kind === "ok" ? (result.body as { data?: unknown }).data : undefined;
      org.reps = Array.isArray(data) ? (data as Rep[]) : [];
      render();
    })();
  });
  root.querySelector("#org-assign")?.addEventListener("click", () => {
    const rep = value("org-person-rep");
    const from = value("org-person-from");
    if (!needAll(rep, from)) return;
    const to = value("org-person-to");
    void write(
      "POST",
      `${base}/people`,
      { repProfileId: rep, role: value("org-person-role"), validFrom: from, validTo: to === "" ? null : to, reason: value("org-person-reason") },
      reload,
    );
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-org-end]")) {
    b.addEventListener("click", () => {
      const assignment = b.dataset["orgEnd"] ?? "";
      void write(
        "POST",
        `/v1/admin/organisation/assignments/${encodeURIComponent(assignment)}/end`,
        { endOn: value("org-end-on"), reason: value("org-end-reason") },
        reload,
      );
    });
  }
  root.querySelector("#org-place-account")?.addEventListener("click", () => {
    const account = value("org-account-id");
    const from = value("org-account-from");
    if (!needAll(account, from)) return;
    void write("POST", `${base}/accounts`, { erpAccountId: account, validFrom: from, reason: value("org-account-reason") }, reload);
  });
  root.querySelector("#org-move")?.addEventListener("click", () => {
    const parent = value("org-move-parent");
    const from = value("org-move-from");
    if (!needAll(from)) return;
    void write("POST", `${base}/move`, { toParentId: parent === "" ? null : parent, effectiveFrom: from, reason: value("org-move-reason") }, reload);
  });
  root.querySelector("#org-close")?.addEventListener("click", () => {
    const on = value("org-close-on");
    if (!needAll(on)) return;
    const to = value("org-close-to");
    void write("POST", `${base}/close`, { closedOn: on, moveTo: to === "" ? null : to, reason: value("org-close-reason") }, reload);
  });
}

export function wireImport(root: HTMLElement): void {
  const file = root.querySelector<HTMLInputElement>('[name="org-import-file"]');
  file?.addEventListener("change", () => {
    const chosen = file.files?.[0];
    if (chosen === undefined) return;
    void chosen.text().then((text) => {
      const area = document.querySelector<HTMLTextAreaElement>('[name="org-import-csv"]');
      if (area !== null) area.value = text;
      captureFormDraft();
    });
  });
  const send = (dryRun: boolean): void => {
    const csv = value("org-import-csv");
    if (!needAll(csv)) return;
    // Captured before the request so the textarea survives the re-render that shows the report.
    captureFormDraft();
    void (async () => {
      const result = await write(
        "POST",
        "/v1/admin/organisation/import",
        { csv: `${csv}\n`, dryRun, reason: value("org-import-reason") },
        () => Promise.resolve(),
      );
      if (result === null) return;
      const body = result.body as { report?: ImportReport } & Partial<ImportReport>;
      org.reportProposed = result.status === 202;
      org.report = result.status === 202 ? (body.report ?? null) : (body as ImportReport);
      render();
    })();
  };
  root.querySelector("#org-import-dry")?.addEventListener("click", () => send(true));
  root.querySelector("#org-import-apply")?.addEventListener("click", () => send(false));
}

export function wireApprovals(root: HTMLElement): void {
  root.querySelector("#org-retry")?.addEventListener("click", () => void loadApprovals());
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-org-decide]")) {
    b.addEventListener("click", () => {
      const [id, act] = (b.dataset["orgDecide"] ?? "").split(":");
      if (id === undefined || (act !== "approve" && act !== "reject" && act !== "withdraw")) return;
      void write("POST", `/v1/admin/four-eyes/${encodeURIComponent(id)}/${act}`, { reason: value("org-decide-reason") }, async () => {
        await loadApprovals();
        if (act === "approve") await loadTree();
      });
    });
  }
}

/** For tests: the area's own state, reset. */
export function resetOrganisationForTest(): void {
  org.failed = null;
  org.tree = null;
  org.on = null;
  org.node = null;
  org.reps = [];
  org.report = null;
  org.reportProposed = false;
  org.approvals = null;
  org.me = "";
}
