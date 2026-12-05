//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Buffer } from "buffer";
import { SignerError } from "@tari-project/ootle";
import { authenticate, base64ToBytes } from "./auth";
import { mockWalletDaemonClient } from "./test/fixtures";

describe("base64ToBytes", () => {
  it("decodes unpadded base64url containing `-` and `_`", () => {
    // Random bytes whose standard-base64 form contains both `+`/`/` so the
    // url-safe form contains both `-`/`_`, and whose length is not a multiple of
    // 3 so the url-safe NO_PAD form is unpadded — the exact shape webauthn-rs sends.
    const original = Uint8Array.from([0xfb, 0xff, 0xbf, 0x00, 0x10, 0x83, 0xfe]);
    const b64url = Buffer.from(original).toString("base64url");
    expect(b64url).toMatch(/[-_]/);
    expect(b64url).not.toContain("=");

    expect(base64ToBytes(b64url)).toEqual(original);
  });

  it("still decodes standard padded base64 (normalisation is a superset)", () => {
    const original = Uint8Array.from(Buffer.from("hello"));
    expect(base64ToBytes(Buffer.from(original).toString("base64"))).toEqual(original);
  });

  it("throws SignerError for malformed base64 strings", () => {
    expect(() => base64ToBytes("a")).toThrow(SignerError);
    expect(() => base64ToBytes("invalid!base64")).toThrow(SignerError);
  });
});

describe("authenticate (Node / no navigator)", () => {
  it("returns a token under method=none without touching navigator", async () => {
    // Node ≥ 22 exposes `globalThis.navigator` but does not expose `navigator.credentials` —
    // the latter is the actual WebAuthn entry. Either condition firing in the auth.ts guard
    // (no navigator, or no navigator.credentials) is enough to gate the browser-only branch.
    expect(globalThis.navigator?.credentials).toBeUndefined();

    const token = await authenticate(
      mockWalletDaemonClient({
        authGetMethod: async () => ({ method: "none" }),
        authRequest: async () => "node-token",
      }),
    );
    expect(token).toBe("node-token");
  });

  it("throws the canonical actionable error under method=webauthn", async () => {
    const client = mockWalletDaemonClient({
      authGetMethod: async () => ({ method: "webauthn" }),
    });

    await expect(authenticate(client)).rejects.toThrow(SignerError);
    await expect(authenticate(client)).rejects.toThrow(/WebAuthn is browser-only/);
    await expect(authenticate(client)).rejects.toThrow(
      /pass `authToken` explicitly to `WalletDaemonSigner\.connect\(\{ url, authToken \}\)`/,
    );
  });

  it("throws SignerError 'Unsupported wallet daemon auth method' for an unknown method", async () => {
    const client = mockWalletDaemonClient({
      // The daemon's auth-method enum is `"none" | "webauthn"`; anything else flows through
      // the switch default in `auth.ts` (line ~60). Cast to `never` to satisfy the typed mock.
      authGetMethod: async () => ({ method: "future-method" as never }),
    });

    await expect(authenticate(client)).rejects.toThrow(SignerError);
    await expect(authenticate(client)).rejects.toThrow(/Unsupported wallet daemon auth method: future-method/);
  });
});

