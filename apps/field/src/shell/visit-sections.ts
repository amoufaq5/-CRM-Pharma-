/**
 * Sections another area adds to a visit's own screen (`#/visits/:id`).
 *
 * The visit screen belongs to the visits area; what was shown at a visit belongs to the content
 * area (docs/ADR-0014), and more areas will want a line there. A section is rendered after the
 * visit's own facts, in `order`, and wires itself through `registerWire` like any other area,
 * querying by `data-*` attribute. A registry rather than an import, so the visits area knows
 * nothing about the areas that hang things off it.
 */
export interface VisitSectionVisit {
  readonly id: string;
  readonly status: string;
  /** Recorded on this device and not yet on the server. */
  readonly queued: boolean;
  readonly accountId: string;
}

export interface VisitSection {
  readonly id: string;
  readonly order: number;
  render(visit: VisitSectionVisit, now: number): string;
}

const sections: VisitSection[] = [];

export function registerVisitSection(section: VisitSection): void {
  if (sections.some((s) => s.id === section.id)) throw new Error(`shell: visit section "${section.id}" is registered twice`);
  sections.push(section);
  sections.sort((a, b) => a.order - b.order);
}

export function renderVisitSections(visit: VisitSectionVisit, now: number): string {
  return sections.map((s) => s.render(visit, now)).join("");
}
