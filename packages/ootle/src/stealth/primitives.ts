//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import type { ResourceAddress } from "@tari-project/ootle-ts-bindings";
import { assertByteLength } from "../helpers/bytes";
import { fromHexStr, toHexStr } from "../helpers/hex";
import { InvalidArgumentError } from "../errors";

/** Length, in bytes, of a raw scalar / commitment / nonce on the Ootle curve. */
export const SCALAR_LENGTH = 32;

/**
 * Internal base for 32-byte stealth-domain carriers (`Mask`, `StealthInput`).
 * Asserts the 32-byte length at construction and defensively copies on the way
 * in; subclasses inherit `toBytes()` / `toHex()` which return fresh copies.
 *
 * Exported for cross-file extension by `StealthInput` in `./statements`; not
 * part of the public package surface (not re-exported from `./types`).
 */
export abstract class Bytes32 {
  private readonly bytes: Uint8Array;

  protected constructor(bytes: Uint8Array, fieldName: string) {
    this.bytes = new Uint8Array(assertByteLength(bytes, SCALAR_LENGTH, fieldName));
  }

  public toBytes(): Uint8Array {
    return new Uint8Array(this.bytes);
  }

  public toHex(): string {
    return toHexStr(this.bytes);
  }
}

/**
 * A 32-byte blinding factor (Pedersen-commitment mask).
 *
 * Use {@link Mask.zero} for the faucet / revealed-only path (an all-zero scalar).
 */
export class Mask extends Bytes32 {
  public constructor(bytes: Uint8Array) {
    super(bytes, "Mask");
  }

  /** All-zero 32-byte mask, for the faucet / revealed-only path. */
  public static zero(): Mask {
    return new Mask(new Uint8Array(SCALAR_LENGTH));
  }

  /** Wrap raw 32 bytes into a `Mask` (validates length, defensive copy in the ctor). */
  public static fromBytes(bytes: Uint8Array): Mask {
    return new Mask(bytes);
  }

  /** Parse a 64-char hex string into a `Mask` (validates length). */
  public static fromHex(hex: string): Mask {
    return new Mask(fromHexStr(hex));
  }
}

/**
 * Opaque carrier for an output's ciphertext bytes (the AEAD-encrypted value/mask/memo
 * payload). Treated as opaque here: the stealth module never inspects the plaintext
 * structure, only carries the bytes across the JSON boundary.
 */
export class EncryptedData {
  private readonly bytes: Uint8Array;

  public constructor(bytes: Uint8Array) {
    this.bytes = new Uint8Array(bytes);
  }

  /** Parse a hex string into `EncryptedData` (variable length). */
  public static fromHex(hex: string): EncryptedData {
    return new EncryptedData(fromHexStr(hex));
  }

  /** Raw ciphertext bytes (defensive copy). */
  public toBytes(): Uint8Array {
    return new Uint8Array(this.bytes);
  }

  /** Hex encoding. */
  public toHex(): string {
    return toHexStr(this.bytes);
  }
}

/**
 * The result of decrypting an owned output via the AEAD path (`unblindOutput`).
 *
 * Maps from the WASM `DecryptedOutputResult { mask: Uint8Array, value: bigint,
 * memo_json: string | undefined }`. Per the verified 0.38 ABI, `memo` is the
 * **JSON-encoded `Memo` string** (`U256` / `Message` / `Bytes` / `PayRefAndBytes`),
 * not raw bytes — callers parse it if needed.
 */
export interface DecryptedData {
  /** Recovered output blinding factor. */
  mask: Mask;
  /** Recovered µTari amount. */
  value: bigint;
  /** The JSON-encoded `Memo` string, if present. */
  memo?: string;
}

/**
 * Default `payTo` for a stealth output: a one-time stealth spend public key.
 *
 * Frozen at runtime (and its nested object): every default output shares this single
 * reference, so `Readonly<>` — a compile-time-only annotation — is not enough. The freeze
 * makes an accidental mutation throw (strict mode) instead of silently corrupting the spend
 * condition of every other default output in the process.
 */
export const DEFAULT_PAY_TO: Readonly<Record<string, unknown>> = Object.freeze({
  StealthPublicKey: Object.freeze({}),
});

/**
 * A stealth output to create.
 *
 * Use {@link createOutput} to construct one with the conventional defaults
 * (`payTo = { StealthPublicKey: {} }`, `minimumValuePromise = 0n`) and
 * validation (see {@link assertValidOutput}: rejects `amount <= 0n`, a
 * `minimumValuePromise` outside `[0n, amount]`, and a `resourceViewKey` that is
 * not 32 bytes).
 */