// follow-up: the "missing/malformed" daemon-response validations are deliberately
// skipped here. They guard a daemon response shape that is still in flux, and
// adding tests now would mean rewriting them when the daemon's API evolves. Cover
// them when the shape stabilises. The base64url challenge/credential-id decoding
// and the two cancellation paths ARE covered below.
describe("authenticate WebAuthn flows", () => {
  // Tracking the original so `afterEach` can restore it cleanly. Without this the
  // installed navigator stub leaks into other test files (anything reading
  // `navigator.userAgent` is sensitive).
  const origNavigator = globalThis.navigator;
  let credentialsCreate: ReturnType<typeof vi.fn>;
  let credentialsGet: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    credentialsCreate = vi.fn();
    credentialsGet = vi.fn();
    Object.defineProperty(globalThis, "navigator", {
      value: {
        credentials: {
          create: credentialsCreate,
          get: credentialsGet,
        },
      },
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "navigator", {
      value: origNavigator,
      configurable: true,
      writable: true,
    });
  });

  it("decodes the base64url registration challenge before calling navigator.credentials.create", async () => {
    credentialsCreate.mockResolvedValue(null);

    const challengeBytes = Uint8Array.from([0xfb, 0xff, 0xbf, 0x00, 0x10, 0x83, 0xfe]);
    const challengeB64Url = Buffer.from(challengeBytes).toString("base64url");
    expect(challengeB64Url).toMatch(/[-_]/);

    const webauthnStartRegistration = vi.fn(async () => ({
      session_id: "reg-session",
      public_key: { challenge: challengeB64Url },
    }));
    const client = mockWalletDaemonClient({
      authGetMethod: async () => ({ method: "webauthn" }),
      webauthnAlreadyRegistered: async () => ({ registered: false }),
      webauthnStartRegistration,
    });

    await expect(authenticate(client, { setupToken: "setup-123" })).rejects.toThrow(
      /WebAuthn registration was cancelled/,
    );
    expect(webauthnStartRegistration).toHaveBeenCalledWith({ username: "tari-wallet-sdk", setup_token: "setup-123" });
    expect(credentialsCreate).toHaveBeenCalledTimes(1);
    expect(credentialsCreate.mock.calls[0][0].publicKey.challenge).toEqual(challengeBytes);
  });

  it("UTF-8 encodes non-ASCII appName into user.id during WebAuthn registration", async () => {
    credentialsCreate.mockResolvedValue(null);
    const appName = "Кошелёк-💎";
    const client = mockWalletDaemonClient({
      authGetMethod: async () => ({ method: "webauthn" }),
      webauthnAlreadyRegistered: async () => ({ registered: false }),
      webauthnStartRegistration: async () => ({
        session_id: "reg-session",
        public_key: { challenge: Buffer.from([1, 2, 3, 4]).toString("base64url") },
      }),
    });

    await expect(authenticate(client, { appName, setupToken: "setup-123" })).rejects.toThrow(
      /WebAuthn registration was cancelled/,
    );
    const userId = credentialsCreate.mock.calls[0][0].publicKey.user.id;
    expect(userId).toEqual(new TextEncoder().encode(appName));
  });

  it("accepts a non-ASCII appName of exactly 64 UTF-8 bytes", async () => {
    credentialsCreate.mockResolvedValue(null);
    // 32 Cyrillic letters, 2 bytes each
    const appName = "Ж".repeat(32);
    const client = mockWalletDaemonClient({
      authGetMethod: async () => ({ method: "webauthn" }),
      webauthnAlreadyRegistered: async () => ({ registered: false }),
      webauthnStartRegistration: async () => ({
        session_id: "reg-session",
        public_key: { challenge: Buffer.from([1, 2, 3, 4]).toString("base64url") },
      }),
    });

    await expect(authenticate(client, { appName, setupToken: "setup-123" })).rejects.toThrow(
      /WebAuthn registration was cancelled/,
    );
    expect(credentialsCreate.mock.calls[0][0].publicKey.user.id).toHaveLength(64);
  });

  it("rejects an appName over 64 UTF-8 bytes with SignerError, before starting registration", async () => {
    const webauthnStartRegistration = vi.fn();
    const client = mockWalletDaemonClient({
      authGetMethod: async () => ({ method: "webauthn" }),
      webauthnAlreadyRegistered: async () => ({ registered: false }),
      webauthnStartRegistration,
    });
    // 33 Cyrillic letters: 33 UTF-16 code units, but 66 UTF-8 bytes
    const appName = "Ж".repeat(33);

    const result = authenticate(client, { appName, setupToken: "setup-123" });
    await expect(result).rejects.toThrow(SignerError);
    await expect(result).rejects.toThrow(/66 bytes.*64 bytes/);
    expect(webauthnStartRegistration).not.toHaveBeenCalled();
    expect(credentialsCreate).not.toHaveBeenCalled();
  });

  it("refuses to enrol the first passkey without a setup token, before starting registration", async () => {
    const webauthnStartRegistration = vi.fn();
    const client = mockWalletDaemonClient({
      authGetMethod: async () => ({ method: "webauthn" }),
      webauthnAlreadyRegistered: async () => ({ registered: false }),
      webauthnStartRegistration,
    });

    await expect(authenticate(client)).rejects.toThrow(SignerError);
    await expect(authenticate(client)).rejects.toThrow(/setupToken/);
    expect(webauthnStartRegistration).not.toHaveBeenCalled();
    expect(credentialsCreate).not.toHaveBeenCalled();
  });

  it("decodes the base64url auth challenge and credential ids before calling navigator.credentials.get", async () => {
    credentialsGet.mockResolvedValue(null);

    const challengeBytes = Uint8Array.from([0xfb, 0xff, 0xbf, 0x00, 0x10, 0x83, 0xfe]);
    const credIdBytes = Uint8Array.from([0xff, 0xee, 0xdd, 0x3f, 0xbe]);
    const challengeB64Url = Buffer.from(challengeBytes).toString("base64url");
    const credIdB64Url = Buffer.from(credIdBytes).toString("base64url");
    expect(challengeB64Url).toMatch(/[-_]/);
    expect(credIdB64Url).toMatch(/[-_]/);

    const client = mockWalletDaemonClient({
      authGetMethod: async () => ({ method: "webauthn" }),
      webauthnAlreadyRegistered: async () => ({ registered: true }),
      webauthnAuthStart: async () => ({
        session_id: "auth-session",
        challenge: {
          publicKey: {
            challenge: challengeB64Url,
            allowCredentials: [{ id: credIdB64Url, type: "public-key" }],
          },
        },
      }),
    });

    await expect(authenticate(client)).rejects.toThrow(/WebAuthn authentication was cancelled/);
    expect(credentialsGet).toHaveBeenCalledTimes(1);
    const requestedPublicKey = credentialsGet.mock.calls[0][0].publicKey;
    expect(requestedPublicKey.challenge).toEqual(challengeBytes);
    expect(requestedPublicKey.allowCredentials[0].id).toEqual(credIdBytes);
  });

  it("forwards rpId, timeout, userVerification, and allowCredentials transports, and serializes DOM PublicKeyCredential getters on login", async () => {
    const rawIdBuf = Uint8Array.from([0xfb, 0xff, 0xbf, 0x01]).buffer;
    const authDataBuf = Uint8Array.from([1, 2, 3, 4]).buffer;
    const clientDataBuf = Uint8Array.from([5, 6, 7, 8]).buffer;
    const sigBuf = Uint8Array.from([9, 10, 11, 12]).buffer;
    const userHandleBuf = Uint8Array.from([13, 14]).buffer;

    // Emulate a browser PublicKeyCredential whose fields live on non-enumerable prototype getters
    // and lacks Level-3 toJSON() (so plain JSON.stringify produces `{}`).
    const responseProto = {};
    Object.defineProperties(responseProto, {
      authenticatorData: { get: () => authDataBuf },
      clientDataJSON: { get: () => clientDataBuf },
      signature: { get: () => sigBuf },
      userHandle: { get: () => userHandleBuf },
    });
    const credProto = {
      getClientExtensionResults: () => ({ appid: false }),
    };
    Object.defineProperties(credProto, {
      id: { get: () => Buffer.from(rawIdBuf).toString("base64url") },
      rawId: { get: () => rawIdBuf },
      type: { get: () => "public-key" },
      authenticatorAttachment: { get: () => "cross-platform" },
      response: { get: () => Object.create(responseProto) },
    });
    const domCredential = Object.create(credProto);
    expect(JSON.stringify(domCredential)).toBe("{}");
    credentialsGet.mockResolvedValue(domCredential);

    const authRequest = vi.fn(async (_permissions: unknown, _credentials: unknown) => "jwt-from-login");
    const client = mockWalletDaemonClient({
      authGetMethod: async () => ({ method: "webauthn" }),
      webauthnAlreadyRegistered: async () => ({ registered: true }),
      webauthnAuthStart: async () => ({
        session_id: "auth-session-2",
        challenge: {
          publicKey: {
            challenge: Buffer.from([1, 2, 3]).toString("base64url"),
            rpId: "wallet.example.com",
            timeout: 45000,
            userVerification: "preferred",
            allowCredentials: [
              {
                id: Buffer.from([4, 5, 6]).toString("base64url"),
                type: "public-key",
                transports: ["usb", "hybrid"],
              },
            ],
          },
        },
      }),
      authRequest,
    });

    const token = await authenticate(client);
    expect(token).toBe("jwt-from-login");

    const getOpts = credentialsGet.mock.calls[0][0].publicKey;
    expect(getOpts.rpId).toBe("wallet.example.com");
    expect(getOpts.timeout).toBe(45000);
    expect(getOpts.userVerification).toBe("preferred");
    expect(getOpts.allowCredentials[0].transports).toEqual(["usb", "hybrid"]);

    const sentCred = (authRequest.mock.calls[0][1] as { WebAuthN: { credential: Record<string, unknown> } }).WebAuthN
      .credential;
    expect(JSON.parse(JSON.stringify(sentCred))).toMatchObject({
      id: Buffer.from(rawIdBuf).toString("base64url"),
      rawId: Buffer.from(rawIdBuf).toString("base64url"),
      type: "public-key",
      response: {
        authenticatorData: Buffer.from(authDataBuf).toString("base64url"),
        clientDataJSON: Buffer.from(clientDataBuf).toString("base64url"),
        signature: Buffer.from(sigBuf).toString("base64url"),
        userHandle: Buffer.from(userHandleBuf).toString("base64url"),
      },
      clientExtensionResults: { appid: false },
    });
  });

  it("decodes daemon user.id and excludeCredentials and serializes DOM attestation PublicKeyCredential on registration", async () => {
    const rawIdBuf = Uint8Array.from([0xde, 0xad, 0xbe, 0xef]).buffer;
    const attestationBuf = Uint8Array.from([0xa1, 0xa2, 0xa3]).buffer;
    const clientDataBuf = Uint8Array.from([0xb1, 0xb2, 0xb3]).buffer;

    const responseProto = {
      getTransports: () => ["internal", "hybrid"],
    };
    Object.defineProperties(responseProto, {
      attestationObject: { get: () => attestationBuf },
      clientDataJSON: { get: () => clientDataBuf },
    });
    const credProto = {
      getClientExtensionResults: () => ({ credProps: { rk: true } }),
    };
    Object.defineProperties(credProto, {
      id: { get: () => Buffer.from(rawIdBuf).toString("base64url") },
      rawId: { get: () => rawIdBuf },
      type: { get: () => "public-key" },
      response: { get: () => Object.create(responseProto) },
    });
    const domAttestation = Object.create(credProto);
    expect(JSON.stringify(domAttestation)).toBe("{}");
    credentialsCreate.mockResolvedValue(domAttestation);

    const daemonUserId = Uint8Array.from([0x10, 0x20, 0x30, 0x40, 0xfb, 0xff]);
    const excludedId = Uint8Array.from([0x99, 0x88, 0x77]);
    const webauthnFinishRegistration = vi.fn(async (_req: unknown) => ({ token: "bootstrap-jwt" }));

    const client = mockWalletDaemonClient({
      authGetMethod: async () => ({ method: "webauthn" }),
      webauthnAlreadyRegistered: async () => ({ registered: false }),
      webauthnStartRegistration: async () => ({
        session_id: "reg-session-2",
        public_key: {
          challenge: Buffer.from([7, 8, 9]).toString("base64url"),
          user: {
            id: Buffer.from(daemonUserId).toString("base64url"),
            name: "daemon-user",
            displayName: "Daemon User",
          },
          excludeCredentials: [
            {
              id: Buffer.from(excludedId).toString("base64url"),
              type: "public-key",
              transports: ["internal"],
            },
          ],
        },
      }),
      webauthnFinishRegistration,
    });

    const token = await authenticate(client, { setupToken: "setup-xyz" });
    expect(token).toBe("bootstrap-jwt");

    const createOpts = credentialsCreate.mock.calls[0][0].publicKey;
    expect(createOpts.user).toEqual({
      id: daemonUserId,
      name: "daemon-user",
      displayName: "Daemon User",
    });
    expect(createOpts.excludeCredentials).toEqual([
      {
        id: excludedId,
        type: "public-key",
        transports: ["internal"],
      },
    ]);

    const sentFinish = webauthnFinishRegistration.mock.calls[0][0] as { credential: Record<string, unknown> };
    expect(JSON.parse(JSON.stringify(sentFinish.credential))).toMatchObject({
      id: Buffer.from(rawIdBuf).toString("base64url"),
      rawId: Buffer.from(rawIdBuf).toString("base64url"),
      type: "public-key",
      response: {
        attestationObject: Buffer.from(attestationBuf).toString("base64url"),
        clientDataJSON: Buffer.from(clientDataBuf).toString("base64url"),
        transports: ["internal", "hybrid"],
      },
      extensions: { credProps: { rk: true } },
    });
  });
});
