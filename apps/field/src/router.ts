/**
 * The hash router: `#/samples`, `#/accounts`, `#/team/reps/:id`.
 *
 * A HASH, not the History API, because the app has to work where it cannot control the server:
 * opened from the service worker's cache with no network, and packaged into a native shell
 * that serves `index.html` from a file. `#/x` never reaches a server, so a deep link cannot 404
 * and nothing has to rewrite paths to `index.html`.
 *
 * Every area registers its own routes from `screens/<area>/index.ts`. A path registered twice
 * throws at startup — two areas built in parallel must not silently shadow each other.
 *
 * The matching half is pure (no `window`), so it is tested without a browser; `startRouter`
 * is the one function that touches the page.
 */

export interface RouteContext {
  /** `:name` segments of the matched path, decoded. */
  readonly params: Readonly<Record<string, string>>;
  readonly query: URLSearchParams;
  readonly path: string;
  /** One clock reading per render, so a screen's "3m ago" lines all agree. */
  readonly now: number;
}

export interface TabSpec {
  /** Left to right (right to left in Arabic). The home tab is 0. */
  readonly order: number;
  /** Localised, so a function: it is read at render time, after the locale may have changed. */
  readonly label: () => string;
  /** An inline SVG, `currentColor`, 24×24 viewBox. */
  readonly icon: string;
}

export interface MenuSpec {
  /** Position in the More screen's list. */
  readonly order: number;
  readonly label: () => string;
  readonly description?: () => string;
  /**
   * Whether this entry is shown to the person signed in. Omitted means always.
   *
   * For a screen that belongs to a ROLE or a RESPONSIBILITY rather than to every rep — the
   * administration screens, and the team view a manager has and a rep does not. Read at render
   * time, because both answers arrive after boot (`/v1/me/roles`, `/v1/team`). It hides the
   * ENTRY only: the route still matches, and a screen reached by a deep link must say on its
   * own that it is not for this reader rather than rely on nobody finding it.
   */
  readonly visible?: () => boolean;
}

export interface RouteDefinition {
  /** `/samples`, or with parameters: `/accounts/:id`. Must start with `/`. */
  readonly path: string;
  /** The folder under `screens/` that owns it. For the More screen and for diagnostics. */
  readonly area: string;
  /** The page title, localised. Omit for a screen that should have none (home). */
  readonly title?: () => string;
  /** HTML for the content area. Rendered under the header and the sync banner. */
  render(ctx: RouteContext): string;
  /** Attach listeners after the HTML is on the page. Area-wide listeners go in `registerWire`. */
  wire?(ctx: RouteContext, root: HTMLElement): void;
  /**
   * Called when the route is ENTERED (not on every re-render): fetch what the screen needs,
   * keep it in the area's own state, then call `render()`. Errors are the screen's to show.
   */
  load?(ctx: RouteContext): Promise<void>;
  /** Show it in the bottom tab bar. At most five tabs fit a phone; prefer `menu`. */
  readonly tab?: TabSpec;
  /** List it on the More screen. */
  readonly menu?: MenuSpec;
}

interface CompiledRoute {
  readonly def: RouteDefinition;
  readonly segments: readonly string[];
}

const routes: CompiledRoute[] = [];

function segmentsOf(path: string): string[] {
  return path.split("/").filter((s) => s !== "");
}

export function registerRoute(def: RouteDefinition): void {
  if (!def.path.startsWith("/")) throw new Error(`router: "${def.path}" must start with "/"`);
  const segments = segmentsOf(def.path);
  const shape = segments.map((s) => (s.startsWith(":") ? ":" : s)).join("/");
  const clash = routes.find((r) => r.segments.map((s) => (s.startsWith(":") ? ":" : s)).join("/") === shape);
  if (clash !== undefined) {
    throw new Error(
      `router: "${def.path}" (${def.area}) collides with "${clash.def.path}" (${clash.def.area})`,
    );
  }
  routes.push({ def, segments });
}

