//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import type { TransactionSignature, UnsignedTransactionV1 } from "@tari-project/ootle-ts-bindings";
import {
  addTransactionSigner,
  generateOotleAddress,
  generateOotleSecretKey,
  ootlePublicKeyFromSecretKey,
  publicKeyFromSecretKey,
} from "@tari-project/ootle-wasm";
import {
  InvalidArgumentError,
  Network,
  OotleError,
  Signer,
  SignerError,
  WalletError,
  assertByteLength,
  encodeAuthorizerSet,
  serializeUnsignedTx,
} from "@tari-project/ootle";

/**
 * The injected-crypto argument of {@link Signer.addStealthSignature}, derived from the
 * interface so this package never imports the internal `stealth/` module directly.
 */
type AddStealthSignatureCtx = Parameters<NonNullable<Signer["addStealthSignature"]>>[3];

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function deriveOwnerPublicKey(ownerSecretKey: Uint8Array, context: string): Uint8Array {
  try {
    return publicKeyFromSecretKey(ownerSecretKey);
  } catch (cause) {
    throw new InvalidArgumentError(`${context}: ${errorMessage(cause)}`, { cause });
  }
}

function deriveViewPublicKey(ownerSecretKey: Uint8Array, viewOnlySecret: Uint8Array, context: string): Uint8Array {
  let pubKeys;
  try {
    pubKeys = ootlePublicKeyFromSecretKey(ownerSecretKey, viewOnlySecret);
  } catch (cause) {
    throw new InvalidArgumentError(`${context}: ${errorMessage(cause)}`, { cause });
  }
  try {
    return pubKeys.view_key;
  } finally {
    pubKeys.free();
  }
}

/**
 * A local signer that holds a secret key (and optional view-only key) in memory,
 * using the WASM module for transaction hashing and sr25519 signing.
 *
 * For production use, prefer `WalletDaemonSigner` so the secret key never lives
 * in JavaScript memory.
 *
 * Prefer {@link SecretKeyWallet.getViewSecret} for view-secret access;
 * {@link SecretKeyWallet.getViewOnlySecret} is retained for back-compat.
 */
export class SecretKeyWallet implements Signer {
  private readonly ownerSecretKey: Uint8Array;
  private readonly ownerPublicKey: Uint8Array;
  private readonly viewOnlySecret: Uint8Array | null;
  private readonly viewOnlyPublicKey: Uint8Array | null;
  public readonly network: Network;

  private constructor(
    ownerSecretKey: Uint8Array,
    ownerPublicKey: Uint8Array,
    network: Network,
    viewOnlySecret?: Uint8Array | null,
    viewOnlyPublicKey?: Uint8Array | null,
  ) {
    this.ownerSecretKey = new Uint8Array(ownerSecretKey);
    this.ownerPublicKey = new Uint8Array(ownerPublicKey);
    this.viewOnlySecret = viewOnlySecret ? new Uint8Array(viewOnlySecret) : null;
    this.viewOnlyPublicKey = viewOnlyPublicKey ? new Uint8Array(viewOnlyPublicKey) : null;
    this.network = network;
  }

  /**
   * Generates a fresh random account keypair and a separate random view-only key.
   * The view-only key is used for stealth/confidential output scanning.
   * Mirrors `OotleSecretKey { account_secret, view_only_secret }` from ootle-rs.
   */
  public static randomWithViewKey(network: Network): SecretKeyWallet {
    const secretKeys = generateOotleSecretKey();
    let ownerSecret: Uint8Array | undefined;
    let viewSecret: Uint8Array | undefined;
    try {
      ownerSecret = secretKeys.owner_key;
      viewSecret = secretKeys.view_key;
      const pubKeys = ootlePublicKeyFromSecretKey(ownerSecret, viewSecret);
      try {
        return new SecretKeyWallet(ownerSecret, pubKeys.owner_key, network, viewSecret, pubKeys.view_key);
      } finally {
        pubKeys.free();
      }
    } finally {
      secretKeys.free();
      ownerSecret?.fill(0);
      viewSecret?.fill(0);
    }
  }

