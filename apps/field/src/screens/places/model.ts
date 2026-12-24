/**
 * The pure half of the places area: the shapes the server answers with, and the few things
 * worked out from them on the device. Nothing here touches the page or the network, so the
 * area's tests read it directly.
 */

export type Verdict = "near" | "far_from_place" | "low_accuracy" | "no_checkin" | "no_place";
export const VERDICTS: readonly Verdict[] = ["near", "far_from_place", "low_accuracy", "no_checkin", "no_place"];
/** The verdicts a manager is shown by default: everything but "at the practice". */
export const FLAGGED: readonly Verdict[] = VERDICTS.filter((v) => v !== "near");

export interface Person {
  readonly id: string;
  readonly name: string;
}

export interface PlaceChange {
  readonly id: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly accuracyM: number | null;
  readonly address: string | null;
  readonly distanceMovedM: number;
  readonly reason: string;
  readonly proposedBy: Person;
  /** When the server received the proposal. */
  readonly proposedAt: string;
  /** When the proposer captured the new point (0226); earlier than `proposedAt` for a move queued offline. */
  readonly capturedAt?: string;
  readonly status: "pending" | "approved" | "rejected" | "withdrawn";
  readonly decidedBy?: Person | null;
  readonly decidedAt?: string | null;
  readonly decisionReason?: string | null;
}

export interface Place {
  readonly id: string;
  readonly kind: "account" | "pharmacy";
  readonly erpAccountId: string | null;
  readonly erpContactId: string | null;
  readonly pharmacyId: string | null;
  readonly latitude: number;
  readonly longitude: number;
  readonly accuracyM: number | null;
  readonly address: string | null;
  readonly source: "field_capture" | "import";
  readonly capturedBy: Person;
  readonly capturedAt: string;
  readonly moved: boolean;
  readonly pendingChange: PlaceChange | null;
  /** Why the import that wrote this pin was run (0200); null for a capture and older imports. */
  readonly importReason?: string | null;
  /** When the server received it; later than `capturedAt` for a pin captured offline. */
  readonly receivedAt?: string;
  /** Every decided or withdrawn move of this pin, oldest first (ADR-0020). */
  readonly history?: readonly PlaceChange[];
}

/**
 * The lines of a pin's history, oldest first: how it was first set — captured in the field
 * (offline, when the server received it more than a minute after the capture) or imported, with
 * the import's reason when one was kept — then every proposed move and what became of it.
 */
export type PinHistoryLine =
  | { readonly kind: "captured"; readonly by: string; readonly at: string; readonly receivedLater: string | null }
  | { readonly kind: "imported"; readonly by: string; readonly at: string; readonly reason: string | null }
  | {
      readonly kind: "change";
      readonly status: "approved" | "rejected" | "withdrawn";
      readonly distanceM: number;
      readonly reason: string;
      readonly by: string;
      readonly at: string;
      readonly decidedBy: string | null;
      readonly decisionReason: string | null;
      /** When the proposer captured the point, and when it reached the server if over a minute later. */
      readonly capturedAt: string;
      readonly receivedLater: string | null;
    };

/**
 * When a proposed move was captured, and — when it reached the server more than a minute later,
 * so it was queued with no signal — when it arrived (0226). A server older than 0226 sends no
 * capture time; the proposal then reads as captured when it arrived, which is all it recorded.
 */
export function moveTimes(c: Pick<PlaceChange, "proposedAt" | "capturedAt">): { readonly capturedAt: string; readonly receivedLater: string | null } {
  const captured = c.capturedAt ?? c.proposedAt;
  const lag = Date.parse(c.proposedAt) - Date.parse(captured);
  return { capturedAt: captured, receivedLater: Number.isFinite(lag) && lag > 60_000 ? c.proposedAt : null };
}

export function pinHistory(place: Place): readonly PinHistoryLine[] {
  const received = place.receivedAt ?? place.capturedAt;
  const lag = Date.parse(received) - Date.parse(place.capturedAt);
  const first: PinHistoryLine =
    place.source === "import"
      ? { kind: "imported", by: place.capturedBy.name, at: place.capturedAt, reason: place.importReason ?? null }
      : { kind: "captured", by: place.capturedBy.name, at: place.capturedAt, receivedLater: Number.isFinite(lag) && lag > 60_000 ? received : null };
  const changes = (place.history ?? [])
    .filter((c): c is PlaceChange & { status: "approved" | "rejected" | "withdrawn" } => c.status !== "pending")
    .map(
      (c): PinHistoryLine => ({
        kind: "change",
        status: c.status,
        distanceM: c.distanceMovedM,
        reason: c.reason,
        by: c.proposedBy.name,
        at: c.decidedAt ?? c.proposedAt,
        decidedBy: c.decidedBy?.name ?? null,
        decisionReason: c.decisionReason ?? null,
        ...moveTimes(c),
      }),
    );
  return [first, ...changes];
}

