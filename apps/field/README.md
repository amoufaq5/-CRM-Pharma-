# apps/field — contributor guide

The app a rep uses: a framework-free PWA (TypeScript, esbuild, no runtime UI library), English
and Arabic, built to be packaged into a native shell later. This page is for someone adding a
screen. The *why* of the offline design is in the repo README and `docs/`; the outbox protocol
itself lives in `packages/client`, where it is tested without a browser.

```
pnpm --filter @crm/field typecheck   # the app, and the service worker as its own project
pnpm vitest run apps/field           # unit tests (router, i18n, auth, transport, config, signature, offline, native, device)
pnpm client:build                    # -> apps/field/dist
pnpm client:verify                   # the whole app in Chromium, against the real API and Postgres
```

## Layout

```
src/
  main.ts                 boot only: config, IndexedDB, cache adoption, session, router start
  router.ts               the hash router (#/samples, #/accounts/:id)
  screens/
    registry.ts           one import line per area — the only shared file a new area edits
    <area>/
      index.ts            registers the area's routes (and any home section, banner, wire)
      i18n.en.ts          the area's English strings (the source of keys)
      i18n.ar.ts          the same keys in Arabic — a missing one is a compile error
      i18n.ts             joins the two: `export const { t, th } = defineMessages("<area>", en, ar)`
      *.ts                the area's own rendering and actions
  shell/                  header, tab bar, render loop, and the extension slots (slots.ts)
  ui/                     the UI kit: html.ts (escaping), components.ts, toast.ts, icons.ts
  i18n/                   t()/th(), locale switching, Intl formatting (format.ts)
  app/                    shared state, the device handles (runtime.ts), sync (drain/refresh)
  auth.ts config.ts idb.ts session-store.ts signature.ts transport.ts   (unchanged platform code)
  sw.ts                   the service worker (its own bundle and tsconfig)
public/                   index.html, styles.css, manifest, icon, config.json
```

