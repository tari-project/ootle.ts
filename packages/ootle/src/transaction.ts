//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import type {
  UnsignedTransactionV1,
  TransactionSignature,
  TransactionEnvelope,
  IndexerGetTransactionResultResponse,
  FinalizeOutcome,
  IndexerTransactionFinalizedResult,
  Transaction,
} from "@tari-project/ootle-ts-bindings";
import type { Provider } from "./provider";
import type { Signer } from "./signer";
import type { WatchOptions } from "./types";
import {
  borEncodeTransaction,
  generateKeypair,
  sealTransaction as wasmSealTransaction,
} from "@tari-project/ootle-wasm";
import { assertByteLength, fromHexStr, toHexStr } from "./helpers";
import {
  InvalidArgumentError,
  OperationCancelledError,
  SignerError,
  TransactionRejectedError,
  TransactionTimeoutError,
} from "./errors";
import { RAW_JSON_FRAGMENT } from "./stealth/instruction";
import type { RawJsonFragment } from "./stealth/instruction";
import { decodeExecuteResult } from "./helpers/decode";

/**
 * Serialize an unsigned transaction to the JSON string handed to WASM (`addTransactionSigner`,
 * `sealTransaction`) and to one-time stealth-signature hashing.
 *
 * Identical to `JSON.stringify(unsignedTx)` for any fragment-free transaction — so existing
 * transaction hashes do not shift — but a stealth `statement` is carried as a
 * {@link RawJsonFragment} whose byte-exact `toCompactJson()` string must survive verbatim. Its
 * u64 amounts are bare JSON numbers exceeding 2^53; `JSON.stringify` cannot emit them
 * losslessly. We therefore stringify each carrier as a unique placeholder, then splice the raw
 * fragment in place of the quoted placeholder, never round-tripping the amounts through a JS
 * number.
 *
 * Any `bigint` field (e.g. a large `nonce`) is emitted as a decimal *string*, matching the
 * Tari clients' wire encoding: every 64-bit field on these APIs accepts a string as well as a
 * number, and a string is the only lossless encoding above `Number.MAX_SAFE_INTEGER`. Plain
 * `JSON.stringify` throws on a `bigint`, and the global `BigInt.prototype.toJSON` patch the
 * client packages used to install was removed in 0.39.
 */
export function serializeUnsignedTx(unsignedTx: UnsignedTransactionV1): string {
  const stringifyWithPrefix = (prefix: string): { serialized: string; fragments: string[] } => {
    const collected: string[] = [];
    const out = JSON.stringify(unsignedTx, (_key, value: unknown) => {
      if (typeof value === "bigint") {
        return value.toString();
      }
      if (typeof value === "object" && value !== null && RAW_JSON_FRAGMENT in value) {
        const raw = (value as RawJsonFragment)[RAW_JSON_FRAGMENT];
        if (typeof raw !== "string" || raw.trim().length === 0) {
          throw new InvalidArgumentError("serializeUnsignedTx: raw-JSON fragment must be a non-empty string");
        }
        const placeholder = `${prefix}:${collected.length}__`;
        collected.push(raw);
        return placeholder;
      }
      return value;
    });
    return { serialized: out, fragments: collected };
  };

  let prefix = "__ootleRawJson";
  let { serialized, fragments } = stringifyWithPrefix(prefix);
  if (fragments.length === 0) {
    return serialized;
  }

  // If user transaction strings or fragments happen to mention the chosen placeholder prefix,
  // extend the prefix until it is guaranteed absent from every non-placeholder site.
  const hasPrefixCollision = (json: string, frags: string[], pfx: string): boolean => {
    if (frags.some((f) => f.includes(pfx))) {
      return true;
    }
    let count = 0;
    let idx = json.indexOf(pfx);
    while (idx >= 0) {
      count += 1;
      idx = json.indexOf(pfx, idx + pfx.length);
    }
    return count !== frags.length;
  };
  while (hasPrefixCollision(serialized, fragments, prefix)) {
    prefix += "_";
    ({ serialized, fragments } = stringifyWithPrefix(prefix));
  }

  let spliced = serialized;
  for (let i = 0; i < fragments.length; i++) {
    const quoted = JSON.stringify(`${prefix}:${i}__`);
    const at = spliced.indexOf(quoted);
    if (at < 0) {
      throw new InvalidArgumentError(`serializeUnsignedTx: raw-JSON placeholder ${i} was not emitted`);
    }
    if (spliced.indexOf(quoted, at + quoted.length) >= 0) {
      throw new InvalidArgumentError(`serializeUnsignedTx: raw-JSON placeholder ${i} collided with transaction data`);
    }
    // Splice by slice/concat rather than `String.prototype.replace`: a string replacement
    // interprets `$$`, `$&`, `` $` ``, `$'`, and `$n` in the fragment as substitution
    // patterns and would mangle it. The verbatim fragment must survive byte-exact.
    spliced = spliced.slice(0, at) + fragments[i] + spliced.slice(at + quoted.length);
  }
  return spliced;
}