  /**
   * Creates a wallet from an existing 32-byte account secret key.
   * The public key is derived via `publicKeyFromSecretKey`.
   *
   * @throws {InvalidArgumentError} if `ownerSecretKey` (or `viewOnlySecret`, when
   *   supplied) is not a canonical 32-byte Ristretto scalar.
   */
  public static fromSecretKey(
    ownerSecretKey: Uint8Array,
    network: Network,
    viewOnlySecret?: Uint8Array,
  ): SecretKeyWallet {
    assertByteLength(ownerSecretKey, 32, "SecretKeyWallet.fromSecretKey ownerSecretKey");
    if (viewOnlySecret !== undefined) {
      assertByteLength(viewOnlySecret, 32, "SecretKeyWallet.fromSecretKey viewOnlySecret");
    }
    const ownerPublicKey = deriveOwnerPublicKey(ownerSecretKey, "SecretKeyWallet.fromSecretKey ownerSecretKey");
    const viewOnlyPublicKey =
      viewOnlySecret !== undefined
        ? deriveViewPublicKey(ownerSecretKey, viewOnlySecret, "SecretKeyWallet.fromSecretKey viewOnlySecret")
        : null;
    return new SecretKeyWallet(ownerSecretKey, ownerPublicKey, network, viewOnlySecret ?? null, viewOnlyPublicKey);
  }

  /**
   * Creates a wallet directly from a secret key and its corresponding public key.
   * Use this overload if you already have both keys (e.g. from key storage).
   *
   * @throws {InvalidArgumentError} if `ownerSecretKey`, `ownerPublicKey`, or
   *   `viewOnlySecret` (when supplied) is not 32 bytes, or if deriving the view
   *   public key rejects a non-canonical scalar.
   */
  public static fromKeypair(
    ownerSecretKey: Uint8Array,
    ownerPublicKey: Uint8Array,
    network: Network,
    viewOnlySecret?: Uint8Array,
  ): SecretKeyWallet {
    assertByteLength(ownerSecretKey, 32, "SecretKeyWallet.fromKeypair ownerSecretKey");
    assertByteLength(ownerPublicKey, 32, "SecretKeyWallet.fromKeypair ownerPublicKey");
    if (viewOnlySecret !== undefined) {
      assertByteLength(viewOnlySecret, 32, "SecretKeyWallet.fromKeypair viewOnlySecret");
    }
    const viewOnlyPublicKey =
      viewOnlySecret !== undefined
        ? deriveViewPublicKey(ownerSecretKey, viewOnlySecret, "SecretKeyWallet.fromKeypair viewOnlySecret")
        : null;
    return new SecretKeyWallet(ownerSecretKey, ownerPublicKey, network, viewOnlySecret ?? null, viewOnlyPublicKey);
  }

  /**
   * @throws {WalletError} when the view-only key has not been set on this wallet or address encoding fails.
   */
  public async getAddress(): Promise<string> {
    if (!this.viewOnlyPublicKey) {
      throw new WalletError(
        "View-only key not set. Construct the wallet via SecretKeyWallet.randomWithViewKey(), " +
          "or pass a `viewOnlySecret` to SecretKeyWallet.fromKeypair() / SecretKeyWallet.fromSecretKey().",
      );
    }
    try {
      return generateOotleAddress(this.ownerPublicKey, this.viewOnlyPublicKey, this.network);
    } catch (cause) {
      throw new WalletError(`SecretKeyWallet.getAddress failed: ${errorMessage(cause)}`, { cause });
    }
  }

  public async getPublicKey(): Promise<Uint8Array> {
    return Promise.resolve(new Uint8Array(this.ownerPublicKey));
  }

  /**
   * Returns the view-only secret key, if one was set.
   * Used for stealth/confidential output scanning.
   *
   * @deprecated Use {@link getViewSecret} instead. This method signals a missing
   *   view key via a `null` return; `getViewSecret` throws a `WalletError` with
   *   an actionable message.
   */
  public getViewOnlySecret(): Uint8Array | null {
    return this.viewOnlySecret ? new Uint8Array(this.viewOnlySecret) : null;
  }