Areas today: `home` (the Today digest), `auth`, `accounts`, `samples`, `outbox` (Sync),
`erp`, `config`, `notifications`, `settings` (More), `security` (the rep's password, passkeys
and session at `#/security`, and an administrator's sign-in screen at `#/admin/sign-in`),
`visits` (visits, call plans, products), `team` (a manager's reps), `expenses`, `admin` and
`notify-admin` (administration), `taxonomy` (therapeutic areas), `device` (the phone app:
last-synced line, push, offline policy), and `billing` (the lapsed-subscription banner and the
administrator's `#/admin/billing`, docs/ADR-0010).

`auth` signs a rep in with the CRM's own sign-in (docs/ADR-0007): email and password, a passkey,
or the company's identity provider, against the company code the rep types once and the device
remembers. `auth/session-keeper.ts` refreshes the CRM session two minutes before it expires, on a
timer, before each outbox drain and when the device comes back online; a refresh that loses a
race to another tab re-reads storage rather than ending the session. The old OIDC sign-in still
appears when `config.json` names an issuer.

## Adding an area or a screen

1. Make `src/screens/<area>/` with `i18n.en.ts`, `i18n.ar.ts`, `i18n.ts` (copy any existing
   area's three files and change the scope name — scopes are unique, a duplicate throws).
2. Register routes from `src/screens/<area>/index.ts`:

   ```ts
   import { registerRoute, href } from "../../router.js";
   import { list, listItem, section, loadingState, errorState } from "../../ui/components.js";
   import { t, th } from "./i18n.js";

   registerRoute({
     path: "/visits/:id",
     area: "visits",
     title: () => t("title"),
     render: (ctx) => section({ body: visits.loaded ? renderVisit(ctx.params.id) : loadingState() }),
     load: async (ctx) => { /* fetch, keep in this area's own state, then render() */ },
     wire: (ctx, root) => { /* addEventListener on what render() drew */ },
     menu: { order: 40, label: () => t("menu") },   // listed on the More screen
   });
   ```

3. Add one line to `src/screens/registry.ts`: `import "./visits/index.js";`.

Rules that keep parallel work from colliding:

- **Two routes of the same shape throw at startup**, naming both areas. `/samples/policy` and
  `/samples/:lotId` can coexist: a literal segment beats a parameter.
- **A new area keeps its own state** in its own module (`const visits = { loaded: false, ... }`),
  not in `app/state.ts`. That object is the shape the original single page had and the cache
  contract with `app/sync.ts`; growing it makes every area depend on every other.
- **A new area does not extend `refreshReference`** in `app/sync.ts`. Fetch in the route's
  `load` (called once when the route is entered, not on every render), through
  `runtime.transport.request(...)` or a method you add to `transport.ts`, and call `render()`.
- **Tabs are scarce** (five fit a phone: Today, Accounts, Samples, Sync, More). Use `menu`,
  not `tab`, unless the screen is part of a rep's every day.
- **Order values are spaced by ten** (tabs, menu, home sections, banners, takeovers), so a new
  entry goes between two without renumbering anyone.

Other extension points, all in `shell/slots.ts`: `registerHomeSection` (a block on the Today
screen), `registerBanner` (shown on every signed-in screen — the sync status is one),
`registerWire` (attach listeners after every render), `registerTakeover` (a state-driven
full-screen form; existing forms use it because the browser gate opens them by clicking —
new forms should be routes), `registerBeforeRender` (snapshot DOM-only state, like a canvas).

Rendering is one function (`shell/render.ts`) that rebuilds `#app` from state. Typing is kept
across re-renders for every `form[id]` (`app/draft.ts`), so give a form an `id` and its inputs
a `name`.

## Strings, in both languages

Every user-visible word is in a catalog. Add the key to `i18n.en.ts` first, then the same key
to `i18n.ar.ts`; the Arabic file is typed `TranslationOf<typeof en>`, so forgetting it (or
misspelling it) fails `typecheck`. `src/i18n/i18n.test.ts` also checks every catalog it finds
on disk: same keys, same `{placeholders}`, and Arabic script wherever English has words.

- `t(key, params)` returns plain text — for `say(...)`, attributes, anything escaped later.
- `th(key, params)` returns HTML: the catalog string as written (it may contain `<strong>`),
  every parameter escaped. Use it inside templates.
- Parameters are `{name}`. Numbers are formatted for the locale. Server decimals go through
  `formatDecimal` (keeps the column's scale: `10.000` stays `10.000`), dates through
  `formatDate` (English is YYYY-MM-DD, in UTC — a deadline is a date, not a moment), money
  through `formatCurrency`, "how long ago" through `ago` — all in `i18n/format.ts`.
- Plurals: give an object of CLDR forms instead of a string, selected by `count`. English
  needs `one`/`other`; Arabic uses `zero`, `one`, `two`, `few` (3–10, plural noun), `many`
  (11–99, singular with tanween: سجلًا) and `other` (100+, singular: سجل).
- Write real Modern Standard Arabic, in the register of professional business software. Keep
  ids, lot numbers, names and codes as they are; wrap an inserted Latin value that has
  punctuation in `<bdi>` so the bidi algorithm does not reorder it.
- English strings the browser gate (`scripts/client/drive-app.mjs`) matches on are verbatim
  — "record(s)" and all. Changing one means changing the gate in the same commit.

The language switch is the button in the header (and on More); the choice is saved on the
device (`localStorage` key `crm.field.locale`) and sets `<html lang dir>`. Server-written
sentences (a refusal's `detail`) are shown as the server wrote them.

## The UI kit (`src/ui`)

`page`, `section`, `list`, `listItem`, `button`, `actions`, `field`, `notice` (tones `good`,
`warn`, `error`, `note`), and the four states every screen needs: `loadingState`,
`emptyState`, `errorState(html, retryId?)`, `offlineState`. `escapeHtml` / `text` in
`html.ts` — every value from the server or the user is escaped. `say(kind, text)` sets the
one flash message at the top of the screen. Tab icons are in `icons.ts`.

CSS (`public/styles.css`) is written in **logical properties only** (`margin-inline-start`,
`padding-block`, `inset-inline`) so Arabic mirrors with no second stylesheet. Controls are at
least 44px tall; the safe-area insets keep the header and tab bar clear of a notch. Do not add
inline `style=` — add a class.

## Writing while offline: the outbox

A rep's writes go through the outbox, never straight to `fetch`:

1. Mint the record's id on the device (`mintId()` from `app/names.js`) — the server upserts
   by it, so a replay after a dropped connection cannot file twice.
2. Validate the body against the API's own schema from `@crm/client` before queuing; a body
   the server would refuse must never enter the queue.
3. Know who is writing: `authorId()`; if it is null, refuse (the queue is per author).
4. `state.outbox = enqueueX(state.outbox, body, Date.now(), { createdBy: author })`, then
   `await runtime.store.replaceOutbox(state.outbox)`, `say("good", ...)`, `render()`, and
   `void drain({ manual: false })` from `app/sync.ts`.

`screens/accounts/visit-form.ts` (`saveVisit`) is the reference. A new *kind* of offline write
needs an outbox entry kind in `packages/client` (where its ordering and retry rules are
tested), a line in `app/describe.ts` so the Sync screen can name it, and a sender in
`app/sync.ts`'s drain. Reads and administrator actions that need an answer now (approving,
setting an address) call `runtime.transport` directly and say plainly when there is no
network.

## Where the API is

`config.json` is read at runtime. `apiBaseUrl` there wins; if it is left out, the build-time
default `API_BASE_URL` (environment of `pnpm client:build`) is used; empty means same origin,
which is the web deployment (Caddy proxies `/v1`). All asset paths are relative, so the bundle
runs from a sub-path or a native shell's own scheme.

## The phone app

`apps/mobile` packages this bundle for iOS and Android with Capacitor (docs/ADR-0006); its README
has the build steps. The app is one codebase: `src/native/bridge.ts` reaches the native plugins
through `@capacitor/core` and every native path is a no-op in a browser (`isNative()`). What
differs natively: sign-in goes through the system browser and back to
`com.crossengin.crm:/oauth/callback` (`config.json`'s `oidc.nativeRedirectUri`), no service worker
is registered, push is registered after sign-in, and the camera is the native one. The API allows
the app's two origins when `CORS_ALLOW_NATIVE_APP=true`.

## The offline policy

`src/offline/` holds the tenant's limits on stale data (24 h to warn, 7 days to block by default,
set by compliance, the block four-eyed) and the hand-out rule (confirmed holdings, never above,
less what is queued). A screen whose action depends on products, prices or stock asks
`freshness(state.cachedAt, now, currentPolicy())` from `screens/device/policy-sync.ts` and
refuses when `referenceUsable()` is false; a sample hand-out goes through
`handOutRefusal()` (`screens/device/hand-out-gate.ts`). The "last synced" line above the sync
status is the `device` area's banner.
