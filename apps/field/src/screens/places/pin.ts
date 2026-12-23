import { authorId } from "../../app/names.js";
import { clearFormDraft } from "../../app/draft.js";
import { state } from "../../app/state.js";
import { formatDateTime } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { actions, button, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";
import type { Place } from "./model.js";
import { call, distanceText, failed, mapsLink, needsNetwork, pinBody, pinFields, seg } from "./shared.js";

/**
 * One place's pin, for a doctor's practice or a pharmacy: where it is, who put it there, the
 * move waiting for a decision, and the form that pins it (first time) or proposes moving it.
 *
 * The rule the form follows is the database's (0135): a place with no pin is pinned at once by
 * whoever is there; a pin is MOVED only by a proposal somebody else approves. The screen does not
 * try to tell the two apart beforehand — the server answers 201 for a pin and 202 for a proposal
 * and the screen says which happened.
 */
export function renderPin(place: Place | null, prefix: string, heading: string): string {
  const facts =
    place === null
      ? notice("note", th("noLocation"))
      : `<p><bdi dir="ltr">${escapeHtml(`${place.latitude.toFixed(6)}, ${place.longitude.toFixed(6)}`)}</bdi>${
          place.accuracyM !== null ? ` · ${th("accuracyLine", { distance: distanceText(place.accuracyM) })}` : ""
        }${place.address !== null ? `<br/><bdi>${escapeHtml(place.address)}</bdi>` : ""}</p>
        <p class="meta">${th("pinLine", { name: place.capturedBy.name, when: formatDateTime(place.capturedAt) })}${
          place.moved ? ` · ${th("pinMoved")}` : ""
        }</p>${actions(mapsLink(place.latitude, place.longitude))}`;

  const pending = place?.pendingChange ?? null;
  const pendingBlock =
    pending === null
      ? ""
      : `${notice("warn", th("pendingMove", { distance: distanceText(pending.distanceMovedM), reason: pending.reason }))}${
          pending.proposedBy.id === authorId()
            ? actions(button({ label: th("withdraw"), variant: "secondary", data: { placesWithdraw: pending.id }, disabled: !state.online }))
            : ""
        }`;

  // While a move is waiting, a second one is refused by the database (one pending per place), so
  // the form is not offered: the proposer withdraws, or a manager decides, first.
  const form =
    pending !== null
      ? ""
      : `<form id="${prefix}-form">${pinFields(prefix, { withReason: place !== null })}${actions(
          button({ id: `${prefix}-save`, label: place === null ? th("pinHere") : th("moveHere"), disabled: !state.online }),
        )}</form>`;

  return section({ heading, body: `${facts}${pendingBlock}${form}` });
}

/**
 * Sends the pin form to `path` (a PUT) and reloads with `reload` on success. A move without a
 * reason is caught here, before the round trip, with the same sentence the server would send.
 */
export async function savePin(
  prefix: string,
  path: string,
  hasPin: boolean,
  reload: () => Promise<void>,
  extra: Readonly<Record<string, unknown>> = {},
): Promise<void> {
  if (needsNetwork()) return;
  const body = pinBody(prefix);
  if (body === null) {
    failed({ text: t("needCoordinates"), status: 0 });
    return;
  }
  if (hasPin && (typeof body["reason"] !== "string" || body["reason"].length < 10)) {
    failed({ text: t("moveNeedsReason"), status: 0 });
    return;
  }
  const answer = await call<{ outcome: "set" | "proposed" }>("PUT", path, { ...body, ...extra });
  if (!answer.ok) {
    failed(answer);
    return;
  }
  clearFormDraft();
  say("good", answer.body.outcome === "set" ? t("pinSet") : t("moveProposed"));
  await reload();
}

export async function decideChange(id: string, action: "approve" | "reject" | "withdraw", reason: string, reload: () => Promise<void>): Promise<void> {
  if (needsNetwork()) return;
  const answer = await call("POST", `/v1/place-changes/${seg(id)}/${action}`, reason !== "" ? { reason } : {});
  if (!answer.ok) {
    failed(answer);
    return;
  }
  clearFormDraft();
  say("good", t("decided"));
  await reload();
  render();
}
