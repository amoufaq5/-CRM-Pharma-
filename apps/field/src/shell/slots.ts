/**
 * The places an area can put something that is not a route of its own.
 *
 * Routes are the main extension point (`router.ts`). These are the four others, each an
 * ordered list the shell reads on every render:
 *
 *   - BANNERS sit at the top of every signed-in screen, under the header. The sync status is
 *     one: a rep must see what is waiting to send wherever they are.
 *   - HOME SECTIONS are what the home screen (`#/`) shows, in `order`. Home is a digest built
 *     from every area, which is also why the app's original single page still reads exactly as
 *     it did: each of its sections is now a home section, ordered as it was.
 *   - TAKEOVERS are full-screen forms opened by state (record a visit, disburse a lot). While
 *     one is open it replaces the content of whatever route is showing, and the banners stay.
 *     New screens should prefer a route; these exist because the forms that already work this
 *     way are covered by a browser gate that opens them by clicking, not by URL.
 *   - WIRES run after every signed-in render to attach an area's listeners. They query by id
 *     or `data-*` attribute and do nothing when the element is not on the page.
 *
 * `order` values are spaced by ten so a new section can go between two existing ones without
 * renumbering anyone else's.
 */

export interface Slot {
  /** A stable name, for diagnostics and the duplicate check. */
  readonly id: string;
  readonly order: number;
}

export interface Banner extends Slot {
  render(now: number): string;
}

export interface HomeSection extends Slot {
  render(now: number): string;
}

export interface Takeover extends Slot {
  /** Whether this form is open. The first open one (by `order`) is shown. */
  isOpen(): boolean;
  render(now: number): string;
}

/**
 * A number on a tab: unread notices on More, say.
 *
 * Attached to a tab by its route PATH rather than registered with the tab, because the area
 * that has the number is rarely the area that owns the tab — the inbox lives under More, and
 * More belongs to the settings area. Several badges on one tab add up.
 */
export interface TabBadge {
  readonly id: string;
  /** The `path` of the tab route this number is shown on, e.g. `/more`. */
  readonly tabPath: string;
  /** Zero or null shows nothing: a badge saying 0 is noise, and "not known yet" is not zero. */
  count(): number | null;
  /** What a screen reader says, localised — the digit alone means nothing out of context. */
  label(count: number): string;
}

export interface Wire {
  readonly id: string;
  wire(root: HTMLElement): void;
}

const banners: Banner[] = [];
const homeSections: HomeSection[] = [];
const takeovers: Takeover[] = [];
const wires: Wire[] = [];
const tabBadges: TabBadge[] = [];
const beforeRender: (() => void)[] = [];

function addOrdered<T extends Slot>(list: T[], kind: string, item: T): void {
  if (list.some((existing) => existing.id === item.id)) throw new Error(`shell: ${kind} "${item.id}" is registered twice`);
  list.push(item);
  list.sort((a, b) => a.order - b.order);
}

export function registerBanner(banner: Banner): void {
  addOrdered(banners, "banner", banner);
}

export function registerHomeSection(section: HomeSection): void {
  addOrdered(homeSections, "home section", section);
}

export function registerTakeover(takeover: Takeover): void {
  addOrdered(takeovers, "takeover", takeover);
}

export function registerWire(wire: Wire): void {
  if (wires.some((w) => w.id === wire.id)) throw new Error(`shell: wire "${wire.id}" is registered twice`);
  wires.push(wire);
}

export function registerTabBadge(badge: TabBadge): void {
  if (tabBadges.some((b) => b.id === badge.id)) throw new Error(`shell: tab badge "${badge.id}" is registered twice`);
  tabBadges.push(badge);
}

/**
 * Run synchronously before the DOM is replaced. For state that lives only in the DOM and must
 * survive a re-render — the signature on a canvas is the one that needed it.
 */
export function registerBeforeRender(hook: () => void): void {
  beforeRender.push(hook);
}

export interface LoginScreen {
  render(): string;
  wire(): void;
}

let loginScreen: LoginScreen | null = null;

/** The auth area provides the signed-out screen; the shell shows it whenever nobody is signed in. */
export function setLoginScreen(screen: LoginScreen): void {
  if (loginScreen !== null) throw new Error("shell: the login screen is set twice");
  loginScreen = screen;
}

export const slots = {
  banners: (): readonly Banner[] => banners,
  homeSections: (): readonly HomeSection[] => homeSections,
  takeovers: (): readonly Takeover[] => takeovers,
  wires: (): readonly Wire[] => wires,
  tabBadges: (): readonly TabBadge[] => tabBadges,
  beforeRender: (): readonly (() => void)[] => beforeRender,
  loginScreen: (): LoginScreen | null => loginScreen,
};
