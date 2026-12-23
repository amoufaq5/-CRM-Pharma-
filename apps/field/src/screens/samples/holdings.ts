import { clearFormDraft } from "../../app/draft.js";
import { state } from "../../app/state.js";
import { ago, formatDate, formatDecimal } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { actions, button, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { clearMessage, say } from "../../ui/toast.js";
import { href } from "../../router.js";
import { th as custodyTh } from "./custody/i18n.js";
import { linkButton } from "./custody/parts.js";
import { t, th } from "./i18n.js";
import { pad } from "./pad.js";

/** Today as YYYY-MM-DD, which is how the server writes an expiry date. */
export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/** The expiry part of a lot's meta line: " · expires 2026-03-01 — EXPIRED". */
export function expiryMeta(expiryDate: string | null, expired: boolean): string {
  if (expiryDate === null) return "";
  return `${th("expires", { date: formatDate(expiryDate) })}${expired ? th("expired") : ""}`;
}

/**
 * Why a count cannot be started, or null when one can. Plain text.
 *
 * Said on the screen rather than discovered as a refusal. `uq_sample_count_one_open`
 * permits one open count per rep, so both of these are states the rep can see and settle —
 * and neither is guessable from a button that has simply stopped working.
 */
export function countBlocked(): string | null {
  if (state.outbox.some((e) => e.kind === "count")) return t("countBlockedQueued");
  const mine = state.me?.repProfileId ?? null;
  if (state.counts.some((c) => c.status === "open" && (mine === null || c.rep_profile_id === mine))) {
    return t("countBlockedOpen");
  }
  // 0180 (docs/ADR-0018): a count waiting for a manager holds the one-open-count slot too.
  if (state.counts.some((c) => c.status === "awaiting_approval" && (mine === null || c.rep_profile_id === mine))) {
    return t("countBlockedAwaiting");
  }
  return null;
}

export function renderHoldings(): string {
  if (state.holdings.length === 0) {
    return section({
      heading: th("holdingsHeading"),
      body: notice("note", `${th("holdingsNone")}${state.online ? "" : th("holdingsNoneOffline")}. ${th("holdingsNoneNote")}`),
    });
  }
  const now = today();
  const blocked = countBlocked();
  return section({
    heading: th("holdingsHeadingCount", { count: state.holdings.length }),
    body: `${list(
      state.holdings.map((h) => {
        // Expiry is the one fact a rep must not have to work out: disbursing an expired
        // lot is refused by the database, and finding that out through a queued refusal
        // hours later is the worst way to learn it.
        const expired = h.expiry_date !== null && h.expiry_date <= now;
        const empty = Number(h.quantity_on_hand) <= 0;
        return listItem({
          name: `${escapeHtml(h.lot_number)} · ${escapeHtml(h.erp_item_id)}`,
          meta: `${th("onHand", { quantity: formatDecimal(h.quantity_on_hand) })}${expiryMeta(h.expiry_date, expired)}${
            Number(h.quantity_in_transit) > 0 ? th("inTransit", { quantity: formatDecimal(h.quantity_in_transit) }) : ""
          }`,
          ...(expired ? { metaTone: "error" as const } : {}),
          actions: [
            // A controlled lot is handed over unit by unit, which the hand-over SCREEN can do
            // (it names the serials) and the quick form cannot — so the button goes there.
            h.controlled === true
              ? expired || empty
                ? button({ label: th("disburse"), disabled: true })
                : linkButton(href("/samples/hand-over/:lotId", { lotId: h.lot_id }), th("disburse"), "primary")
              : button({ label: th("disburse"), data: { disburse: h.lot_id }, disabled: expired || empty }),
            button({ label: th("transfer"), variant: "secondary", data: { transfer: h.lot_id }, disabled: empty }),
            button({ label: th("writeOff"), variant: "secondary", data: { writeOff: h.lot_id }, disabled: empty }),
            button({ label: th("sendBack"), variant: "secondary", data: { return: h.lot_id }, disabled: empty }),
          ].join(""),
        });
      }),
    )}${actions(button({ id: "start-count", label: th("countMySamples"), variant: "secondary", disabled: blocked !== null }))}${
      blocked !== null ? notice("note", escapeHtml(blocked)) : ""
    }`,
  });
}

/**
 * What this rep must get rid of, and by when.
 *
 * Three states per row, and naming them is the whole value of the section:
 *
 *   - a deadline still ahead, or already past (the server's own `status` and `days_overdue`);
 *   - a write-off QUEUED on this device, so the rep does not do it twice — the second would
 *     be refused for insufficient stock, or worse, succeed against a different carton;
 *   - the material GONE but the obligation still open, because the nightly sweep is what
 *     closes it. That lag is real and the screen says so rather than showing a deadline for
 *     something already dealt with. The record itself is not late: 0057 made the sweep
 *     record the date the material actually left.
 */
export function renderObligations(now: number): string {
  if (state.obligations.length === 0) return "";
  const queued = new Set(
    state.outbox.filter((e) => e.kind === "write_off").map((e) => (e.kind === "write_off" ? e.body.lotId : "")),
  );
  return section({
    heading: th("obligationsHeading", { count: state.obligations.length }),
    body: `${notice("note", th("obligationsNote", { ago: ago(state.cachedAt, now) }))}${list(
      state.obligations.map((o) => {
        const gone = Number(o.quantity_on_hand) <= 0;
        const pending = queued.has(o.lot_id);
        const where = gone
          ? t("obligationDealtWith")
          : pending
            ? t("obligationQueued")
            : o.days_overdue > 0
              ? t("obligationOverdue", { count: o.days_overdue })
              : t("obligationDue", { date: formatDate(o.due_by), count: Math.abs(o.days_overdue) });
        return listItem({
          name: `${escapeHtml(o.lot_number)} · ${escapeHtml(o.erp_item_id)}`,
          meta: th("obligationMeta", {
            quantity: formatDecimal(o.quantity_on_hand),
            date: formatDate(o.expired_on),
            state: where,
          }),
          ...(o.days_overdue > 0 && !gone && !pending ? { metaTone: "error" as const } : {}),
          actions: `${
            gone || pending
              ? ""
              : `${button({ label: th("disposeOfIt"), data: { writeOff: o.lot_id } })}${button({
                  label: th("sendBack"),
                  variant: "secondary",
                  data: { return: o.lot_id },
                })}`
          }${linkButton(href("/samples/obligations/:lotId", { lotId: o.lot_id }), custodyTh("obligationHistory"))}`,
        });
      }),
    )}`,
  });
}

/** The buttons on a holding or an obligation row open the matching form. */
export function wireHoldings(root: HTMLElement): void {
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-disburse]")) {
    b.addEventListener("click", () => {
      const lotId = b.dataset["disburse"];
      state.disbursing = state.holdings.find((h) => h.lot_id === lotId) ?? null;
      clearMessage();
      // A fresh form starts blank. Every exit from the form already clears this, so the
      // line is belt and braces — but it keeps the invariant local to the form's opening
      // rather than resting on every path out of it staying correct.
      pad.forgetSignature();
      render();
    });
  }

  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-return]")) {
    b.addEventListener("click", () => {
      const lotId = b.dataset["return"];
      const holding = state.holdings.find((h) => h.lot_id === lotId) ?? null;
      if (holding === null) {
        say("warn", t("noBalanceCached"));
        render();
        return;
      }
      clearFormDraft();
      state.returning = holding;
      clearMessage();
      render();
    });
  }

  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-write-off]")) {
    b.addEventListener("click", () => {
      const lotId = b.dataset["writeOff"];
      const holding = state.holdings.find((h) => h.lot_id === lotId) ?? null;
      if (holding === null) {
        // An obligation for a lot this device has no holding for. It can happen: the
        // obligation list and the holdings are two reads, and a write-off needs the
        // quantity, so this says so rather than opening a form with no balance in it.
        say("warn", t("noBalanceCached"));
        render();
        return;
      }
      clearFormDraft();
      state.writingOff = {
        holding,
        // Which button was pressed decides the default KIND, because the two entry points
        // mean different things: from a disposal obligation it is expired stock, and from
        // the stock list it is usually something damaged.
        because: state.obligations.some((o) => o.lot_id === lotId) ? "expired" : "chosen",
      };
      clearMessage();
      render();
    });
  }

  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-transfer]")) {
    b.addEventListener("click", () => {
      const lotId = b.dataset["transfer"];
      state.transferring = state.holdings.find((h) => h.lot_id === lotId) ?? null;
      clearFormDraft();
      clearMessage();
      render();
    });
  }

  root.querySelector("#start-count")?.addEventListener("click", () => {
    state.counting = true;
    clearFormDraft();
    clearMessage();
    render();
  });
}
