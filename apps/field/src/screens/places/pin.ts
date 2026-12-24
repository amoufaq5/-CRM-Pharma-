import { authorId, mintId } from "../../app/names.js";
import { clearFormDraft } from "../../app/draft.js";
import { state } from "../../app/state.js";
import { ago, formatDateTime } from "../../i18n/format.js";
import { render } from "../../shell/render.js";
import { actions, button, list, listItem, notice, section } from "../../ui/components.js";
import { escapeHtml } from "../../ui/html.js";
import { say } from "../../ui/toast.js";
import { t, th } from "./i18n.js";
import { moveTimes, pinHistory, type Place, type PlaceChange } from "./model.js";
import { cachePin, queuePin, type PinTarget, type SeenPin } from "./offline.js";
import { call, distanceText, failed, mapsLink, needsNetwork, pinBody, pinFields, seg } from "./shared.js";

/**
 * One place's pin, for a doctor's practice or a pharmacy: where it is, who put it there, the
 * move waiting for a decision, how it got there, and the form that pins it (first time) or
 * proposes moving it.
 *
 * The rule the form follows is the database's (0135): a place with no pin is pinned at once by
 * whoever is there; a pin is MOVED only by a proposal somebody else approves. The screen does not
 * try to tell the two apart beforehand — the server answers 201 for a pin and 202 for a proposal
 * and the screen says which happened.
 *
 * WITH NO SIGNAL (docs/ADR-0020) the same form queues the capture in the outbox, saying what the
 * device saw — the pin as it was last loaded here, or none — and the server decides it when the
 * signal returns, against the register as it is then.
 */

/** What the pin card shows: the server's pin, or (offline) the device's last copy of it. */
export type PinShown =
  | { readonly from: "server"; readonly place: Place | null }
  | { readonly from: "device"; readonly pin: SeenPin | null; readonly at: number }
  | { readonly from: "unknown" };

/** The pin a capture is measured against: what the rep is looking at when they press the button. */
export function seenOf(shown: PinShown): SeenPin | null {
  if (shown.from === "server") {
    const p = shown.place;
    return p === null ? null : { latitude: p.latitude, longitude: p.longitude, accuracyM: p.accuracyM, address: p.address };
  }
  return shown.from === "device" ? shown.pin : null;
}

function coordinates(p: { latitude: number; longitude: number; accuracyM: number | null; address: string | null }): string {
  return `<p><bdi dir="ltr">${escapeHtml(`${p.latitude.toFixed(6)}, ${p.longitude.toFixed(6)}`)}</bdi>${
    p.accuracyM !== null ? ` · ${th("accuracyLine", { distance: distanceText(p.accuracyM) })}` : ""
  }${p.address !== null ? `<br/><bdi>${escapeHtml(p.address)}</bdi>` : ""}</p>`;
}

/** When a proposed move was captured, and when it reached the server if it waited on a device (0226). */
export function moveTimesLine(c: Pick<PlaceChange, "proposedAt" | "capturedAt">): string {
  const times = moveTimes(c);
  return `<p class="meta">${th("historyMoveCaptured", { when: formatDateTime(times.capturedAt) })}${
    times.receivedLater !== null ? ` · ${th("historyMoveReceived", { when: formatDateTime(times.receivedLater) })}` : ""
  }</p>`;
}

/** How the pin got where it is, oldest first: its first capture or import, then every move. */
function renderHistory(place: Place): string {
  const lines = pinHistory(place).map((line) => {
    switch (line.kind) {
      case "captured":
        return listItem({
          name: th("historyCaptured", { name: line.by, when: formatDateTime(line.at) }),
          ...(line.receivedLater !== null ? { meta: th("historyOffline", { when: formatDateTime(line.receivedLater) }) } : {}),
        });
      case "imported":
        return listItem({
          name: th("historyImported", { name: line.by, when: formatDateTime(line.at) }),
          meta: line.reason === null ? th("historyNoReason") : th("historyReason", { reason: line.reason }),
        });
      case "change":
        return listItem({
          name: th(line.status === "approved" ? "historyApproved" : line.status === "rejected" ? "historyRejected" : "historyWithdrawn", {
            distance: distanceText(line.distanceM),
            name: line.by,
            when: formatDateTime(line.at),
          }),
          meta: [
            th("historyMoveCaptured", { when: formatDateTime(line.capturedAt) }),
            ...(line.receivedLater !== null ? [th("historyMoveReceived", { when: formatDateTime(line.receivedLater) })] : []),
            th("historyReason", { reason: line.reason }),
            ...(line.decidedBy !== null ? [th("historyDecidedBy", { name: line.decidedBy })] : []),
            ...(line.decisionReason !== null ? [`<bdi>${escapeHtml(line.decisionReason)}</bdi>`] : []),
          ],
        });
    }
  });
  return `<h3>${th("historyPinHeading")}</h3>${list(lines)}`;
}

