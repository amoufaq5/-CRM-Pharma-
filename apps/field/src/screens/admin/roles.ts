import type { ConfigProposal } from "@crm/client";

import { send, valueOf } from "../../app/remote.js";
import { isAdministrator } from "../../app/roles.js";
import { state } from "../../app/state.js";
import { clearFormDraft } from "../../app/draft.js";
import { formatDate } from "../../i18n/format.js";
import { href } from "../../router.js";
import { render } from "../../shell/render.js";
import { button, emptyState, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { renderRemote, type RemoteWords } from "../../ui/remote-view.js";
import { say } from "../../ui/toast.js";
import { formValues, isReason, onSubmit } from "./forms.js";
import { t, th } from "./i18n.js";
import { admin, loadRoles } from "./state.js";
import { ROLE_NAMES, ROLE_TABLE, type FourEyesRule, type RoleGrant } from "./wire.js";

/**
 * Who holds which role, who the administrators are, granting and revoking (0023).
 *
 * THE FOUR-EYES RULES ARE READ, NOT ASSUMED. `GET /v1/four-eyes-rules` is the database's own
 * register of which changes take two people, and this screen shows it rather than carrying a
 * copy: a grant a rule covers is shown as needing a second person before it is sent, and a
 * grant the server answers with 202 is shown as PENDING APPROVAL — not as done, and not as a
 * refusal, because it is neither. No rule names `crm.rep_role` today (0023's own guard is that
 * nobody grants themselves a role, which the database enforces), so in practice a grant is one
 * signature; the screen says that too, from the register, rather than promising it.
 *
 * Revoking the last administrator is refused by the database. The screen warns before it, from
 * the administrators list, and still lets the server have the last word.
 */

const REASON_LIMIT = 500;

const words = (): RemoteWords => ({
  network: t("noNetworkRead"),
  forbidden: t("notAllowed"),
  mismatch: t("mismatch"),
  serverSaid: (detail) => t("serverSaid", { detail }),
});

export function roleLabel(role: string): string {
  return role === "administrator"
    ? t("role_administrator")
    : role === "compliance"
      ? t("role_compliance")
      : role === "sales_operations"
        ? t("role_sales_operations")
        : role === "marketing"
          ? t("role_marketing")
          : role;
}

function directionLabel(direction: string): string {
  return direction === "any_change"
    ? t("direction_any_change")
    : direction === "to_true"
      ? t("direction_to_true")
      : direction === "to_false"
        ? t("direction_to_false")
        : direction === "increase"
          ? t("direction_increase")
          : direction === "decrease"
            ? t("direction_decrease")
            : direction;
}

/** The register's rules that cover granting a role, if any. Exported for the test. */
export function roleRules(rules: readonly FourEyesRule[]): readonly FourEyesRule[] {
  return rules.filter((r) => r.table_name === ROLE_TABLE);
}

/** Proposals waiting on a second person that are about role grants. Exported for the test. */
export function pendingRoleProposals(proposals: readonly ConfigProposal[]): readonly ConfigProposal[] {
  return proposals.filter((p) => p.table_name === ROLE_TABLE && (p.decision === null || p.decision === undefined));
}

function grantRow(grant: RoleGrant, canManage: boolean): string {
  const period =
    grant.valid_to === null
      ? th("validFromOpen", { from: formatDate(grant.valid_from) })
      : th("validFromTo", { from: formatDate(grant.valid_from), to: formatDate(grant.valid_to) });
  const metas = [
    `<span class="chip ${grant.in_force ? "good" : ""}">${grant.in_force ? th("inForce") : th("notInForce")}</span>${period}`,
    th("grantedBy", { name: grant.granted_by_name, date: formatDate(grant.granted_at) }),
  ];
  if (grant.grant_reason !== null && grant.grant_reason !== "") metas.push(th("grantedReason", { reason: grant.grant_reason }));
  if (grant.revoked_by_name !== null && grant.revoked_at !== null) {
    metas.push(th("revokedBy", { name: grant.revoked_by_name, date: formatDate(grant.revoked_at) }));
    if (grant.revoke_reason !== null && grant.revoke_reason !== "") metas.push(th("revokedReason", { reason: grant.revoke_reason }));
  }
  const revocable = canManage && grant.revoked_at === null && (grant.valid_to === null || grant.in_force);
  const extra = revocable
    ? `<label>${th("revokeReason")}
        <input type="text" name="revoke-reason-${escapeHtml(grant.id)}" maxlength="${String(REASON_LIMIT)}"
               placeholder="${escapeHtml(t("revokePlaceholder"))}" />
      </label>`
    : "";
  return listItem({
    name: `${escapeHtml(grant.rep_display_name)} — ${escapeHtml(roleLabel(grant.role))}`,
    meta: metas,
    extra,
    ...(revocable
      ? { actions: button({ label: th("revoke"), variant: "secondary", data: { revokeGrant: grant.id }, disabled: !state.online }) }
      : {}),
  });
}

function renderAdministrators(): string {
  return section({
    heading: th("administratorsHeading", { count: valueOf(admin.administrators)?.data.length ?? 0 }),
    body: renderRemote(admin.administrators, words(), (d) =>
      d.data.length === 0
        ? notice("error", th("administratorsNone"))
        : `${list(
            d.data.map((h) =>
              listItem({
                name: `${escapeHtml(h.display_name)}${state.me?.repProfileId === h.rep_profile_id ? th("you") : ""}`,
                meta: `<bdi>${escapeHtml(h.employee_number)}</bdi> · ${th("validFromOpen", { from: formatDate(h.valid_from) })}`,
              }),
            ),
          )}${d.data.length === 1 ? notice("warn", th("lastAdministrator")) : ""}`,
    ),
  });
}

function renderGrants(canManage: boolean): string {
  const count = valueOf(admin.grants)?.data.length ?? 0;
  const toggle = `<div class="actions">
    <a class="button${admin.includeEnded ? " secondary" : ""}" href="${href("/admin/roles")}" aria-pressed="${admin.includeEnded ? "false" : "true"}">${th("showCurrent")}</a>
    <a class="button${admin.includeEnded ? "" : " secondary"}" href="${href("/admin/roles", {}, { ended: "1" })}" aria-pressed="${admin.includeEnded ? "true" : "false"}">${th("showEnded")}</a>
  </div>`;
  return section({
    heading: admin.includeEnded ? th("grantsEndedHeading", { count }) : th("grantsHeading", { count }),
    body: `${toggle}${renderRemote(admin.grants, words(), (d) =>
      d.data.length === 0 ? emptyState(th("grantsNone")) : `<form id="revoke-form">${list(d.data.map((g) => grantRow(g, canManage)))}</form>`,
    )}`,
  });
}

function renderPending(): string {
  const proposals = pendingRoleProposals(valueOf(admin.pending)?.data ?? []);
  if (proposals.length === 0) return "";
  return section({
    heading: th("pendingHeading", { count: proposals.length }),
    body: `${list(
      proposals.map((p) =>
        listItem({
          name: `<span class="chip warn">${th("pendingChip")}</span>${escapeHtml(
            Object.entries(p.changes)
              .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
              .join(" · "),
          )}`,
          meta: `${escapeHtml(p.proposed_by_name)} · ${escapeHtml(formatDate(p.proposed_at))} · ${escapeHtml(p.proposed_reason)}`,
        }),
      ),
    )}${notice("note", `${th("pendingNote")} <a href="${href("/config")}">${th("configMenu")}</a>`)}`,
  });
}

function renderGrantForm(): string {
  const directory = valueOf(admin.directory)?.data ?? [];
  const rules = roleRules(valueOf(admin.rules)?.data ?? []);
  const needsTwo =
    rules.length === 0
      ? notice("note", th("grantOneSignature"))
      : rules.map((r) => notice("warn", th("grantNeedsTwo", { role: roleLabel(r.role), note: r.note }))).join("");
  if (directory.length === 0) {
    return section({
      heading: th("grantHeading"),
      body: `${renderRemote(admin.directory, words(), () => notice("note", th("noDirectory")))}`,
    });
  }
  const me = state.me?.repProfileId;
  const options = directory
    .map(
      (d) =>
        `<option value="${escapeHtml(d.rep_profile_id)}"${d.rep_profile_id === me ? " disabled" : ""}>${escapeHtml(d.display_name)} — ${escapeHtml(
          d.employee_number,
        )}${d.rep_profile_id === me ? escapeHtml(t("you")) : ""}</option>`,
    )
    .join("");
  const roleOptions = ROLE_NAMES.map((r) => `<option value="${r}">${escapeHtml(roleLabel(r))}</option>`).join("");
  return section({
    heading: th("grantHeading"),
    body: `<form id="grant-form">
      <label>${th("grantWho")}
        <select name="repProfileId"><option value="">${th("grantChoose")}</option>${options}</select>
      </label>
      <label>${th("grantRole")}<select name="role">${roleOptions}</select></label>
      <div class="row">
        <label>${th("grantFrom")}<input type="date" name="validFrom" /></label>
        <label>${th("grantTo")}<input type="date" name="validTo" /></label>
      </div>
      <label>${th("grantReason")}
        <input type="text" name="reason" maxlength="${String(REASON_LIMIT)}" placeholder="${escapeHtml(t("grantReasonPlaceholder"))}" />
      </label>
      ${needsTwo}
      <div class="actions">${button({ label: th("grantSubmit"), type: "submit", disabled: !state.online })}</div>
    </form>`,
  });
}

function renderRules(): string {
  const rules = valueOf(admin.rules)?.data ?? [];
  return `<details class="disclose"><summary>${th("rulesHeading")}</summary>${
    rules.length === 0
      ? notice("note", th("rulesNone"))
      : list(
          rules.map((r) =>
            listItem({
              name: th("ruleLine", { table: r.table_name, column: r.column_name, direction: directionLabel(r.direction), role: roleLabel(r.role) }),
              meta: escapeHtml(r.note),
            }),
          ),
        )
  }${notice("note", th("rulesNote"))}</details>`;
}

/** `/admin/roles`. Read-only for a compliance officer; an administrator manages. */
export function renderRolesPage(): string {
  const canManage = isAdministrator();
  return `${renderAdministrators()}${renderPending()}${canManage ? renderGrantForm() : ""}${renderGrants(canManage)}${section({
    body: renderRules(),
  })}`;
}

export function wireRoles(root: HTMLElement): void {
  onSubmit(root, "grant-form", (form) => void grant(formValues(form)));
  for (const b of root.querySelectorAll<HTMLButtonElement>("button[data-revoke-grant]")) {
    b.addEventListener("click", () => {
      const id = b.dataset["revokeGrant"];
      if (id === undefined) return;
      const field = root.querySelector<HTMLInputElement>(`[name="revoke-reason-${CSS.escape(id)}"]`);
      void revoke(id, field?.value.trim() ?? "");
    });
  }
}

const reloadOptions = (): { canManage: boolean; canSeeProposals: boolean } => ({
  canManage: isAdministrator(),
  canSeeProposals: true,
});

/**
 * Grant a role. 201 is a grant in force (or starting on the date given); 202 is a proposal a
 * second person must approve, said as exactly that.
 */
export async function grant(values: Record<string, string>): Promise<void> {
  if ((values["repProfileId"] ?? "") === "") {
    say("error", t("chooseRep"));
    render();
    return;
  }
  const reason = values["reason"] ?? "";
  if (!isReason(reason) || reason.length > REASON_LIMIT) {
    say("error", t("sayWhy"));
    render();
    return;
  }
  const body = {
    repProfileId: values["repProfileId"],
    role:
      values["role"] === "compliance" || values["role"] === "sales_operations" || values["role"] === "marketing"
        ? values["role"]
        : "administrator",
    ...(values["validFrom"] !== undefined && values["validFrom"] !== "" ? { validFrom: values["validFrom"] } : {}),
    ...(values["validTo"] !== undefined && values["validTo"] !== "" ? { validTo: values["validTo"] } : {}),
    reason,
  };
  const outcome = await send("POST", "/v1/admin/roles", body);
  if (outcome.kind === "ok") {
    clearFormDraft();
    say("good", outcome.status === 202 ? t("grantPending") : t("granted"));
    await loadRoles(reloadOptions());
    return;
  }
  say(outcome.kind === "network" ? "warn" : "error", outcome.kind === "network" ? t("noNetwork") : t("serverSaid", { detail: outcome.detail }));
  render();
}

/** End a grant. The grant stays on record with an end date, a revoker and the reason. */
export async function revoke(grantId: string, reason: string): Promise<void> {
  if (!isReason(reason) || reason.length > REASON_LIMIT) {
    say("error", t("sayWhy"));
    render();
    return;
  }
  const outcome = await send("POST", `/v1/admin/roles/${encodeURIComponent(grantId)}/revoke`, { reason });
  if (outcome.kind === "ok") {
    clearFormDraft();
    say("good", outcome.status === 202 ? t("grantPending") : t("revoked"));
    await loadRoles(reloadOptions());
    return;
  }
  say(outcome.kind === "network" ? "warn" : "error", outcome.kind === "network" ? t("noNetwork") : t("serverSaid", { detail: outcome.detail }));
  render();
}
