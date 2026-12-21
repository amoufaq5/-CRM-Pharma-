# ADR-0007: The CRM signs its own people in

| Field | Value |
|---|---|
| **Status** | **Accepted** (2026-12-16) |
| **Date** | 2026-12-16 |
| **Related** | ADR-0001 (isolation), ADR-0002 (the CRM is an ERP agent); CrossEngin ADR-0358 (the password KDF), ADR-0364 (lockout on the self-service route), ADR-0398 (`maxmem`, the cost ceilings), ADR-0490 (OIDC sign-in exchanged for the deployment's own session) |
| **Migrations** | `db/migrations/0100_a_rep_signs_in_to_the_crm.sql`, `0101_a_passkey_is_a_second_way_in.sql`, `0102_a_company_signs_in_with_its_own_accounts.sql` |
| **Package** | `packages/signin` (`@crm/signin`) |

## Context

Until now the CRM had no sign-in of its own. Every request carried a token from one
deployment-wide identity provider (`OIDC_ISSUER`, `OIDC_JWKS_URL`), and a rep was the
`crm.rep_profile` whose `subject` matched the token's `sub`. That is three problems for a
pharma field force:

- a company without an identity provider cannot use the CRM at all;
- one identity provider serves every tenant, so two companies cannot each bring their own;
- nothing the CRM controls can end a rep's access. Disabling a rep in the CRM stopped the
  next request only because `resolvePrincipal` reads the rep's status; the token kept working
  everywhere else it was accepted, and there was no session to revoke.

The owner chose: **the CRM signs its own people in**, by password, by passkey, or through the
company's own identity provider, and in every case the result is a session the CRM minted and
can end. The external identity provider stays as an option for deployments that already use it.

## Decision

### One session, minted by the CRM, whatever the way in

Every way in ends in the same pair:

- an **access token**: an EdDSA JWT, audience `crm-field`, **10 minutes**, carrying
  `sub` (the rep), `tenant`, `sid` (the session), `amr` (`pwd`, `hwk`+`user`, or `fed`) and
  `auth_time`. Signed with `CRM_SESSION_KEY` (an Ed25519 seed; the public half is derived, so
  the pair cannot be stated inconsistently). `CRM_SESSION_KEY_PREVIOUS` is still accepted
  for verification while a rotation rolls out.
- a **refresh token**: `crt.<tenant>.<secret>`, stored as a SHA-256 hash in
  `crm.rep_refresh_token`, **single use**. A refresh returns a new pair and retires the old
  refresh token. A session slides 30 days and ends at 90 regardless.

Reuse rules, in order:

1. The same refresh token twice **within 10 seconds** is a second tab racing the first:
   `409 in_flight`, nothing revoked; the client re-reads its storage and uses the session the
   winner wrote.
2. The same refresh token **after** that window is a stolen token being replayed: the whole
   session is revoked and every token it minted stops working.

A session is checked **live**: `resolvePrincipal` joins `crm.rep_session` on every request, so
signing out, changing a password (which ends every other session), an administrator disabling
the rep, or an administrator revoking the rep's sessions takes effect on the next request rather
than when the access token expires. The session check runs before the rep's status check, so a
disabled rep is told **401** (sign in again), not 403.

The external identity provider path is unchanged and still works when `OIDC_ISSUER` is set;
it is now optional, and the API refuses to start only when **neither** it nor
`CRM_SESSION_KEY` is configured.

### Passwords

- **scrypt** over `HMAC-SHA256(pepper, password)`, encoded with its parameters in the string
  (`scrypt$n$r$p$salt$hash`) so a stored hash survives a change of defaults. The pepper is
  `CRM_PASSWORD_PEPPER` from the environment and is never in the database, so a copy of
  `crm.rep_login` is not enough to guess against. `CRM_PASSWORD_PEPPER_VERSION` names the
  current one and `CRM_PASSWORD_PEPPER_RETIRED` holds earlier ones (`version:value`, comma
  separated); a hash under a retired pepper or weaker parameters is rehashed on the next
  successful sign-in. The lessons carried from CrossEngin's `password.ts`: the async form
  only, `maxmem` computed as `256·r·(n+p+2)` (not `128·N·r`), two cost ceilings (CPU and
  memory, because `p` buys CPU for free and `r` buys memory), and a timing equaliser that
  derives under the **current** parameters.
- A placeholder or weak secret refuses the boot (`WeakSecretError`): a value starting with
  `REPLACE_WITH`, shorter than 32 bytes, or with fewer than 16 distinct byte values.
- Passwords are 12–256 characters, must not be the email, and a new one must differ from the
  current one.
- **Lockout**: 5 wrong passwords lock the login for 15 minutes. The attempt is reserved in the
  same statement that checks the lock, so fifty parallel guesses cannot all pass the check.
  A locked account is refused **with the same body as a wrong password**, so the refusal is
  not an oracle for which emails exist; an unknown email and an unknown company spend the same
  derivation work. Every attempt is an append-only `crm.sign_in_event`. An administrator can
  unlock; setting a password also clears the lock.
- **Concurrency**: derivations are admitted at `CRM_SIGNIN_CONCURRENCY` (default 3) at a time,
  so a burst of sign-ins cannot starve the libuv pool the rest of the API shares; past the
  queue limit a sign-in is refused `429`.

There is no self-registration and no "forgot password" by default. An administrator creates the
rep and issues a **first password** (shown once, `cache-control: no-store`), which only works
through `POST /v1/auth/password/setup`: the rep must choose their own before a session is
issued. An administrator can reissue one at any time, which ends the rep's sessions.

With `CRM_PASSWORD_RESET_EMAIL=on` and SMTP configured, `POST /v1/auth/password/forgot` mails a
one-hour reset link (`<CRM_PUBLIC_URL>/#/reset?ticket=…`) to the address in
`crm.rep_notify_address`. It answers `202` with the same body whether or not anybody matched.
Off (the default), the route answers `404` and the screen says to ask an administrator.

### Passkeys

A rep who has signed in can register a passkey from the Security screen and use it next time
instead of the password. Registration asks for a **resident key** and **user verification**,
`attestation: "none"`; sign-in uses discoverable credentials, so the rep does not type an email.
The server checks the challenge (single use, five minutes), the origin against
`CRM_WEBAUTHN_ORIGINS`, the RP ID hash against `CRM_WEBAUTHN_RP_ID`, the UP and **UV** flags,
the signature (ES256, Ed25519 or RS256) and the signature counter (a counter that goes backwards
is refused as a clone). Registering or removing a passkey requires a sign-in in the last
15 minutes. Tested end to end with a software authenticator (`packages/signin`).

### A company's own identity provider

Each tenant may name its own OIDC provider in `crm.sign_in_policy`: issuer, client id, scopes,
and the **name** of the environment variable holding its client secret
(`CRM_SSO_SECRET_<SUFFIX>`). The secret itself never touches the database: whoever can read the
database cannot sign in as the company, and the prefix means a tenant cannot point its policy at
`CRM_SESSION_KEY` or the pepper. The tenant also chooses which ways in it allows
(`allow_password`, `allow_passkey`, `allow_sso`).

The CRM is a **confidential client** of that provider. The flow:

1. The app sends the browser to
   `GET /v1/auth/sso/start?company=<code>&redirect_uri=<app uri>&state=<app state>&code_challenge=<S256>&code_challenge_method=S256`.
2. The CRM redirects to the provider with its **own** state, nonce and PKCE, remembering the
   app's.
3. The provider returns to `<CRM_PUBLIC_URL>/v1/auth/sso/callback`. The CRM exchanges the code
   with the client secret, verifies the ID token (issuer, audience, nonce, signature against the
   provider's JWKS) and finds the rep.
4. The CRM redirects to the app's `redirect_uri` with a **CRM** code (two minutes, single use),
   the app's `state`, and `iss` (RFC 9207). On a refusal it sends `error` and
   `error_description` instead.
5. The app redeems it: `POST /v1/auth/token` with JSON
   `{"grant_type":"authorization_code","code":…,"code_verifier":…,"redirect_uri":…}`.

**A rep is matched by `(issuer, subject)`, never by email alone.** The first link is made either
by an administrator naming the subject, or — inside a window an administrator opens for that rep
(`POST /v1/admin/sign-in/reps/:id/sso-link {hours}`) — by the provider's **verified** email,
when the rep has no link for that issuer yet. From then on only the subject matches; a different
subject arriving with the same email is refused, not re-linked, so a provider account renamed or
re-created cannot take over a rep.

### The mobile app's contract (for the mobile slice)

The phone app is a public client of the **CRM**, never of the company's provider:

- It uses the system browser (ASWebAuthenticationSession / Custom Tabs), never an embedded web
  view.
- Its redirect URI must be on the tenant's allow-list, `crm.sign_in_policy.app_redirect_uris`,
  set by an administrator. Accepted forms (RFC 8252): `https://…` (including a claimed App Link
  or universal link), `http://127.0.0.1:<port>/…` or `http://localhost…` for development, or a
  private-use scheme in **reverse-DNS** form such as `com.example.crm:/oauth`. A bare `crmapp:`,
  any other `http` host, a fragment or embedded credentials are refused. The list is compared
  **whole, byte for byte** — no prefixes, no patterns.
- It must send PKCE with `S256`, check that `state` matches and that `iss` equals the CRM's
  public URL, and redeem the code within two minutes with the same `redirect_uri`.
- It receives the same access/refresh pair as the web app and refreshes it the same way.
  Password and passkey sign-in are the same JSON routes it already calls.

### Isolation

Every new table carries `tenant_id`, row-level security through `crm.apply_tenant_isolation`,
composite foreign keys `(tenant_id, x) REFERENCES parent(tenant_id, id)` and a
`crm.data_disposition` row. The routes that run before a tenant is known (`/v1/auth/methods`,
`/sign-in`, `/sso/*`, `/token`, passkey sign-in) resolve the tenant from the company code or the
token's own `tenant` part and then work only inside that tenant's context. `crm.tenant.sign_in_code`
is the one registry column a person can type, and it is allow-listed by name in the schema
contract test. The ERP is untouched: nothing in this slice talks to the ERP, and the existing
isolation contract tests (composite FKs, unique indexes, schema) pass with the new tables added
to their tables.

## Environment

| Variable | Required | Meaning |
|---|---|---|
| `CRM_SESSION_KEY` | for built-in sign-in | Ed25519 seed (base64, 32 bytes) the CRM signs sessions with |
| `CRM_SESSION_KEY_PREVIOUS` | no | the previous seed, still accepted for verification |
| `CRM_SESSION_ISSUER` | no | the `iss` of CRM tokens; defaults to `CRM_PUBLIC_URL`, else `urn:crm-pharma:session` |
| `CRM_PASSWORD_PEPPER` | with the session key | ≥ 32 bytes, high entropy |
| `CRM_PASSWORD_PEPPER_VERSION` / `_RETIRED` | no | rotation |
| `CRM_PUBLIC_URL` | for SSO and reset email | the CRM's own origin |
| `CRM_WEBAUTHN_RP_ID` / `_RP_NAME` / `_ORIGINS` | for passkeys | without `_RP_ID` passkeys are off |
| `CRM_PASSWORD_RESET_EMAIL` | no | `on` enables the reset email; needs `SMTP_*` |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_TRANSPORT`, `SMTP_FROM`, `SMTP_USERNAME`, `SMTP_PASSWORD` | for the reset email | the CRM's own relay |
| `CRM_SIGNIN_CONCURRENCY` | no | simultaneous password derivations |
| `CRM_SSO_SECRET_<SUFFIX>` | per company using SSO | the client secret a tenant's policy names |

## Consequences

- A company without an identity provider can use the CRM, and each company can bring its own.
- Ending a rep's access is immediate and the CRM's to do.
- The CRM now holds credentials, so its database backups contain password hashes. The pepper
  being outside the database is what keeps a stolen backup from being an offline guessing target.

## Open

- ~~**The outbox's reauthenticate path does not try a refresh first.** The app refreshes on a
  timer, before a drain, and on coming back online; a refusal classified `reauthenticate` mid-drain
  still sends the rep to the sign-in screen.~~ Closed by ADR-0016 §4.
- **Microsoft Entra omits `email_verified` by default**, so the verified-email first link does not
  work there; an administrator must link by subject, or the tenant must add the optional claim.
- ~~The reset email has no per-address rate limit beyond the lockout and the generic route.~~
  Closed by ADR-0016 §5.
- ~~No admin route lists a rep's active sessions individually; revocation is all-or-nothing.~~
  Closed by ADR-0016 §6.
- ~~The sign-in activity screen shows the latest events, not a filtered or exported history.~~
  Closed by ADR-0016 §7.