export function renderPin(shown: PinShown, prefix: string, heading: string, now: number = Date.now()): string {
  let facts: string;
  let hasPin: boolean;
  let pendingBlock = "";
  let pendingWaiting = false;
  if (shown.from === "server") {
    const place = shown.place;
    hasPin = place !== null;
    facts =
      place === null
        ? notice("note", th("noLocation"))
        : `${coordinates(place)}
        <p class="meta">${th("pinLine", { name: place.capturedBy.name, when: formatDateTime(place.capturedAt) })}${
          place.moved ? ` · ${th("pinMoved")}` : ""
        }</p>${actions(mapsLink(place.latitude, place.longitude))}${renderHistory(place)}`;
    const pending = place?.pendingChange ?? null;
    pendingWaiting = pending !== null;
    pendingBlock =
      pending === null
        ? ""
        : `${notice("warn", th("pendingMove", { distance: distanceText(pending.distanceMovedM), reason: pending.reason }))}${moveTimesLine(pending)}${
            pending.proposedBy.id === authorId()
              ? actions(button({ label: th("withdraw"), variant: "secondary", data: { placesWithdraw: pending.id }, disabled: !state.online }))
              : ""
          }`;
  } else if (shown.from === "device") {
    hasPin = shown.pin !== null;
    facts = `${notice("warn", th("pinFromDevice", { when: ago(shown.at, now) }))}${
      shown.pin === null ? notice("note", th("noLocation")) : `${coordinates(shown.pin)}${actions(mapsLink(shown.pin.latitude, shown.pin.longitude))}`
    }`;
  } else {
    hasPin = false;
    facts = notice("warn", th("pinUnknown"));
  }

  // While a move is waiting, a second one is refused by the database (one pending per place), so
  // the form is not offered: the proposer withdraws, or a manager decides, first.
  const form = pendingWaiting
    ? ""
    : `<form id="${prefix}-form">${pinFields(prefix, { withReason: hasPin })}${actions(
        button({ id: `${prefix}-save`, label: hasPin ? th("moveHere") : th("pinHere") }),
      )}</form>`;

  return section({ heading, body: `${facts}${pendingBlock}${form}` });
}

/** Remember the pin the server answered with, for when the signal is gone. */
export function rememberPin(target: PinTarget, place: Place | null): void {
  cachePin(
    target,
    place === null ? null : { latitude: place.latitude, longitude: place.longitude, accuracyM: place.accuracyM, address: place.address },
  );
}

/**
 * Sends the pin form to `path` (a PUT) and reloads with `reload` on success; with no signal, or
 * when the request never reached the server, queues it instead (ADR-0020). A move without a
 * reason is caught here, before either, with the same sentence the server would send.
 */
export async function savePin(
  prefix: string,
  path: string,
  shown: PinShown,
  target: PinTarget,
  reload: () => Promise<void>,
): Promise<void> {
  const body = pinBody(prefix);
  if (body === null) {
    failed({ text: t("needCoordinates"), status: 0 });
    return;
  }
  const seen = seenOf(shown);
  if (seen !== null && (typeof body["reason"] !== "string" || body["reason"].length < 10)) {
    failed({ text: t("moveNeedsReason"), status: 0 });
    return;
  }
  const { reason, ...location } = body;
  if (state.online) {
    const extra = target.kind === "account" && target.contactId !== undefined ? { contactId: target.contactId } : {};
    const answer = await call<{ outcome: "set" | "proposed" }>("PUT", path, { ...body, ...extra });
    if (answer.ok) {
      clearFormDraft();
      say("good", answer.body.outcome === "set" ? t("pinSet") : t("moveProposed"));
      await reload();
      return;
    }
    if (answer.status !== null) {
      failed(answer);
      return;
    }
    // The request never reached the server: keep the capture on the device instead of losing it.
  }
  await queuePin({ id: mintId(), target, location, seen, ...(typeof reason === "string" ? { reason } : {}) });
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
