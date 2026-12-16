import { z } from "zod";

/**
 * Runtime configuration, fetched rather than compiled in, so one bundle deploys anywhere.
 *
 * WHERE THE API IS, in order of precedence:
 *   1. `apiBaseUrl` in `config.json`, read at runtime — an operator's answer, per deployment;
 *   2. the build-time default (`API_BASE_URL` in the environment of `pnpm client:build`,
 *      baked in as `__API_BASE_URL__`) when `config.json` leaves it out — the answer for a
 *      bundle packaged into a native shell, which has no server to serve it a config file
 *      pointing back at itself;
 *   3. `""`, same origin.
 *
 * Same origin is the deployed web arrangement: Caddy serves this app and proxies `/v1` to the
 * API, so the web app needs no CORS. The packaged app (`apps/mobile`) is a different origin —
 * `capacitor://localhost` on iOS, `https://localhost` on Android — and the API allows exactly
 * those when `CORS_ALLOW_NATIVE_APP=true` (ADR-0006).
 */
export const FieldConfig = z.object({
  apiBaseUrl: z.string(),
  oidc: z.object({
    issuer: z.string(),
    clientId: z.string(),
    scope: z.string(),
    audience: z.string().optional(),
    /**
     * The redirect the NATIVE app registers with the identity provider: a private-use scheme,
     * `com.crossengin.crm:/oauth/callback` by default (RFC 8252; ADR-0006). The web app ignores
     * it and redirects to its own page. Written by `apps/mobile/scripts/build-web.mjs`.
     */
    nativeRedirectUri: z.string().optional(),
  }),
});
export type FieldConfig = z.infer<typeof FieldConfig>;

/** What `config.json` may say: everything but the API's address is required. */
const ConfigFile = FieldConfig.extend({ apiBaseUrl: z.string().optional() });

export async function loadConfig(fetchImpl: typeof fetch = fetch, buildDefaultApiBaseUrl = ""): Promise<FieldConfig> {
  const response = await fetchImpl("./config.json", { cache: "no-store" });
  if (!response.ok) throw new Error(`config.json could not be read: HTTP ${response.status}`);
  const parsed = ConfigFile.parse(await response.json());
  const apiBaseUrl = parsed.apiBaseUrl ?? buildDefaultApiBaseUrl;
  // A TRAILING SLASH IS STRIPPED HERE, because every path this client requests begins
  // with one. `apiBaseUrl: "/"` — a reasonable way to write "same origin, at the root" —
  // would otherwise produce `//v1/accounts`, which is the same resource to a proxy and a
  // different string to anything matching on a prefix. The service worker is hardened
  // against it too; this is the half that stops it being built at all.
  return { ...parsed, apiBaseUrl: apiBaseUrl.replace(/\/+$/, "") };
}