/**
 * Resolves unversioned inputs in the unsigned transaction by fetching their current
 * version from the provider.
 */
export async function resolveTransaction(
  provider: Provider,
  unsignedTx: UnsignedTransactionV1,
): Promise<UnsignedTransactionV1> {
  const resolvedInputs = await provider.resolveInputs(unsignedTx.inputs);
  return { ...unsignedTx, inputs: resolvedInputs };
}

/**
 * A seal keypair: the throwaway key the seal signature is produced with.
 *
 * Both fields are expected to be exactly 32 bytes. The length invariant is
 * enforced at the trust boundary (in {@link signTransaction}) rather than via
 * a branded type — see the README scope decision on asserted-`Uint8Array` as
 * the default for non-stealth 32-byte values.
 */
export interface SealKeypair {
  secret_key: Uint8Array;
  public_key: Uint8Array;
}

/**
 * Generate a fresh seal keypair (a thin wrapper over the WASM `generateKeypair`).
 *
 * Exposed so a caller that needs the seal **public key before sealing** can fix the
 * keypair once and thread the same public key through other signatures that hash with
 * it (the stealth one-time authorizations — see {@link signTransaction}'s `sealKeypair`
 * parameter). Keeps `@tari-project/ootle-wasm` out of the `stealth/` module.
 */
export function generateSealKeypair(): SealKeypair {
  const { secret_key, public_key } = generateKeypair();
  return { secret_key, public_key };
}

/**
 * Assemble a TransactionSignature from a 32-byte public key and a 64-byte sr25519 signature
 * (the public nonce `R`, then the scalar `s` with the sr25519 marker bit set in its last byte).
 * Asserts both lengths at the trust boundary so length regressions surface here, not deeper.
 */
export function buildTransactionSignature(publicKey: Uint8Array, signature: Uint8Array): TransactionSignature {
  return {
    public_key: toHexStr(assertByteLength(publicKey, 32, "publicKey")),
    signature: toHexStr(assertByteLength(signature, 64, "sr25519 signature")),
  };
}

/**
 * Orders authorizer public keys canonically: ascending by bytes, without repeats.
 *
 * Every 32-byte key is length-checked. This is the order the mempool requires of a schema V2
 * transaction's authorizations (`AuthorizationsNotCanonical` otherwise).
 */
export function canonicalAuthorizers(authorizers: Uint8Array[]): Uint8Array[] {
  const byHex = new Map<string, Uint8Array>();
  for (const [i, key] of authorizers.entries()) {
    byHex.set(toHexStr(assertByteLength(key, 32, `authorizers[${i}]`)), key);
  }
  return [...byHex.keys()].sort().map((hex) => byHex.get(hex) as Uint8Array);
}

