//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import type { Instruction, TransactionSignature, UnsignedTransactionV1 } from "@tari-project/ootle-ts-bindings";
import { WalletDaemonClient, isApiKey } from "@tari-project/wallet_jrpc_client";
import {
  InvalidArgumentError,
  OotleError,
  type Signer,
  SignerError,
  assertByteLength,
  canonicalAuthorizers,
  fromHexStr,
  isStealthTransferInstruction,
  toHexStr,
} from "@tari-project/ootle";
import { authenticate, type AuthOptions } from "./auth";

const RAW_JSON_KEY = "__ootleRawJson";

/**
 * Normalize a wallet daemon base or endpoint URL for `WalletDaemonClient.usingFetchTransport`.
 *
 * `tari_ootle_walletd` mounts JSON-RPC at `/json_rpc` (and `/json-rpc`), while serving the web UI
 * HTML fallback at `/`. When a caller supplies a bare origin (`"http://localhost:18103"` or
 * `"http://localhost:18103/"`), append `/json_rpc` so requests reach the JSON-RPC handler rather
 * than receiving `200 OK` HTML. Explicit non-root paths (`/json_rpc`, `/json-rpc`, reverse-proxy
 * subpaths) are preserved verbatim.
 */
function normalizeDaemonUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    throw new InvalidArgumentError("WalletDaemonSigner: url must be a non-empty string");
  }
  if (trimmed === "/") {
    return "/json_rpc";
  }
  if (trimmed.startsWith("/")) {
    return trimmed;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (cause) {
    throw new InvalidArgumentError(`WalletDaemonSigner: invalid daemon URL "${trimmed}"`, { cause });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new InvalidArgumentError(
      `WalletDaemonSigner: unsupported URL protocol "${parsed.protocol}" (expected http: or https:)`,
    );
  }
  if (parsed.pathname === "/") {
    parsed.pathname = "/json_rpc";
    return parsed.toString();
  }
  return trimmed;
}

function validateNonEmptyToken(token: string, context: string): string {
  const trimmed = token.trim();
  if (trimmed.length === 0) {
    throw new InvalidArgumentError(`${context}: authToken must be a non-empty string`);
  }
  return trimmed;
}

/**
 * Parse a raw-JSON stealth statement fragment into a structured JS value while preserving bare
 * integers outside `Number.MAX_SAFE_INTEGER` as `bigint` (which `WalletDaemonClient`'s transport
 * serializes losslessly as decimal strings accepted by `ootle_serde::str_number`).
 */
function parseLosslessJsonFragment(fragment: string): unknown {
  let tag = "__ootleBigInt_";
  while (fragment.includes(tag)) {
    tag += "x_";
  }
  const tagged = fragment.replace(
    /("(?:\\.|[^"\\])*")|(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g,
    (match, strLiteral: string | undefined, numLiteral: string | undefined) => {
      if (strLiteral !== undefined || numLiteral === undefined || !/^-?\d+$/.test(numLiteral)) {
        return match;
      }
      return Number.isSafeInteger(Number(numLiteral)) ? match : `"${tag}${numLiteral}"`;
    },
  );
  return JSON.parse(tagged, (_key, value: unknown) =>
    typeof value === "string" && value.startsWith(tag) ? BigInt(value.slice(tag.length)) : value,
  );
}

function hasRawStatementCarrier(instruction: Instruction): boolean {
  if (!isStealthTransferInstruction(instruction)) {
    return false;
  }
  const stmt = instruction.StealthTransfer.statement as unknown;
  return typeof stmt === "object" && stmt !== null && RAW_JSON_KEY in stmt;
}

function unwrapInstructionCarrier(instruction: Instruction): Instruction {
  if (!hasRawStatementCarrier(instruction) || !isStealthTransferInstruction(instruction)) {
    return instruction;
  }
  const raw = (instruction.StealthTransfer.statement as unknown as Record<string, string>)[RAW_JSON_KEY];
  return {
    StealthTransfer: {
      ...instruction.StealthTransfer,
      statement: parseLosslessJsonFragment(raw) as typeof instruction.StealthTransfer.statement,
    },
  };
}

/**
 * Unwrap any `__ootleRawJson` stealth statement carriers before handing `unsignedTx` to
 * `WalletDaemonClient.sendRequest`; returns `unsignedTx` unchanged by reference when none exist.
 */
