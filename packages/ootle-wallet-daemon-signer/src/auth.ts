//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import type { Permission } from "@tari-project/ootle-ts-bindings";
import type { WalletDaemonClient } from "@tari-project/wallet_jrpc_client";
import { SignerError } from "@tari-project/ootle";

const DEFAULT_APP_NAME = "tari-wallet-sdk";
const DEFAULT_PERMISSIONS: Permission[] = ["Admin"];
// WebAuthn caps `user.id` at 64 bytes, and browsers reject a longer one with a `TypeError`
const MAX_WEBAUTHN_USER_ID_BYTES = 64;

// `atob` is a cross-runtime built-in (browser, Node ≥ 16, Workers), so decoding
// via `Uint8Array.from` sidesteps the `buffer` polyfill the WebAuthn code
// previously pulled in. webauthn-rs sends URL-safe, unpadded base64 (RFC 4648 §5,
// `Base64UrlSafeData`), so normalise `-`/`_` → `+`/`/` and re-pad to a multiple of
// 4 before decoding — `atob` is strict about both the alphabet and the padding.
// The explicit `ArrayBuffer` parameterisation keeps the result assignable to
// WebAuthn's `BufferSource` (which excludes `SharedArrayBuffer`).
export function base64ToBytes(s: string): Uint8Array<ArrayBuffer> {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = b64.padEnd(Math.ceil(b64.length / 4) * 4, "=");
  let binary: string;
  try {
    binary = atob(padded);
  } catch (cause) {
    throw new SignerError("Invalid base64 string in WebAuthn challenge or credential ID", { cause });
  }
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function asByteArray(value: unknown): Uint8Array | null {
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

/**
 * Convert a browser `Credential` (`PublicKeyCredential`) into a JSON-serializable object
 * matching `webauthn-rs`'s `PublicKeyCredential` / `RegisterPublicKeyCredential` shapes.
 *
 * Browsers without WebAuthn Level-3 `PublicKeyCredential.prototype.toJSON()` expose `rawId`
 * and `response.*` (`clientDataJSON`, `attestationObject`, `authenticatorData`, `signature`,
 * `userHandle`) via non-enumerable DOM prototype getters returning `ArrayBuffer`s, which plain
 * `JSON.stringify` serializes as `{}`.
 */
function serializePublicKeyCredential(credential: Credential): object {
  const candidate = credential as unknown as {
    id?: unknown;
    rawId?: unknown;
    type?: unknown;
    authenticatorAttachment?: unknown;
    response?: Record<string, unknown>;
    toJSON?: () => object;
    getClientExtensionResults?: () => Record<string, unknown>;
  };

  if (typeof candidate.toJSON === "function") {
    return candidate.toJSON();
  }

  const rawIdBytes = asByteArray(candidate.rawId);
  if (rawIdBytes === null || typeof candidate.response !== "object" || candidate.response === null) {
    return credential as unknown as object;
  }

  const id = typeof candidate.id === "string" && candidate.id.length > 0 ? candidate.id : bytesToBase64Url(rawIdBytes);
  const type = typeof candidate.type === "string" ? candidate.type : "public-key";
  const resp = candidate.response;
  const clientDataBytes = asByteArray(resp.clientDataJSON);
  const attestationBytes = asByteArray(resp.attestationObject);
  const extensionResults =
    typeof candidate.getClientExtensionResults === "function" ? candidate.getClientExtensionResults() : {};

  if (attestationBytes !== null) {
    const getTransports = resp.getTransports as (() => string[]) | undefined;
    const transports = typeof getTransports === "function" ? getTransports.call(resp) : undefined;
    return {
      id,
      rawId: bytesToBase64Url(rawIdBytes),
      type,
      ...(typeof candidate.authenticatorAttachment === "string"
        ? { authenticatorAttachment: candidate.authenticatorAttachment }
        : {}),
      response: {
        attestationObject: bytesToBase64Url(attestationBytes),
        ...(clientDataBytes !== null ? { clientDataJSON: bytesToBase64Url(clientDataBytes) } : {}),
        ...(Array.isArray(transports) ? { transports } : {}),
      },
      extensions: extensionResults,
    };
  }

  const authenticatorDataBytes = asByteArray(resp.authenticatorData);
  const signatureBytes = asByteArray(resp.signature);
  const userHandleBytes = asByteArray(resp.userHandle);

  return {
    id,
    rawId: bytesToBase64Url(rawIdBytes),
    type,
    ...(typeof candidate.authenticatorAttachment === "string"
      ? { authenticatorAttachment: candidate.authenticatorAttachment }
      : {}),
    response: {
      ...(authenticatorDataBytes !== null ? { authenticatorData: bytesToBase64Url(authenticatorDataBytes) } : {}),
      ...(clientDataBytes !== null ? { clientDataJSON: bytesToBase64Url(clientDataBytes) } : {}),
      ...(signatureBytes !== null ? { signature: bytesToBase64Url(signatureBytes) } : {}),
      userHandle: userHandleBytes !== null ? bytesToBase64Url(userHandleBytes) : null,
    },
    clientExtensionResults: extensionResults,
  };
}

interface WebAuthnCredentialDescriptor {
  id: string;
  type: PublicKeyCredentialType;
  transports?: AuthenticatorTransport[];
}

/** Shape of the challenge object returned by `webauthn.auth_start`. */
interface WebAuthnAuthChallenge {
  publicKey: {
    challenge: string;
    rpId?: string;
    timeout?: number;
    userVerification?: UserVerificationRequirement;
    allowCredentials?: WebAuthnCredentialDescriptor[];
  };
}

/** Shape of the public_key object returned by `webauthn.reg_start`. */
interface WebAuthnPublicKeyOptions {
  challenge: string;
  rp?: { name?: string; id?: string };
  user?: { id?: string; name?: string; displayName?: string };
  pubKeyCredParams?: PublicKeyCredentialParameters[];
  timeout?: number;
  excludeCredentials?: WebAuthnCredentialDescriptor[];
}

export interface AuthOptions {
  /**
   * Permissions to request from the wallet daemon. Defaults to `["Admin"]`. Not applied when
   * this call enrols the wallet's first WebAuthn credential: that bootstrap token is always `Admin`.
   */
  permissions?: Permission[];
  /** Application name used as the WebAuthn username/identifier. Defaults to `"tari-wallet-sdk"`. */
  appName?: string;
  /**
   * One-time setup token for enrolling the wallet's first passkey. `tari_ootle_walletd` prints it at
   * startup and writes it to `<base_path>/setup_token`. Needed only while the wallet has no passkey.
   */
  setupToken?: string;
}

/**
 * Authenticate with the wallet daemon, automatically handling the configured
 * auth method ("none" or "webauthn").
 *
 * For "none", a token is requested directly. Works in both browsers and Node.
 * For "webauthn", the browser's WebAuthn API is used to register or login,
 * then the resulting credential is exchanged for a token. **Browser-only** —
 * in Node, pass `authToken` to `WalletDaemonSigner.connect({ url, authToken })`
 * instead of calling this flow.
 *
 * @returns The JWT auth token.
 * @throws {SignerError} if the daemon advertises an unsupported auth method, the
 *   WebAuthn flow is invoked outside a browser, the WebAuthn challenge is malformed,
 *   or the user cancels the WebAuthn prompt.
 */
export async function authenticate(client: WalletDaemonClient, options?: AuthOptions): Promise<string> {
  const permissions = options?.permissions ?? DEFAULT_PERMISSIONS;
  const appName = options?.appName ?? DEFAULT_APP_NAME;

  const { method } = await client.authGetMethod();

  switch (method) {
    case "none":
      return client.authRequest(permissions, "None");
    case "webauthn":
      return authenticateWebAuthn(client, appName, permissions, options?.setupToken);
    default:
      throw new SignerError(
        `Unsupported wallet daemon auth method: ${method}. ` +
          `Configure the daemon for one of: "none" or "webauthn", and pass that value to WalletDaemonSigner.connect.`,
      );
  }
}

async function authenticateWebAuthn(
  client: WalletDaemonClient,
  appName: string,
  permissions: Permission[],
  setupToken: string | undefined,
): Promise<string> {
  // Feature-detect the browser WebAuthn API up front. `globalThis.navigator` is the
  // universally-safe form: a bare `navigator` reference throws `ReferenceError` in Node,
  // whereas the `globalThis.navigator` access returns `undefined`. The matching error
  // wording is contract — it is also quoted in the daemon-signer README and the Node
  // quickstart; do not drift the message without updating those sources.
  if (typeof globalThis.navigator === "undefined" || !globalThis.navigator.credentials) {
    throw new SignerError(
      "WebAuthn is browser-only. Run in a browser, or pass `authToken` explicitly to " +
        "`WalletDaemonSigner.connect({ url, authToken })` from Node.",
    );
  }

  // "Is this wallet enrolled?" — the wallet is single-user, so this is wallet-wide, not per `appName`.
  const { registered } = await client.webauthnAlreadyRegistered({});

  if (registered) {
    return webauthnLogin(client, permissions);
  } else {
    return webauthnRegister(client, appName, setupToken);
  }
}

async function webauthnLogin(client: WalletDaemonClient, permissions: Permission[]): Promise<string> {
  const startResponse = await client.webauthnAuthStart({});

  if (!startResponse.challenge) {
    throw new SignerError("WebAuthn auth start: missing challenge");
  }

  const challengeResponse = startResponse.challenge as WebAuthnAuthChallenge;
  if (!challengeResponse.publicKey?.challenge) {
    throw new SignerError("WebAuthn auth start: malformed challenge response");
  }
  const { publicKey } = challengeResponse;

  const challenge = base64ToBytes(publicKey.challenge);
  const allowCredentials: PublicKeyCredentialDescriptor[] = (publicKey.allowCredentials ?? []).map((cred) => ({
    id: base64ToBytes(cred.id),
    type: cred.type,
    ...(Array.isArray(cred.transports) ? { transports: cred.transports } : {}),
  }));

  const credential = await navigator.credentials.get({
    publicKey: {
      challenge,
      ...(publicKey.rpId !== undefined ? { rpId: publicKey.rpId } : {}),
      allowCredentials,
      timeout: publicKey.timeout ?? 60000,
      userVerification: publicKey.userVerification ?? "required",
    },
  });

  if (!credential) {
    throw new SignerError("WebAuthn authentication was cancelled");
  }

  return client.authRequest(permissions, {
    WebAuthN: {
      session_id: startResponse.session_id,
      credential: serializePublicKeyCredential(credential),
    },
  });
}

/**
 * Enrol the wallet's first (and only) WebAuthn credential. The daemon refuses enrolment once the
 * wallet has a credential, and the bootstrap token it returns carries a fixed `Admin` permission
 * set of its choosing — the caller's requested permissions do not apply to it.
 *
 * The daemon refuses the first enrolment without its one-time setup token.
 */
async function webauthnRegister(
  client: WalletDaemonClient,
  appName: string,
  setupToken: string | undefined,
): Promise<string> {
  if (setupToken === undefined) {
    throw new SignerError(
      "The wallet daemon has no passkey yet, and enrolling the first one needs its one-time setup token. " +
        "Pass `setupToken` to `WalletDaemonSigner.connect` (tari_ootle_walletd prints it at startup and writes it " +
        "to `<base_path>/setup_token`).",
    );
  }
  const fallbackUserId = new TextEncoder().encode(appName);
  if (fallbackUserId.length > MAX_WEBAUTHN_USER_ID_BYTES) {
    throw new SignerError(
      `appName is ${fallbackUserId.length} bytes in UTF-8, but a WebAuthn user.id is limited to ` +
        `${MAX_WEBAUTHN_USER_ID_BYTES} bytes`,
    );
  }
  const startResponse = await client.webauthnStartRegistration({ username: appName, setup_token: setupToken });

  if (!startResponse.public_key) {
    throw new SignerError("WebAuthn registration start: missing public_key");
  }

  const serverOptions = startResponse.public_key as WebAuthnPublicKeyOptions;
  if (!serverOptions.challenge) {
    throw new SignerError("WebAuthn registration start: malformed public_key response");
  }
  const challenge = base64ToBytes(serverOptions.challenge);
  const resolvedUserId = serverOptions.user?.id ? base64ToBytes(serverOptions.user.id) : fallbackUserId;
  if (resolvedUserId.length > MAX_WEBAUTHN_USER_ID_BYTES) {
    throw new SignerError(
      `WebAuthn registration user.id is ${resolvedUserId.length} bytes, exceeding the ` +
        `${MAX_WEBAUTHN_USER_ID_BYTES}-byte WebAuthn limit`,
    );
  }
  const excludeCredentials: PublicKeyCredentialDescriptor[] = (serverOptions.excludeCredentials ?? []).map((cred) => ({
    id: base64ToBytes(cred.id),
    type: cred.type,
    ...(Array.isArray(cred.transports) ? { transports: cred.transports } : {}),
  }));

  const credential = await navigator.credentials.create({
    publicKey: {
      rp: {
        name: serverOptions.rp?.name ?? "Tari Wallet",
        id: serverOptions.rp?.id ?? globalThis.location?.hostname,
      },
      user: {
        id: resolvedUserId,
        name: serverOptions.user?.name ?? appName,
        displayName: serverOptions.user?.displayName ?? appName,
      },
      challenge,
      pubKeyCredParams: serverOptions.pubKeyCredParams ?? [
        { type: "public-key", alg: -8 }, // Ed25519
        { type: "public-key", alg: -7 }, // ES256
        { type: "public-key", alg: -257 }, // RS256
      ],
      timeout: serverOptions.timeout ?? 60000,
      excludeCredentials,
      attestation: "none",
      authenticatorSelection: {
        userVerification: "required",
      },
    },
  });

  if (!credential) {
    throw new SignerError("WebAuthn registration was cancelled");
  }

  const { token } = await client.webauthnFinishRegistration({
    session_id: startResponse.session_id,
    credential: serializePublicKeyCredential(credential),
    setup_token: setupToken,
  });
  if (!token) {
    throw new SignerError("WebAuthn registration finish: the daemon returned no token");
  }

  return token;
}