/**
 * Encodes an authorizer set for the WASM signing functions (`addTransactionSigner`,
 * `attachTransactionSignature`, `hashUnsignedTransaction`): the 32-byte keys concatenated, in
 * canonical order.
 */
export function encodeAuthorizerSet(authorizers: Uint8Array[]): Uint8Array {
  const keys = canonicalAuthorizers(authorizers);
  const out = new Uint8Array(keys.length * 32);
  keys.forEach((key, i) => out.set(key, i * 32));
  return out;
}

/**
 * The authorizer set of a transaction signed by `signers`: each signer's
 * `getAuthorizerPublicKeys()`, or its `getPublicKey()` when it does not implement that.
 */
export async function collectAuthorizers(signers: Signer[]): Promise<Uint8Array[]> {
  const keys: Uint8Array[] = [];
  for (const signer of signers) {
    if (signer.getAuthorizerPublicKeys !== undefined) {
      keys.push(...(await signer.getAuthorizerPublicKeys()));
    } else {
      keys.push(await signer.getPublicKey());
    }
  }
  return canonicalAuthorizers(keys);
}

/**
 * Settles the transaction's main signer before anything signs it.
 *
 * A transaction that declares none (`main_signer: "None"`, the `TransactionBuilder`
 * default) gets the first signer's key, `{ Authorizer: <public key hex> }` — the key the engine
 * used to act as before transactions declared it. Any other value is kept. Every signature
 * covers the main signer, so a signature made over the transaction before this ran does not
 * verify against the result: set it with `TransactionBuilder.withMainSigner` before handing the
 * transaction to a co-signer.
 */
export async function resolveMainSigner(
  signers: Signer[],
  unsignedTx: UnsignedTransactionV1,
): Promise<UnsignedTransactionV1> {
  if (unsignedTx.main_signer !== "None" || signers.length === 0) {
    return unsignedTx;
  }
  const publicKey = assertByteLength(await signers[0].getPublicKey(), 32, "main signer public key");
  return { ...unsignedTx, main_signer: { Authorizer: toHexStr(publicKey) } };
}

/**
 * A signed transaction produced by {@link signTransaction}, ready to be sealed.
 *
 * Carries the byte-exact `sealedJson` string emitted by WASM **alongside** a parsed
 * {@link Transaction} view. The two are intentionally separate:
 *
 * - `sealedJson` is the **canonical artifact**. It preserves u64 amounts that exceed
 *   `Number.MAX_SAFE_INTEGER` (e.g. a confidential output's `minimum_value_promise`),
 *   which the engine emits as bare JSON numbers. {@link sealTransaction} BOR-encodes
 *   this string directly — it never re-stringifies the parsed object.
 * - `transaction` is a **convenience view for inspection only**. It is the result of
 *   `JSON.parse(sealedJson)`, so any bare integer above 2^53 has already been rounded.
 *   Re-serialising it (`JSON.stringify`) and submitting that is lossy — always seal via
 *   `sealedJson`.
 */
export interface SignedTransaction {
  /** The byte-exact sealed-transaction JSON from WASM — the canonical bytes to BOR-encode. */
  readonly sealedJson: string;
  /**
   * Parsed view of {@link sealedJson} for inspection. Lossy for u64 amounts > 2^53 — do
   * NOT re-serialise this for submission; seal via {@link sealedJson} instead.
   */
  readonly transaction: Transaction;
}

