-- 0101_a_passkey_is_a_second_way_in.sql
--
-- Passkeys (WebAuthn), registered by a rep after a password or SSO sign-in and usable from the
-- web app and from the phone app's WebView (docs/ADR-0007).
--
-- What is stored is the PUBLIC half only: the credential's public key as SubjectPublicKeyInfo
-- DER, its COSE algorithm, and the signature counter. The private key never leaves the
-- authenticator, so a read of this table is a read of nothing that signs in.
--
-- Registration demands a resident (discoverable) key with user verification, so the sign-in
-- screen can ask for "a passkey" without first asking who you are, and so a passkey proves
-- the person and not merely possession of an unlocked phone. Attestation is not requested and
-- not trusted: the CRM does not restrict which authenticator a rep may use, and an attestation
-- it does not check would be decoration.

CREATE TABLE crm.rep_passkey (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES crm.tenant (tenant_id) ON DELETE RESTRICT,
  rep_profile_id   uuid NOT NULL,

  -- The authenticator's credential id, base64url, exactly as the browser reports `rawId`.
  credential_id    text NOT NULL CHECK (credential_id ~ '^[A-Za-z0-9_-]+$' AND length(credential_id) BETWEEN 16 AND 1366),
  public_key_spki  bytea NOT NULL CHECK (octet_length(public_key_spki) BETWEEN 32 AND 2048),
  -- COSE algorithm: -7 ES256, -8 EdDSA, -257 RS256 — the three the registration offers.
  algorithm        integer NOT NULL CHECK (algorithm IN (-7, -8, -257)),
  sign_count       bigint NOT NULL DEFAULT 0 CHECK (sign_count >= 0),
  aaguid           uuid,
  backup_eligible  boolean NOT NULL DEFAULT false,
  transports       text[] NOT NULL DEFAULT '{}',
  label            text NOT NULL CHECK (length(label) BETWEEN 1 AND 80),

  created_at       timestamptz NOT NULL DEFAULT now(),
  last_used_at     timestamptz,

  CONSTRAINT rep_passkey_credential_unique UNIQUE (tenant_id, credential_id),
  CONSTRAINT rep_passkey_rep_profile_id_fkey
    FOREIGN KEY (tenant_id, rep_profile_id) REFERENCES crm.rep_profile (tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX idx_rep_passkey_rep ON crm.rep_passkey (tenant_id, rep_profile_id);

SELECT crm.apply_tenant_isolation('crm.rep_passkey');

INSERT INTO crm.data_disposition
  (table_name, disposition, obligation, obligation_note, retained_reference, question, decided_by, decided_at)
VALUES ('rep_passkey', 'erase', NULL, NULL, NULL, NULL, 'crm:0101', now())
ON CONFLICT (table_name) DO NOTHING;