export interface Pharmacy {
  readonly id: string;
  readonly name: string;
  readonly licenceNumber: string | null;
  readonly chain: string | null;
  readonly phone: string | null;
  readonly address: string | null;
  readonly city: string | null;
  readonly erpAccountId: string | null;
  readonly status: "pending" | "active" | "rejected" | "closed";
  readonly createdBy: Person;
  readonly decisionReason: string | null;
  readonly location: { readonly latitude: number; readonly longitude: number } | null;
  readonly territoryCode: string | null;
  readonly mine: boolean;
  readonly canDecide: boolean;
}

export interface NearbyPharmacy extends Pharmacy {
  readonly distanceM: number;
  readonly linked: boolean;
}

export interface Link {
  readonly id: string;
  readonly erpAccountId: string;
  readonly erpContactId: string | null;
  readonly accountName: string | null;
  readonly pharmacy: { readonly id: string; readonly name: string; readonly status: string; readonly city: string | null };
  readonly sharePct: number | null;
  readonly note: string | null;
  readonly validFrom: string;
  readonly validTo: string | null;
  /**
   * Set when the link was queued with a pharmacy the server refused as a duplicate and moved to
   * this one (docs/ADR-0026): the name the rep gave the refused pharmacy and the server's reason.
   * Absent from a server older than 0260.
   */
  readonly redirectedFrom?: { readonly pharmacyId: string; readonly pharmacyName: string; readonly reason: string } | null;
}

export interface ChangeToDecide extends PlaceChange {
  readonly place: Place;
  readonly placeName: string | null;
}

export interface VisitCheck {
  readonly visitId: string;
  readonly repProfileId: string;
  readonly repName: string;
  readonly erpAccountId: string;
  readonly accountName: string | null;
  readonly occurredAt: string | null;
  readonly verdict: Verdict;
  readonly distanceM: number | null;
  readonly checkinAccuracyM: number | null;
  readonly farThresholdM: number;
  readonly maxAccuracyM: number;
  readonly place: { readonly latitude: number; readonly longitude: number } | null;
  readonly frozen: boolean;
}

export interface CheckSummaryRow {
  readonly repProfileId: string;
  readonly repName: string;
  readonly visits: number;
  readonly near: number;
  readonly farFromPlace: number;
  readonly lowAccuracy: number;
  readonly noCheckin: number;
  readonly noPlace: number;
}

export interface PlacePolicy {
  readonly farThresholdM: number;
  readonly maxAccuracyM: number;
  readonly isDefault: boolean;
}

export interface ImportRow {
  readonly row: number;
  readonly outcome: string;
  readonly id?: string;
  readonly detail?: string;
}

/**
 * A distance as the reader wants it: whole metres under a kilometre, kilometres with one
 * decimal under ten, whole kilometres above. Returned as the number and its unit so the screen
 * formats the number in the reader's locale.
 */
export function distanceParts(metres: number): { readonly value: number; readonly unit: "m" | "km" } {
  const m = Math.max(0, metres);
  if (m < 1000) return { value: Math.round(m), unit: "m" };
  if (m < 10_000) return { value: Math.round(m / 100) / 10, unit: "km" };
  return { value: Math.round(m / 1000), unit: "km" };
}

/**
 * A link that opens the point in whatever maps app the device uses. OpenStreetMap's own page
 * rather than a `geo:` URI, because a browser on a laptop has no `geo:` handler; on a phone the
 * OS offers to open it in the installed maps app. No tiles are drawn by this app, so nothing
 * here needs an attribution line (the OSM page carries its own).
 */
export function mapsUrl(latitude: number, longitude: number): string {
  const lat = latitude.toFixed(6);
  const lng = longitude.toFixed(6);
  return `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=17/${lat}/${lng}`;
}

/** Outcome → how many rows had it, in the order the server first used each outcome. */
export function countOutcomes(rows: readonly ImportRow[]): ReadonlyArray<readonly [string, number]> {
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.outcome, (counts.get(r.outcome) ?? 0) + 1);
  return [...counts.entries()];
}

/** The outcomes an administrator must look at row by row; the rest are summarised. */
export const IMPORT_OUTCOMES_TO_SHOW: ReadonlySet<string> = new Set([
  "invalid",
  "refused",
  "unknown_account",
  "pinned_differently",
  "duplicate_suspected",
]);

/** The next radius to offer after a search came back empty or thin. */
export function widerRadius(km: number): number | null {
  const steps = [1, 2, 5, 10, 25, 50];
  return steps.find((s) => s > km) ?? null;
}

/** The ISO date `days` before `today` (both `YYYY-MM-DD`, UTC). */
export function daysBefore(today: string, days: number): string {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/** The doctor a practice screen is for (`?contact=`, ADR-0017): an ERP id, or null for the account. */
export function contactParam(query: URLSearchParams): string | null {
  const v = query.get("contact");
  return v !== null && /^[A-Za-z0-9_-]{1,200}$/.test(v) ? v : null;
}