export function registeredRoutes(): readonly RouteDefinition[] {
  return routes.map((r) => r.def);
}

/** Test seam: forget every route. Never called by the app. */
export function resetRoutesForTest(): void {
  routes.length = 0;
}

export interface Match {
  readonly route: RouteDefinition;
  readonly params: Readonly<Record<string, string>>;
}

/**
 * The route for a path, or null. A literal segment beats a parameter at the same position,
 * so `/samples/policy` and `/samples/:lotId` can both exist and the literal wins whatever
 * order they were registered in.
 */
export function matchRoute(path: string): Match | null {
  const parts = segmentsOf(path);
  let best: { match: Match; literals: number } | null = null;
  for (const route of routes) {
    if (route.segments.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let literals = 0;
    let ok = true;
    for (let i = 0; i < parts.length; i += 1) {
      const seg = route.segments[i] ?? "";
      const actual = parts[i] ?? "";
      if (seg.startsWith(":")) {
        try {
          params[seg.slice(1)] = decodeURIComponent(actual);
        } catch {
          ok = false;
          break;
        }
      } else if (seg === actual) {
        literals += 1;
      } else {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    if (best === null || literals > best.literals) best = { match: { route: route.def, params }, literals };
  }
  return best?.match ?? null;
}

export interface Location {
  readonly path: string;
  readonly query: URLSearchParams;
}

/** `#/samples?lot=1` → `{ path: "/samples", query }`. Anything unparseable is home. */
export function parseHash(hash: string): Location {
  const raw = hash.startsWith("#") ? hash.slice(1) : hash;
  const [pathPart = "", queryPart = ""] = raw.split("?", 2);
  const path = pathPart.startsWith("/") ? pathPart.replace(/\/+$/, "") || "/" : "/";
  return { path, query: new URLSearchParams(queryPart) };
}

/**
 * A link: `href("/accounts/:id", { id })` → `#/accounts/ACC%2F1`. Parameters are encoded, and
 * a missing one throws — a link to `/accounts/undefined` is a bug, not a page.
 */
export function href(path: string, params: Readonly<Record<string, string>> = {}, query?: Readonly<Record<string, string>>): string {
  const filled = path.replace(/:([a-zA-Z0-9_]+)/g, (_, name: string) => {
    const value = params[name];
    if (value === undefined) throw new Error(`router: no value for :${name} in ${path}`);
    return encodeURIComponent(value);
  });
  const qs = query !== undefined ? new URLSearchParams(query).toString() : "";
  return `#${filled}${qs !== "" ? `?${qs}` : ""}`;
}

/** The tab bar, in order. */
export function tabs(): readonly RouteDefinition[] {
  return registeredRoutes()
    .filter((r): r is RouteDefinition & { tab: TabSpec } => r.tab !== undefined)
    .sort((a, b) => a.tab.order - b.tab.order);
}

/** The More screen's list, in order. */
export function menuRoutes(): readonly RouteDefinition[] {
  return registeredRoutes()
    .filter((r): r is RouteDefinition & { menu: MenuSpec } => r.menu !== undefined && (r.menu.visible?.() ?? true))
    .sort((a, b) => a.menu.order - b.menu.order);
}

// ---- the page ---------------------------------------------------------------

let currentLocation: Location = { path: "/", query: new URLSearchParams() };

/** Where the app is now. */
export function here(): Location {
  return currentLocation;
}

/** Go somewhere. The `hashchange` listener does the rest. */
export function navigate(path: string, params?: Readonly<Record<string, string>>): void {
  globalThis.location.hash = href(path, params);
}

/**
 * Listen to the hash. `onChange(entered)` is called once now and on every change; `entered` is
 * the route just entered, so the shell can run its `load`.
 */
export function startRouter(onChange: (entered: Match | null, at: Location) => void): void {
  const update = (): void => {
    currentLocation = parseHash(globalThis.location.hash);
    onChange(matchRoute(currentLocation.path), currentLocation);
  };
  globalThis.addEventListener("hashchange", update);
  update();
}