  /**
   * Returns the view-only secret for stealth scanning/spending ({@link Signer.getViewSecret}).
   *
   * Intentionally duplicates {@link getViewOnlySecret} (the pre-existing synchronous public
   * accessor): this async method conforms to the `Signer` interface, while the original is
   * kept unchanged to avoid a breaking API change.
   *
   * @throws {WalletError} when no view-only secret is set on this wallet (e.g. a wallet
   *   built via {@link fromSecretKey}/{@link fromKeypair} without a view secret).
   */
  public async getViewSecret(): Promise<Uint8Array> {
    const viewSecret = this.getViewOnlySecret();
    if (!viewSecret) {
      throw new WalletError(
        "No view-only secret set on this wallet. Create it via SecretKeyWallet.randomWithViewKey(), " +
          "or pass a view secret to fromSecretKey()/fromKeypair().",
      );
    }
    return viewSecret;
  }

  /**
   * Produces a one-time spend-key signature for a stealth input ({@link Signer.addStealthSignature}).
   *
   * Derives the one-time spend scalar (`c + k`) for the owned stealth UTXO via
   * `stealthDhSecret(network, ownerSecret, ctx.viewSecret, publicNonce)`, then signs via the WASM
   * `addTransactionSigner` (same path as {@link signTransaction}).
   *
   * The returned {@link TransactionSignature} carries the one-time spend public key (not the
   * wallet's owner public key) — it authorizes the specific stealth UTXO being spent.
   */
  public async addStealthSignature(
    unsignedJson: string,
    publicNonce: Uint8Array,
    sealPublicKey: Uint8Array,
    ctx: AddStealthSignatureCtx,
  ): Promise<TransactionSignature> {
    assertByteLength(publicNonce, 32, "SecretKeyWallet.addStealthSignature publicNonce");
    assertByteLength(sealPublicKey, 32, "SecretKeyWallet.addStealthSignature sealPublicKey");
    assertByteLength(ctx.viewSecret, 32, "SecretKeyWallet.addStealthSignature viewSecret");
    const authorizerBytes = encodeAuthorizerSet(ctx.authorizers);
    const oneTimeSpendKey = await ctx.crypto.stealthDhSecret(
      this.network,
      this.ownerSecretKey,
      ctx.viewSecret,
      publicNonce,
    );
    try {
      assertByteLength(oneTimeSpendKey, 32, "SecretKeyWallet.addStealthSignature oneTimeSpendKey");
      let signedJson: string;
      try {
        signedJson = addTransactionSigner(unsignedJson, oneTimeSpendKey, sealPublicKey, authorizerBytes);
      } catch (cause) {
        if (cause instanceof OotleError) {
          throw cause;
        }
        throw new SignerError(`SecretKeyWallet.addStealthSignature failed: ${errorMessage(cause)}`, { cause });
      }
      const parsed = JSON.parse(signedJson) as { signatures: TransactionSignature[] };
      return parsed.signatures[parsed.signatures.length - 1];
    } finally {
      oneTimeSpendKey.fill(0);
    }
  }

  public async signTransaction(
    unsignedTx: UnsignedTransactionV1,
    sealPublicKey: Uint8Array,
    authorizers: Uint8Array[],
  ): Promise<TransactionSignature[]> {
    assertByteLength(sealPublicKey, 32, "SecretKeyWallet.signTransaction sealPublicKey");
    const authorizerBytes = encodeAuthorizerSet(authorizers);
    const unsignedJson = serializeUnsignedTx(unsignedTx);
    let signedJson: string;
    try {
      signedJson = addTransactionSigner(unsignedJson, this.ownerSecretKey, sealPublicKey, authorizerBytes);
    } catch (cause) {
      if (cause instanceof OotleError) {
        throw cause;
      }
      throw new SignerError(`SecretKeyWallet.signTransaction failed: ${errorMessage(cause)}`, { cause });
    }
    const parsed = JSON.parse(signedJson) as { signatures: TransactionSignature[] };
    return parsed.signatures;
  }
}