/**
 * Collects signatures from all provided signers and assembles a signed transaction.
 *
 * Returns a {@link SignedTransaction} carrying the byte-exact `sealedJson` (the canonical
 * bytes {@link sealTransaction} BOR-encodes) plus a parsed `transaction` view for
 * inspection. The sealed JSON is **not** round-tripped through `JSON.parse`/`JSON.stringify`
 * on its way to the envelope, so u64 amounts above 2^53 (e.g. a confidential output's
 * `minimum_value_promise`) survive byte-exact.
 *
 * @param sealKeypair - Optional pre-generated seal keypair. When omitted, a fresh one is
 *   generated internally (the default for the plain transaction flow). The stealth spend
 *   authorizer passes one so the **same** seal public key flows into its one-time
 *   spend-key authorizations (which hash the tx with the seal public key) and into this
 *   final seal — otherwise those signatures would be over a different hash and fail to
 *   verify.
 *
 * The main signer is settled first with {@link resolveMainSigner}: a transaction that declares
 * none acts as the first signer.
 *
 * The authorizer set is collected from every signer ({@link collectAuthorizers}) before any of
 * them signs, since each signature commits to the whole set. The signatures are sealed in
 * ascending public-key order, as schema V2 requires.
 *
 * @throws {SignerError} when the signers' signatures are not exactly one per authorizer key.
 */
export async function signTransaction(
  signers: Signer[],
  unsignedTx: UnsignedTransactionV1,
  sealKeypair?: SealKeypair,
): Promise<SignedTransaction> {
  return signResolvedTransaction(signers, await resolveMainSigner(signers, unsignedTx), sealKeypair);
}

/**
 * {@link signTransaction} without settling the main signer, for a caller that has already
 * fixed it and signed over it (the stealth authorizer's one-time authorizations).
 *
 * @internal
 */
export async function signResolvedTransaction(
  signers: Signer[],
  unsignedTx: UnsignedTransactionV1,
  sealKeypair?: SealKeypair,
  authorizers?: Uint8Array[],
): Promise<SignedTransaction> {
  const kp = sealKeypair ?? generateKeypair();
  const secret_key = assertByteLength(kp.secret_key, 32, "sealKeypair.secret_key");
  const seal_signer_public_key = assertByteLength(kp.public_key, 32, "sealKeypair.public_key");
  const authorizerSet =
    authorizers === undefined ? await collectAuthorizers(signers) : canonicalAuthorizers(authorizers);
  const allSignatures: TransactionSignature[] = [];
  for (const signer of signers) {
    const sigs = await signer.signTransaction(unsignedTx, seal_signer_public_key, authorizerSet);
    allSignatures.push(...sigs);
  }

  const signatures = canonicalSignatures(allSignatures, authorizerSet);
  const bodyJson = `{"transaction":${serializeUnsignedTx(unsignedTx)},"signatures":${JSON.stringify(signatures)}}`;
  const sealedJson = wasmSealTransaction(bodyJson, secret_key);
  return { sealedJson, transaction: JSON.parse(sealedJson) as Transaction };
}

/**
 * Orders `signatures` ascending by public key, as schema V2 requires, after checking they hold
 * exactly one authorization per key of `authorizers`.
 *
 * @throws {SignerError} when a key is missing, repeated, or outside the authorizer set.
 */
