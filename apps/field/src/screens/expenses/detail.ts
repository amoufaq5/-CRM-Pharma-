import {
  WithdrawResult,
  discardExpense,
  enqueueExpenseReceipt,
  enqueueExpenseSubmit,
  type ExpenseClaim,
  type ExpenseEntry,
  type ExpenseReceiptEntry,
  type TransportResult,
} from "@crm/client";

import { clearFormDraft } from "../../app/draft.js";
import { authorId, mintId } from "../../app/names.js";
import { runtime } from "../../app/runtime.js";
import { state } from "../../app/state.js";
import { drain } from "../../app/sync.js";
import { href, navigate } from "../../router.js";
import { render } from "../../shell/render.js";
import { actions, button, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { doctorLabelHtml, doctorMissing, knownDoctor } from "../doctors/directory.js";
import { doctorName } from "../doctors/model.js";
import { receiptFromFile } from "./capture.js";
import { t, th } from "./i18n.js";
import {
  base64Bytes,
  claimFromEntry,
  erpLines,
  managerActions,
  queuedFor,
  readableSize,
  repActions,
  stepKey,
  type ErpLine,
  type ManagerAction,
} from "./model.js";
import { expenses, loadDetail, loadMine, type ClaimDetail } from "./state.js";
import { categoryName, day, dayText, money, needsNetworkNote, stateBadge, whileLoading } from "./view.js";

/**
 * One claim, end to end: what was spent, the receipt, where it is, and — plainly — what the ERP
 * has done with it.
 *
 * A claim still on the phone is drawn from the queue; one the server holds, from the server. The
 * two are never mixed into one record, because the server's copy is the one decisions were made
 * against and the phone's is a promise to send.
 */
export function renderClaimDetail(id: string): string {
  const unsent = state.outbox.find((e): e is ExpenseEntry => e.kind === "expense" && e.id === id);
  if (unsent !== undefined) return renderUnsent(unsent);
  return whileLoading(expenses.detail[id] ?? { status: "idle" }, (d) => renderHeld(d), "expense-detail-retry");
}

// ---- a claim still on the phone -------------------------------------------------------------

function renderUnsent(entry: ExpenseEntry): string {
  const c = claimFromEntry(entry);
  const receipt = state.outbox.find(
    (e): e is ExpenseReceiptEntry => e.kind === "expense_receipt" && e.claimOf === entry.id,
  );
  const queued = queuedFor(state.outbox, entry.id);
  const refused = entry.state === "rejected";
  return [
    section({
      heading: th("detailHeading"),
      body: `${refused ? notice("error", th("unsentRefused", { reason: entry.lastReason ?? "" })) : notice("warn", th("unsent"))}${list([
        row("amountRow", money(c.amount, c.currency)),
        row("categoryRow", escapeHtml(categoryName(c.crm_category))),
        row("dateRow", day(c.incurred_on)),
        ...(entry.body.description ? [row("descriptionRow", escapeHtml(entry.body.description))] : []),
        ...(entry.body.erpAccountId ? [row("accountRow", escapeHtml(accountName(entry.body.erpAccountId)))] : []),
        ...(c.hcp_name !== null ? [row("hcpRow", escapeHtml(c.hcp_name))] : []),
      ])}`,
    }),
    section({
      heading: th("receiptHeading"),
      body: `${receipt !== undefined ? queuedReceipt(receipt) : notice("note", th("receiptNone"))}${receiptInput(false)}`,
    }),
    section({
      body: actions(
        queued.submit
          ? notice("note", th("submitWaiting"))
          : button({ id: "submit-expense", label: th("submitIt"), data: { claim: entry.id } }),
        button({ id: "discard-expense", label: th("deleteUnsent"), variant: "secondary", data: { claim: entry.id } }),
      ),
    }),
  ].join("");
}

function queuedReceipt(receipt: ExpenseReceiptEntry): string {
  const bytes = base64Bytes(receipt.body.contentBase64);
  return `<img class="receipt-preview" alt="" src="data:${escapeHtml(receipt.body.contentType)};base64,${escapeHtml(receipt.body.contentBase64)}" />${notice(
    receipt.state === "rejected" ? "error" : "note",
    receipt.state === "rejected"
      ? th("unsentRefused", { reason: receipt.lastReason ?? "" })
      : `${th("receiptQueued")} (<bdi>${escapeHtml(readableSize(bytes))}</bdi>)`,
  )}`;
}

// ---- a claim the server holds ---------------------------------------------------------------

function renderHeld(d: ClaimDetail): string {
  const c = d.claim;
  const viewer = authorId();
  const queued = queuedFor(state.outbox, c.id);
  const rep = repActions(c, viewer, queued);
  const mgr = managerActions(c, viewer, d.erp?.erpApproval ?? null);

  const summary = section({
    heading: th("detailHeading"),
    body: list([
      row("stateRow", stateBadge(c.state)),
      row("amountRow", money(c.amount, c.currency)),
      row("categoryRow", escapeHtml(categoryName(c.crm_category))),
      row("dateRow", day(c.incurred_on)),
      ...(c.description ? [row("descriptionRow", escapeHtml(c.description))] : []),
      ...(c.erp_account_id !== null ? [row("accountRow", escapeHtml(accountName(c.erp_account_id)))] : []),
      ...(c.hcp_name !== null ? [row("hcpRow", `${escapeHtml(c.hcp_name)} <bdi><code>${escapeHtml(c.erp_contact_id ?? "")}</code></bdi>`)] : []),
      ...currentNameRow(c.erp_contact_id, c.hcp_name),
      ...(c.erp_ledger_account_code !== null ? [row("ledgerRow", `<bdi><code>${escapeHtml(c.erp_ledger_account_code)}</code></bdi>`)] : []),
      ...(c.corrects_claim_id !== null ? [row("correctsRow", claimLink(c.corrects_claim_id))] : []),
      ...(c.correctedBy ? [row("correctedByRow", claimLink(c.correctedBy))] : []),
    ]),
  });

  const receipts = section({
    heading: th("receiptHeading"),
    body: `${receiptHistory(d)}${queued.receipt ? notice("note", th("receiptQueued")) : ""}${receiptControls(c, d, viewer, rep)}`,
  });

  const submit = rep.submit
    ? section({
        body: `${d.receipts.length === 0 && !queued.receipt ? notice("warn", th("submitNoReceipt")) : ""}${actions(
          button({ id: "submit-expense", label: th("submitIt"), data: { claim: c.id } }),
        )}`,
      })
    : queued.submit
      ? section({ body: notice("note", th("submitWaiting")) })
      : "";

  const erp =
    c.state === "posted" || c.state === "reimbursed" || c.state === "withdrawn"
      ? section({ heading: th("erpHeading"), body: renderErp(d) })
      : "";

  const decide = mgr.length > 0 ? section({ heading: th("managerHeading"), body: renderManagerActions(c, mgr, d) }) : "";

  const correct = rep.correct
    ? section({ body: actions(`<a class="button" href="${href("/expenses/new", {}, { corrects: c.id })}">${th("correctIt")}</a>`) })
    : "";

  return [summary, receipts, submit, erp, decide, correct].join("");
}

/**
 * Whether a photo can be taken here, and why not when it cannot.
 *
 * The server's rule, offered rather than discovered: a FIRST receipt while the claim is a draft or
 * with the manager, a REPLACEMENT (with a reason) only while it is a draft — an approver must not
 * approve one image having looked at another.
 */
function receiptControls(
  c: ExpenseClaim,
  d: ClaimDetail,
  viewer: string | null,
  rep: ReturnType<typeof repActions>,
): string {
  if (viewer !== c.rep_profile_id) return "";
  const has = d.receipts.length > 0;
  if (has && rep.replaceReceipt) return receiptInput(true);
  if (!has && rep.addReceipt) return receiptInput(false);
  if (c.state === "draft" || c.state === "submitted") return notice("note", th("receiptLocked"));
  return has ? notice("note", th("receiptLocked")) : notice("note", th("receiptLockedAdd"));
}

function receiptHistory(d: ClaimDetail): string {
  if (d.receipts.length === 0) return notice("note", th("receiptNone"));
  return list(
    d.receipts.map((r) =>
      listItem({
        name:
          r.superseded_by_attachment_id === null
            ? th("receiptCurrent", { size: readableSize(r.byte_size), date: dayText(r.uploaded_at.slice(0, 10)) })
            : th("receiptSuperseded", { reason: r.superseded_reason ?? "" }),
        meta: `<bdi><code>${escapeHtml(r.id.slice(0, 8))}</code></bdi> · ${day(r.uploaded_at)}`,
      }),
    ),
  );
}

/** The ERP's answer as sentences. A refusal says who can act and how. */
export function renderErp(d: ClaimDetail): string {
  if (d.erp === null) return notice("note", th("erpUnknown"));
  const { tone, lines } = erpLines(d.erp.erpApproval);
  return lines.map((line, i) => notice(i === 0 ? tone : "note", erpSentence(line))).join("");
}

export function erpSentence(line: ErpLine): string {
  switch (line.key) {
    case "erp_not_posted":
    case "erp_refused_next":
    case "erp_refused_second":
      return th(line.key);
    case "erp_approved_in_erp":
      return th(line.key, { date: line.date });
    case "erp_waiting":
    case "erp_waiting_second":
    case "erp_refused":
      return th(line.key, { step: t(stepKey(line.step)) });
    case "erp_refused_reason":
      return th(line.key, { reason: line.reason });
    case "erp_moved_by_hand":
      return th(line.key, { state: line.state });
    case "erp_withdrawn":
      return th(line.key, { date: line.date, reason: line.reason });
  }
}

function renderManagerActions(c: ExpenseClaim, acts: readonly ManagerAction[], d: ClaimDetail): string {
  const busy = expenses.busy === c.id;
  const disabled = busy || !state.online;
  const plain = acts
    .filter((a) => a !== "withdraw")
    .map((a) =>
      button({
        label: th(a === "retry" ? "retryErp" : a),
        data: a === "retry" ? { expenseRetry: d.erp?.erpApproval.stage === "refused_in_erp" ? d.erp.erpApproval.outboxId : "" } : { expenseDecide: a, claim: c.id },
        ...(a === "reject" ? { variant: "secondary" as const } : {}),
        disabled,
      }),
    );
  const withdraw = acts.includes("withdraw")
    ? `<form id="withdraw-form" data-claim="${escapeHtml(c.id)}">
        <h3>${th("withdrawHeading")}</h3>
        ${notice("note", th("withdrawNote"))}
        <label>${th("withdrawReason")}<textarea name="reason" maxlength="1000" minlength="10"></textarea></label>
        ${actions(button({ type: "submit", label: th("withdraw"), disabled }))}
      </form>`
    : "";
  return `${plain.length > 0 ? actions(...plain) : ""}${withdraw}${needsNetworkNote(state.online)}`;
}

// ---- shared bits ----------------------------------------------------------------------------

/**
 * The contact's CURRENT name in the ERP mirror, beside the name the claimant typed (docs/ADR-0022),
 * so an approver sees at once when the two disagree. Fetched from the server for this screen and
 * never kept on the phone, so it is unavailable with no signal — said, rather than left blank.
 */
function currentNameRow(contactId: string | null, typed: string | null): string[] {
  if (contactId === null || contactId === "") return [];
  const d = knownDoctor(contactId);
  if (d === null) {
    return [row("hcpCurrentRow", doctorMissing(contactId) ? doctorLabelHtml(contactId) : `<span class="meta">${th("hcpCurrentUnavailable")}</span>`)];
  }
  const name = doctorName(d);
  if (name === null) return [row("hcpCurrentRow", th("hcpNameWithheld"))];
  const same = typed !== null && name.trim().toLocaleLowerCase() === typed.trim().toLocaleLowerCase();
  return [row("hcpCurrentRow", `<bdi>${escapeHtml(name)}</bdi>${same ? ` · <span class="meta">${th("hcpCurrentSame")}</span>` : ` · <span class="meta">${th("hcpCurrentDiffers")}</span>`}`)];
}

function row(labelKey: Parameters<typeof th>[0], valueHtml: string): string {
  return listItem({ name: valueHtml, meta: th(labelKey) });
}

function claimLink(id: string): string {
  return `<a href="${href("/expenses/:id", { id })}"><bdi><code>${escapeHtml(id.slice(0, 8))}</code></bdi></a>`;
}

function accountName(id: string): string {
  return state.accounts.find((a) => a.erp_account_id === id)?.name ?? id;
}

function receiptInput(replacing: boolean): string {
  return `<form id="receipt-form">
    <label>${th("receiptTake")}<input name="photo" type="file" accept="image/*" capture="environment" /></label>
    ${replacing ? `<label>${th("receiptReplaceReason")}<input name="reason" type="text" maxlength="500" autocomplete="off" /></label>` : ""}
  </form>`;
}

// ---- wiring ---------------------------------------------------------------------------------

export function wireClaimDetail(id: string, root: HTMLElement): void {
  root.querySelector<HTMLInputElement>("#receipt-form input[name=photo]")?.addEventListener("change", (event) => {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    const reason = root.querySelector<HTMLInputElement>("#receipt-form input[name=reason]")?.value.trim() ?? null;
    if (file !== undefined) void attachReceipt(id, file, reason);
  });
  root.querySelector("#submit-expense")?.addEventListener("click", () => void submitClaim(id));
  root.querySelector("#discard-expense")?.addEventListener("click", () => void discardClaim(id));
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-expense-decide]")) {
    b.addEventListener("click", () => {
      const verb = b.dataset["expenseDecide"] as "approve" | "reject" | "post" | "reimburse" | undefined;
      if (verb !== undefined) void decide(id, verb);
    });
  }
  root.querySelector<HTMLButtonElement>("button[data-expense-retry]")?.addEventListener("click", (event) => {
    const outboxId = (event.currentTarget as HTMLButtonElement).dataset["expenseRetry"];
    if (outboxId) void retry(id, outboxId);
  });
  root.querySelector("#withdraw-form")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const reason = String(new FormData(event.target as HTMLFormElement).get("reason") ?? "");
    void withdraw(id, reason);
  });
  root.querySelector("#expense-detail-retry")?.addEventListener("click", () => void reload(id));
}

