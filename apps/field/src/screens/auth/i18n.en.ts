import type { Catalog } from "../../i18n/index.js";

export const en = {
  heading: "Sign in",
  redirectNote: "You will be sent to your organisation's sign-in page.",
  signIn: "Sign in",
  noIssuer: "No identity provider is configured for this deployment, so there is no sign-in to offer.",
  noIssuerHelp:
    "Set <code>oidc.issuer</code> in <code>config.json</code>. The API verifies tokens against that issuer's JWKS and never sees a password.",
  devTitle: "Development build.",
  devBody: "A token can be pasted here instead of signing in. This path is compiled out of a production bundle entirely.",
  devToken: "Access token",
  devTenant: "Tenant id (sent as x-tenant-id when the token carries no tenant claim)",
  devUse: "Use this token",
  devPasteFirst: "Paste a token first.",
  startFailed: "Sign-in could not start: {detail}",
} satisfies Catalog;
