/**
 * The refusals the sales organisation's rules raise (0131–0133, docs/ADR-0012), as types.
 *
 * Every rule lives in the database and raises a sentence with a stable prefix; this module
 * recognises the prefix so the API answers a 409 that names what to do instead of a 500. The
 * sentence travels intact, because each one says what to do next.
 */
export const ORGANISATION_REFUSALS = [
  "territory-move-out-of-order",
  "territory-move-no-change",
  "territory-move-across-lines",
  "territory-closed",
  "territory-close-occupied",
  "territory-close-into-itself",
  "territory-parent-moved",
  "territory-move-immutable",
  "territory-move-same-day",
  "territory-code-taken",
  "account-placement-overlaps",
  "sales-line-code-taken",
  "sales-line-per-tree",
  "sales-line-root-only",
  "organisation-unattributed",
  "organisation-level-name",
] as const;
export type OrganisationRefusalCode = (typeof ORGANISATION_REFUSALS)[number];

/** A well-formed request the organisation's current state refuses. */
export class OrganisationRefusalError extends Error {
  constructor(
    readonly code: OrganisationRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = "OrganisationRefusalError";
  }
}

/** A territory, assignment, line or product the caller named that this tenant does not have. */
export class OrganisationNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrganisationNotFoundError";
  }
}

/** A malformed organisation import file — what was wrong, by line. */
export class OrganisationImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OrganisationImportError";
  }
}

/** Recognises a database refusal by its prefix; returns the error unchanged otherwise. */
export function translateOrganisationError(err: unknown): unknown {
  const message = (err as { message?: string })?.message ?? "";
  if (message.startsWith("territory-unknown:")) return new OrganisationNotFoundError(message);
  for (const code of ORGANISATION_REFUSALS) {
    if (message.startsWith(`${code}:`)) return new OrganisationRefusalError(code, message);
  }
  return err;
}