export interface Output {
  /** Destination account address (a string component/account address). */
  destination: string;
  /** µTari amount to send (must be `> 0n`). */
  amount: bigint;
  /** Resource being transferred. */
  resourceAddress: ResourceAddress;
  /** Resource view key (32 bytes) — set only for resources with a viewable balance. */
  resourceViewKey?: Uint8Array;
  /** Optional structured memo attached to the output. */
  memo?: object;
  /** Spend condition for the output; defaults to `{ StealthPublicKey: {} }`. */
  payTo: object;
  /** Minimum value promise (range-proof lower bound, in `[0n, amount]`); defaults to `0n`. */
  minimumValuePromise: bigint;
}

/**
 * Revealed (un-confidential) funds a stealth transfer outputs as a bucket, and the key
 * authorised to take them.
 *
 * The engine requires `receiver`'s badge in the transaction's auth scope before it creates
 * the bucket, so a statement lifted into another transaction yields its revealed funds to
 * nobody. `null` (not a zero amount) is the only encoding of "no revealed output".
 */
export interface RevealedOutput {
  /** µTari amount to reveal (must be `> 0n`). */
  amount: bigint;
  /** 32-byte public key whose badge must be in the transaction's auth scope. */
  receiver: Uint8Array;
}

/** Fields callers supply to {@link createOutput}; `payTo` and `minimumValuePromise` are defaulted. */
export interface OutputInit {
  destination: string;
  amount: bigint;
  resourceAddress: ResourceAddress;
  resourceViewKey?: Uint8Array;
  memo?: object;
  payTo?: object;
  minimumValuePromise?: bigint;
}

const U64_MAX = (1n << 64n) - 1n;

/**
 * Assert the invariants every {@link Output} must hold before it reaches the crypto seam.
 *
 * Shared by {@link createOutput} and by the entry points that accept a caller-built
 * `Output` directly (`StealthTransfer.toStealthOutput`, `generateOutputsStatement`).
 *
 * @param output - The output fields to check.
 * @param context - Prefix for error messages (e.g. `"Output"`).
 * @throws {InvalidArgumentError} if `amount <= 0n`, `amount > u64::MAX`, `minimumValuePromise`
 *   is outside `[0n, amount]`, or `resourceViewKey` (when present) is not 32 bytes.
 */
export function assertValidOutput(
  output: Pick<Output, "amount" | "minimumValuePromise" | "resourceViewKey">,
  context: string,
): void {
  if (output.amount <= 0n) {
    throw new InvalidArgumentError(`${context} amount must be > 0, got ${output.amount}`);
  }
  if (output.amount > U64_MAX) {
    throw new InvalidArgumentError(`${context} amount overflows u64: ${output.amount}`);
  }
  if (output.minimumValuePromise < 0n || output.minimumValuePromise > output.amount) {
    throw new InvalidArgumentError(
      `${context} minimumValuePromise must be in [0, amount (${output.amount})], got ${output.minimumValuePromise}`,
    );
  }
  if (output.resourceViewKey !== undefined) {
    assertByteLength(output.resourceViewKey, SCALAR_LENGTH, `${context}.resourceViewKey`);
  }
}

/**
 * Construct an {@link Output}, applying the conventional defaults and validating
 * it with {@link assertValidOutput}.
 *
 * @throws {InvalidArgumentError} if `amount <= 0n`, `minimumValuePromise` is outside
 *   `[0n, amount]`, or `resourceViewKey` (when present) is not 32 bytes.
 */
export function createOutput(init: OutputInit): Output {
  const minimumValuePromise = init.minimumValuePromise ?? 0n;
  assertValidOutput({ amount: init.amount, minimumValuePromise, resourceViewKey: init.resourceViewKey }, "Output");
  // Defensively copy the view key (when present) so a caller mutating the source
  // array can't alter the stored output key — matching Mask/EncryptedData/StealthInput.
  const resourceViewKey = init.resourceViewKey !== undefined ? new Uint8Array(init.resourceViewKey) : undefined;
  return {
    destination: init.destination,
    amount: init.amount,
    resourceAddress: init.resourceAddress,
    resourceViewKey,
    memo: init.memo,
    payTo: init.payTo ?? DEFAULT_PAY_TO,
    minimumValuePromise,
  };
}
