//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import type { TransactionSignature, UnsignedTransactionV1 } from "@tari-project/ootle-ts-bindings";
import { addTransactionSigner, generateKeypair, generateOotleAddress } from "@tari-project/ootle-wasm";
import {
  InvalidArgumentError,
  Network,
  OotleError,
  Signer,
  SignerError,
  assertByteLength,
  encodeAuthorizerSet,
  serializeUnsignedTx,
} from "@tari-project/ootle";

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * A one-shot signer that generates a fresh throwaway keypair, signs once,
 * and exposes no way to reuse the key. Used for privacy-preserving transactions
 * where the sender wants no link between the transaction and their identity.
 *
 * **No stealth spending support by design.** This signer holds no view key, so it
 * deliberately does **not** implement the optional `Signer.getViewSecret`/
 * `Signer.addStealthSignature` members. Stealth scanning and one-time spend-key signing
 * require a view secret + owner secret pair — use {@link SecretKeyWallet} for that.
 *
 * @example
 * ```ts
 * const signer = EphemeralKeySigner.generate();
 * const signed = await signTransaction([signer], unsignedTx);
 * ```
 */
export class EphemeralKeySigner implements Signer {
  private readonly secretKey: Uint8Array;
  private readonly publicKey: Uint8Array;
  public readonly address: string;

  private constructor(secretKey: Uint8Array, publicKey: Uint8Array, network: Network) {
    this.secretKey = new Uint8Array(secretKey);
    this.publicKey = new Uint8Array(publicKey);
    const randomKeypair = generateKeypair();
    try {
      const viewPublicKey = randomKeypair.public_key;
      this.address = generateOotleAddress(this.publicKey, viewPublicKey, network);
    } catch (cause) {
      throw new InvalidArgumentError(`EphemeralKeySigner.generate failed: ${errorMessage(cause)}`, { cause });
    } finally {
      randomKeypair.free();
    }
  }

  /**
   * Generates a fresh ephemeral keypair. The secret key exists only for the
   * lifetime of this object and is never persisted.
   *
   * The WASM `generateKeypair` already returns 32-byte halves; the explicit
   * assertion is defence-in-depth so an upstream WASM regression surfaces here
   * rather than silently mis-signing further down the line.
   */
  public static generate(network = Network.Esmeralda): EphemeralKeySigner {
    const keypair = generateKeypair();
    let secretKey: Uint8Array | undefined;
    try {
      secretKey = assertByteLength(keypair.secret_key, 32, "EphemeralKeySigner secret_key");
      const publicKey = assertByteLength(keypair.public_key, 32, "EphemeralKeySigner public_key");
      return new EphemeralKeySigner(secretKey, publicKey, network);
    } finally {
      keypair.free();
      secretKey?.fill(0);
    }
  }

  public async getAddress(): Promise<string> {
    return Promise.resolve(this.address);
  }

  public async getPublicKey(): Promise<Uint8Array> {
    return Promise.resolve(new Uint8Array(this.publicKey));
  }

  public async signTransaction(
    unsignedTx: UnsignedTransactionV1,
    sealPublicKey: Uint8Array,
    authorizers: Uint8Array[],
  ): Promise<TransactionSignature[]> {
    assertByteLength(sealPublicKey, 32, "EphemeralKeySigner.signTransaction sealPublicKey");
    const authorizerBytes = encodeAuthorizerSet(authorizers);
    const unsignedJson = serializeUnsignedTx(unsignedTx);
    let signedJson: string;
    try {
      signedJson = addTransactionSigner(unsignedJson, this.secretKey, sealPublicKey, authorizerBytes);
    } catch (cause) {
      if (cause instanceof OotleError) {
        throw cause;
      }
      throw new SignerError(`EphemeralKeySigner.signTransaction failed: ${errorMessage(cause)}`, { cause });
    }
    const parsed = JSON.parse(signedJson) as { signatures: TransactionSignature[] };
    return Promise.resolve(parsed.signatures);
  }
}