async function reload(id: string): Promise<void> {
  expenses.detail = { ...expenses.detail, [id]: { status: "loading" } };
  render();
  await loadDetail(id);
  render();
}

/** The current receipt of a claim the server holds, which a replacement supersedes. */
function currentReceiptId(id: string): string | null {
  const d = expenses.detail[id];
  if (d?.status !== "ready") return null;
  return d.value.receipts.find((r) => r.superseded_by_attachment_id === null)?.id ?? null;
}

async function attachReceipt(id: string, file: File, reason: string | null): Promise<void> {
  const store = runtime.store;
  const author = authorId();
  if (store === null) return;
  if (author === null) {
    say("error", t("noAuthor"));
    render();
    return;
  }
  const replacing = currentReceiptId(id);
  if (replacing !== null && (reason === null || reason === "")) {
    say("error", t("receiptReasonRequired"));
    render();
    return;
  }
  const photo = await receiptFromFile(file);
  if (!photo.ok) {
    say("error", t(photo.reason === "too_big" ? "receiptTooBig" : "receiptUnreadable"));
    render();
    return;
  }
  state.outbox = enqueueExpenseReceipt(
    state.outbox,
    {
      id: mintId(),
      contentType: photo.contentType,
      contentBase64: photo.base64,
      ...(replacing !== null && reason !== null ? { supersedes: { attachmentId: replacing, reason } } : {}),
    },
    Date.now(),
    { createdBy: author, claimOf: id },
  );
  await store.replaceOutbox(state.outbox);
  clearFormDraft();
  say("good", t("receiptQueued"));
  render();
  void drain({ manual: false });
}