function unwrapRawFragmentsForJrpc(unsignedTx: UnsignedTransactionV1): UnsignedTransactionV1 {
  const hasFeeCarrier =
    Array.isArray(unsignedTx.fee_instructions) && unsignedTx.fee_instructions.some(hasRawStatementCarrier);
  const hasMainCarrier = Array.isArray(unsignedTx.instructions) && unsignedTx.instructions.some(hasRawStatementCarrier);
  if (!hasFeeCarrier && !hasMainCarrier) {
    return unsignedTx;
  }
  return {
    ...unsignedTx,
    fee_instructions: hasFeeCarrier
      ? unsignedTx.fee_instructions.map(unwrapInstructionCarrier)
      : unsignedTx.fee_instructions,
    instructions: hasMainCarrier ? unsignedTx.instructions.map(unwrapInstructionCarrier) : unsignedTx.instructions,
  };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export interface WalletDaemonSignerOptions {
  /** Base URL of the wallet daemon HTTP endpoint, e.g. "http://localhost:18103" */
  url: string;
  /**
   * Token used to authenticate JRPC calls to the wallet daemon.
   * If omitted, {@link WalletDaemonSigner.connect} will automatically authenticate
   * using the daemon's configured auth method (none or WebAuthn).
   */
  authToken?: string;
}

/**
 * A Signer that delegates signing to a running wallet daemon over its JRPC interface,
 * using `@tari-project/wallet_jrpc_client` for all communication.
 *
 * The wallet daemon holds the secret key and returns signatures, so the key never
 * lives in JavaScript memory. This signer is suitable for server-side or trusted
 * environment usage where the wallet daemon is reachable.
 *
 * **Stealth boundary (intentionally not implemented).** Client-side stealth spending and
 * scanning need the raw view secret, which the daemon never exports — it keeps the key and
 * exposes its own *server-side* stealth JRPC instead (`stealthTransfer`, `stealthUtxosList`,
 * `stealthUtxosDecryptValue`, `accountsAssociateStealthResource`, `viewVaultBalance` on
 * `@tari-project/wallet_jrpc_client`). This signer therefore does **not** implement
 * `Signer.addStealthSignature` and its {@link getViewSecret} throws. For client-side stealth
 * spend, use {@link SecretKeyWallet}; for daemon-managed stealth, call the daemon's stealth
 * JRPC methods directly. Daemon-delegated stealth wiring is future work.
 */
export class WalletDaemonSigner implements Signer {
  private readonly client: WalletDaemonClient;
  private _publicKey: Uint8Array | null = null;
  private _address: string | null = null;
  private _accountInfoPromise: Promise<{ publicKey: Uint8Array; address: string }> | null = null;

  private constructor(client: WalletDaemonClient) {
    this.client = client;
  }

  /**
   * Creates a new signer with the given auth token, without verifying connectivity.
   * Prefer `connect()` for eager validation and automatic authentication.
   */
  public static new(options: WalletDaemonSignerOptions & { authToken: string }): WalletDaemonSigner {
    const url = normalizeDaemonUrl(options.url);
    const token = validateNonEmptyToken(options.authToken, "WalletDaemonSigner.new");
    const client = WalletDaemonClient.usingFetchTransport(url);
    if (isApiKey(token)) {
      client.setReauthenticationEnabled(false);
    }
    client.setToken(token);
    return new WalletDaemonSigner(client);
  }

  /**
   * Connect to the daemon and cache the public key / address.
   *
   * If no `authToken` is provided, automatically authenticates using the daemon's
   * configured auth method. For WebAuthn, this triggers the browser's passkey
   * registration or login flow.
   */
  public static async connect(options: WalletDaemonSignerOptions & AuthOptions): Promise<WalletDaemonSigner> {
    const url = normalizeDaemonUrl(options.url);
    const explicitToken =
      options.authToken !== undefined
        ? validateNonEmptyToken(options.authToken, "WalletDaemonSigner.connect")
        : undefined;
    const client = WalletDaemonClient.usingFetchTransport(url);

    const token = explicitToken ?? (await authenticate(client, options));
    if (!token || token.trim().length === 0) {
      throw new SignerError("WalletDaemonSigner.connect: authentication returned an empty token");
    }

    const apiKey = isApiKey(token);
    if (apiKey) {
      client.setReauthenticationEnabled(false);
    }
    client.setToken(token);
    if (!apiKey) {
      client.setReauthenticationEnabled(true);
    }

    const signer = new WalletDaemonSigner(client);
    await signer.fetchAccountInfo();
    return signer;
  }

  public async getAddress(): Promise<string> {
    return (await this.ensureAccountInfo()).address;
  }

  public async getPublicKey(): Promise<Uint8Array> {
    return new Uint8Array((await this.ensureAccountInfo()).publicKey);
  }

  /**
   * Signs `unsignedTx` via the daemon's `transactions.sign` JRPC. `sealPublicKey` is
   * forwarded as hex so the daemon hashes the transaction with the SAME seal public key the
   * SDK's seal step uses — otherwise the per-signer hash and the seal hash diverge and the
   * engine rejects the envelope. `authorizers` (the transaction's full authorizer set, which
   * every signature commits to) is forwarded the same way, as canonical-order hex keys.
   *
   * TODO(daemon): the `transactions.sign` JRPC's acceptance of `seal_public_key` is unverified
   * against a running `tari_ootle_walletd`, and the daemon advertises no capability signal for
   * it. (`walletGetInfo` returns a daemon `version` string, but nothing maps a version to
   * "honours `seal_public_key`", so it cannot answer this question.) This call therefore cannot
   * fail fast the way {@link getViewSecret} does. If the daemon ignores the
   * parameter and hashes with its own pk, the per-signer signatures will not verify and the
   * failure surfaces only LATE — at submit time — as the opaque engine error
   * `"Transaction has one or more invalid signature(s)"`, not here. An unconditional throw is
   * deliberately NOT added: it would break a daemon build that *does* honour `seal_public_key`.
   * Until a daemon-side capability signal lands (tracked by this TODO), use
   * {@link SecretKeyWallet} for client-side signing — it is the supported signer for sealed
   * transactions.
   */
  public async signTransaction(
    unsignedTx: UnsignedTransactionV1,
    sealPublicKey: Uint8Array,
    authorizers: Uint8Array[],
  ): Promise<TransactionSignature[]> {
    assertByteLength(sealPublicKey, 32, "WalletDaemonSigner.signTransaction sealPublicKey");
    const canonicalHexAuthorizers = canonicalAuthorizers(authorizers).map(toHexStr);
    const wireTx = unwrapRawFragmentsForJrpc(unsignedTx);

    let response: { signatures?: unknown };
    try {
      response = await this.client.sendRequest<{ signatures?: unknown }>("transactions.sign", {
        transaction: wireTx,
        seal_public_key: toHexStr(sealPublicKey),
        authorizers: canonicalHexAuthorizers,
      });
    } catch (cause) {
      if (cause instanceof OotleError) {
        throw cause;
      }
      throw new SignerError(`WalletDaemonSigner.signTransaction failed: ${errorMessage(cause)}`, { cause });
    }

    if (!response || !Array.isArray(response.signatures)) {
      throw new SignerError("WalletDaemonSigner.signTransaction: daemon response missing signatures array");
    }
    return response.signatures as TransactionSignature[];
  }

  /**
   * The daemon never exports its view secret, so client-side stealth scanning/spending is
   * unsupported via this signer. Always throws — see the class doc for the server-side
   * stealth JRPC alternative. {@link Signer.addStealthSignature} is likewise not implemented.
   *
   * @throws {SignerError} always — the daemon never exports its view secret.
   */
  public getViewSecret(): Promise<Uint8Array> {
    return Promise.reject(
      new SignerError(
        "WalletDaemonSigner cannot export a view secret: daemon stealth is server-side. " +
          "Use the daemon's stealth JRPC methods (e.g. stealthTransfer, stealthUtxosList), " +
          "or use SecretKeyWallet for client-side stealth spending.",
      ),
    );
  }

  /**
   * Fetches the default account info from the daemon and caches it on this signer.
   * Re-calls are idempotent — once cached, subsequent calls do not re-fetch.
   *
   * @throws {SignerError} if the daemon's `accounts.get_default` response is missing the
   *   public key or address.
   */
  public async fetchAccountInfo(): Promise<void> {
    await this.ensureAccountInfo();
  }

  private async ensureAccountInfo(): Promise<{ publicKey: Uint8Array; address: string }> {
    if (this._publicKey !== null && this._address !== null) {
      return { publicKey: this._publicKey, address: this._address };
    }
    if (this._accountInfoPromise !== null) {
      return this._accountInfoPromise;
    }
    const promise = (async () => {
      const response = await this.client.accountsGetDefault({});
      if (!response.account?.owner_public_key || !response.address) {
        throw new SignerError("Wallet daemon response missing public_key or address");
      }
      const publicKey = assertByteLength(fromHexStr(response.account.owner_public_key), 32, "daemon publicKey");
      const address = response.address;
      this._publicKey = publicKey;
      this._address = address;
      return { publicKey, address };
    })();
    this._accountInfoPromise = promise;
    // Clear the in-flight slot once settled; the trailing catch keeps this side chain from
    // raising an unhandled rejection, since callers observe the error through `promise`.
    promise
      .finally(() => {
        if (this._accountInfoPromise === promise) {
          this._accountInfoPromise = null;
        }
      })
      .catch(() => {});
    return promise;
  }
}
