/**
 * WebAuthn's binary fields, to and from the base64url JSON the API speaks.
 *
 * The browser's API takes and returns `ArrayBuffer`s; the server's routes take strings. These
 * are the only conversions, kept pure so they are tested without a browser — a wrong byte here
 * is a passkey that registers and then never signs in, which a rep would meet in a car park.
 *
 * `PublicKeyCredential.parseCreationOptionsFromJSON` would do this and is not in every WebView a
 * rep's phone runs, which is why it is written out.
 */

export function fromBase64Url(value: string): ArrayBuffer {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes.buffer;
}

export function toBase64Url(value: ArrayBuffer | ArrayBufferView): string {
  const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

interface ServerCredentialDescriptor {
  readonly id: string;
  readonly type: string;
  readonly transports?: readonly string[];
}

/** The server's registration options, as `navigator.credentials.create({ publicKey })` wants them. */
export function creationOptions(server: Record<string, unknown>): PublicKeyCredentialCreationOptions {
  const user = server["user"] as { id: string; name: string; displayName: string };
  const exclude = (server["excludeCredentials"] as ServerCredentialDescriptor[] | undefined) ?? [];
  return {
    challenge: fromBase64Url(server["challenge"] as string),
    rp: server["rp"] as PublicKeyCredentialRpEntity,
    user: { id: fromBase64Url(user.id), name: user.name, displayName: user.displayName },
    pubKeyCredParams: server["pubKeyCredParams"] as PublicKeyCredentialParameters[],
    timeout: server["timeout"] as number,
    attestation: "none",
    authenticatorSelection: server["authenticatorSelection"] as AuthenticatorSelectionCriteria,
    excludeCredentials: exclude.map((c) => ({
      id: fromBase64Url(c.id),
      type: "public-key" as const,
      ...(c.transports !== undefined ? { transports: [...c.transports] as AuthenticatorTransport[] } : {}),
    })),
  };
}

/** The server's sign-in options, as `navigator.credentials.get({ publicKey })` wants them. */
export function requestOptions(server: Record<string, unknown>): PublicKeyCredentialRequestOptions {
  return {
    challenge: fromBase64Url(server["challenge"] as string),
    rpId: server["rpId"] as string,
    timeout: server["timeout"] as number,
    userVerification: "required",
    // Empty on purpose: a resident key is found by the authenticator, which is what lets a rep
    // sign in without typing an email first.
    allowCredentials: [],
  };
}

/** A new credential, as the API's `POST /v1/auth/passkeys` reads it. */
export function registrationJson(credential: PublicKeyCredential): Record<string, unknown> {
  const response = credential.response as AuthenticatorAttestationResponse;
  return {
    id: credential.id,
    rawId: toBase64Url(credential.rawId),
    type: "public-key",
    response: {
      clientDataJSON: toBase64Url(response.clientDataJSON),
      attestationObject: toBase64Url(response.attestationObject),
      ...(typeof response.getTransports === "function" ? { transports: response.getTransports() } : {}),
    },
  };
}

/** A sign-in assertion, as the API's `POST /v1/auth/passkey/sign-in` reads it. */
export function assertionJson(credential: PublicKeyCredential): Record<string, unknown> {
  const response = credential.response as AuthenticatorAssertionResponse;
  return {
    id: credential.id,
    rawId: toBase64Url(credential.rawId),
    type: "public-key",
    response: {
      clientDataJSON: toBase64Url(response.clientDataJSON),
      authenticatorData: toBase64Url(response.authenticatorData),
      signature: toBase64Url(response.signature),
      userHandle: response.userHandle === null ? null : toBase64Url(response.userHandle),
    },
  };
}

/** Whether this browser or WebView can offer a passkey at all. */
export function passkeysAvailable(): boolean {
  return typeof globalThis.PublicKeyCredential === "function" && typeof globalThis.navigator?.credentials?.get === "function";
}