async function submitClaim(id: string): Promise<void> {
  const store = runtime.store;
  const author = authorId();
  if (store === null) return;
  if (author === null) {
    say("error", t("noAuthor"));
    render();
    return;
  }
  state.outbox = enqueueExpenseSubmit(state.outbox, Date.now(), { createdBy: author, claimOf: id });
  await store.replaceOutbox(state.outbox);
  say("good", t("submitQueued"));
  render();
  void drain({ manual: false });
}

async function discardClaim(id: string): Promise<void> {
  const store = runtime.store;
  if (store === null) return;
  state.outbox = discardExpense(state.outbox, id);
  await store.replaceOutbox(state.outbox);
  say("good", t("discarded"));
  navigate("/expenses");
}

/** Shows what a direct (not queued) action came back with, and reads the claim again on success. */
async function afterAction(id: string, result: TransportResult, success: () => string): Promise<void> {
  if (result.kind === "ok") {
    say("good", success());
    await Promise.all([loadDetail(id), loadMine()]);
  } else {
    say(
      result.kind === "network" ? "warn" : "error",
      result.kind === "network" ? t("needsNetwork") : t("serverSaid", { detail: result.detail ?? String(result.status) }),
    );
  }
  expenses.busy = null;
  render();
}

async function decide(id: string, verb: "approve" | "reject" | "post" | "reimburse"): Promise<void> {
  const transport = runtime.transport;
  if (transport === null || expenses.busy !== null) return;
  expenses.busy = id;
  render();
  await afterAction(id, await transport.decideExpense(id, verb), () => t(`decided_${verb}`));
}

async function retry(id: string, outboxId: string): Promise<void> {
  const transport = runtime.transport;
  if (transport === null || expenses.busy !== null) return;
  expenses.busy = id;
  render();
  await afterAction(id, await transport.retryErpWrite(outboxId), () => t("retried"));
}

async function withdraw(id: string, reason: string): Promise<void> {
  const transport = runtime.transport;
  if (transport === null || expenses.busy !== null) return;
  if (reason.trim().length < 10) {
    say("error", t("withdrawShort"));
    render();
    return;
  }
  expenses.busy = id;
  render();
  const result = await transport.withdrawExpense(id, reason.trim());
  await afterAction(id, result, () => {
    const parsed = result.kind === "ok" ? WithdrawResult.safeParse(result.body) : null;
    if (parsed === null || !parsed.success) return t("withdrawn");
    const left = parsed.data.erpRecordLeftIn;
    return `${t("withdrawn")} ${t(`withdrawnLeft_${left}`, { id: parsed.data.erpExpenseId ?? "", state: parsed.data.erpRecordState ?? "" })}`;
  });
  clearFormDraft();
}