function canonicalSignatures(signatures: TransactionSignature[], authorizers: Uint8Array[]): TransactionSignature[] {
  const expected = authorizers.map(toHexStr);
  const normalized = signatures.map((s, i): TransactionSignature => {
    try {
      const pubBytes = assertByteLength(fromHexStr(s.public_key), 32, `signatures[${i}].public_key`);
      const sigBytes = assertByteLength(fromHexStr(s.signature), 64, `signatures[${i}].signature`);
      return { public_key: toHexStr(pubBytes), signature: toHexStr(sigBytes) };
    } catch (cause) {
      throw new SignerError(
        `signTransaction: malformed signature at index ${i}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
  });
  const sorted = normalized.sort((a, b) => (a.public_key < b.public_key ? -1 : a.public_key > b.public_key ? 1 : 0));
  const actual = sorted.map((s) => s.public_key);
  if (actual.length !== expected.length || actual.some((key, i) => key !== expected[i])) {
    throw new SignerError(
      `signTransaction: the signatures (${actual.join(", ") || "none"}) do not match the authorizer set ` +
        `(${expected.join(", ") || "none"}). Every authorizer must sign exactly once over the full set.`,
    );
  }
  return sorted;
}

/**
 * BOR-encodes a {@link SignedTransaction} into a TransactionEnvelope.
 *
 * Encodes the byte-exact `sealedJson` directly (never the parsed `transaction` view), so
 * u64 amounts above 2^53 are not corrupted by a `JSON.parse` → `JSON.stringify` round-trip.
 */
export function sealTransaction(signed: SignedTransaction): TransactionEnvelope {
  return borEncodeTransaction(signed.sealedJson);
}

/**
 * Submits an encoded transaction envelope and returns the transaction ID.
 */
export async function submitTransaction(provider: Provider, envelope: TransactionEnvelope): Promise<string> {
  const response = await provider.submitTransaction(envelope);
  return response.transaction_id;
}

function decodeFeeOnlyRejectReason(executionResult: string | null): { reason: string | undefined } | null {
  if (executionResult === null) return null;
  const execResult = decodeExecuteResult(executionResult).finalize?.result;
  // `typeof null === "object"`, so guard against null before `in` (which throws on null).
  if (execResult !== null && typeof execResult === "object" && "AcceptFeeRejectRest" in execResult) {
    const payload = (execResult as { AcceptFeeRejectRest: unknown }).AcceptFeeRejectRest;
    const rejectReason = Array.isArray(payload) && payload.length > 1 ? payload[1] : undefined;
    const reason =
      rejectReason === undefined
        ? undefined
        : JSON.stringify(rejectReason, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v));
    return { reason };
  }
  return null;
}

/**
 * @throws {InvalidArgumentError} if `result` carries an unrecognised `final_decision`
 *   variant (an indexer protocol mismatch — defence-in-depth).
 * @throws {CryptoBridgeError} if a finalized result carries an `execution_result` that does not
 *   decode.
 */
export function classifyOutcome(
  result: IndexerTransactionFinalizedResult,
): { outcome: FinalizeOutcome | "Reject"; reason?: string } | null {
  if (result === "Pending") return null;
  if ("Rejected" in result) {
    return { outcome: "Reject", reason: result.Rejected.details };
  }
  if (!("Finalized" in result)) return null;

  const finalized = result.Finalized;
  const decision = finalized.final_decision;

  // An explicit `null` final_decision is an off-spec REST quirk the running indexer
  // can emit (mirroring the SSE `Indeterminate` case): treat it as not-yet-final so
  // callers keep polling rather than throwing a raw TypeError on `"Abort" in null`.
  if (decision === null) return null;

  if (decision === "Commit") {
    // Consensus maps AcceptFeeRejectRest to Commit, so a Commit whose execution result is
    // AcceptFeeRejectRest committed only the fee intent.
    const feeOnly = decodeFeeOnlyRejectReason(finalized.execution_result);
    if (feeOnly !== null) {
      const reason = finalized.abort_details ?? feeOnly.reason ?? "Only fee intent committed";
      return { outcome: "FeeIntentCommit", reason };
    }
    return { outcome: decision };
  }

  if (typeof decision === "object" && decision !== null && "Abort" in decision) {
    const feeOnly = decodeFeeOnlyRejectReason(finalized.execution_result);
    if (feeOnly !== null) {
      const reason = finalized.abort_details ?? feeOnly.reason ?? JSON.stringify(decision.Abort);
      return { outcome: "FeeIntentCommit", reason };
    }
    const reason = finalized.abort_details ?? JSON.stringify(decision.Abort);
    return { outcome: "Reject", reason };
  }

  throw new InvalidArgumentError(`Unexpected final_decision variant: ${JSON.stringify(decision)}`);
}

/**
 * Polls the provider until a transaction reaches a finalized state, then returns the result.
 *
 * Throws for `Reject` outcomes. `FeeIntentCommit` (fees paid, execution aborted) also
 * throws with a distinct message so callers can distinguish it from a full rejection.
 * Use `classifyOutcome` on the raw result for non-throwing outcome inspection.
 *
 * @throws {TransactionRejectedError} when consensus rejects the transaction, commits
 *   only the fee intent (execution aborted), or the indexer rejected the transaction at
 *   submission before consensus saw it (`Rejected`). The error's `.txId` and `.reason`
 *   carry the structured fields; the message remains the human-readable summary.
 * @throws {TransactionTimeoutError} when the transaction did not finalize within
 *   `timeoutMs`. The error's `.txId` identifies the polled transaction.
 */
const MAX_TIMER_DELAY_MS = 0x7fffffff;

function throwIfAborted(signal: AbortSignal | undefined, txId: string): void {
  if (signal?.aborted) {
    throw new OperationCancelledError(`Watch for transaction ${txId} was cancelled`, {
      cause: signal.reason,
    });
  }
}

function sleepAbortable(delayMs: number, signal: AbortSignal | undefined, txId: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new OperationCancelledError(`Watch for transaction ${txId} was cancelled`, { cause: signal.reason }));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new OperationCancelledError(`Watch for transaction ${txId} was cancelled`, { cause: signal?.reason }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function watchTransaction(
  provider: Provider,
  txId: string,
  opts?: WatchOptions,
): Promise<IndexerGetTransactionResultResponse> {
  const pollIntervalMs = opts?.pollIntervalMs ?? 500;
  const timeoutMs = opts?.timeoutMs ?? 60_000;
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new InvalidArgumentError(
      `watchTransaction: pollIntervalMs must be a finite positive number, got ${pollIntervalMs}`,
    );
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new InvalidArgumentError(
      `watchTransaction: timeoutMs must be a finite non-negative number, got ${timeoutMs}`,
    );
  }
  const signal = opts?.signal;
  const deadline = Date.now() + timeoutMs;

  while (true) {
    throwIfAborted(signal, txId);
    const response = await provider.getTransactionResult(txId);
    const result: IndexerTransactionFinalizedResult = response.result;

    const classifiedOutcome = classifyOutcome(result);
    if (classifiedOutcome !== null) {
      const { outcome, reason } = classifiedOutcome;
      if (outcome === "Reject") {
        throw new TransactionRejectedError(`Transaction ${txId} was rejected: ${reason}`, {
          txId,
          reason: reason ?? "",
        });
      }
      if (outcome === "FeeIntentCommit") {
        throw new TransactionRejectedError(`Transaction ${txId} only committed fees (execution aborted): ${reason}`, {
          txId,
          reason: `FeeIntentCommit: ${reason ?? ""}`,
        });
      }
      return response;
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new TransactionTimeoutError(`Transaction ${txId} did not finalize within ${timeoutMs}ms`, { txId });
    }

    await sleepAbortable(Math.min(pollIntervalMs, remainingMs, MAX_TIMER_DELAY_MS), signal, txId);
  }
}

/**
 * All-in-one convenience function: resolve → sign → encode → submit → watch.
 */
export async function sendTransaction(
  provider: Provider,
  signers: Signer | Signer[],
  unsignedTx: UnsignedTransactionV1,
  watchOpts?: WatchOptions,
): Promise<IndexerGetTransactionResultResponse> {
  const resolved = await resolveTransaction(provider, unsignedTx);
  const signedTransaction = await signTransaction(Array.isArray(signers) ? signers : [signers], resolved);
  const envelope = sealTransaction(signedTransaction);
  const txId = await submitTransaction(provider, envelope);
  return watchTransaction(provider, txId, watchOpts);
}

/**
 * Like `sendTransaction` but sets `dry_run = true` on the transaction before
 * submitting, so the network simulates execution without committing state.
 */
export async function sendDryRun(
  provider: Provider,
  signers: Signer | Signer[],
  unsignedTx: UnsignedTransactionV1,
  watchOpts?: WatchOptions,
): Promise<IndexerGetTransactionResultResponse> {
  return sendTransaction(provider, signers, { ...unsignedTx, dry_run: true }, watchOpts);
}
