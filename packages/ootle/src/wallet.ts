//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import type { TransactionSignature, UnsignedTransactionV1 } from "@tari-project/ootle-ts-bindings";
import type { Signer, SignerStealthCrypto } from "./signer";
import { canonicalAuthorizers, collectAuthorizers } from "./transaction";
import { DefaultSignerNotSetError, InvalidArgumentError, KeyProviderNotFoundError, SignerError } from "./errors";

/**
 * The result of authorizing a transaction: a set of signatures from one signer.
 * Mirrors `TransactionAuthorization` from the Rust ootle-rs crate.
 */
export interface TransactionAuthorization {
  signerAddress: string;
  signatures: TransactionSignature[];
}

/**
 * A wallet that manages multiple key providers (one per component address) and
 * can sign transactions on behalf of any registered signer.
 *
 * Mirrors `OotleWallet` from the Rust ootle-rs crate.
 *
 * @example
 * ```ts
 * const wallet = new OotleWallet();
 * wallet.registerKeyProvider(myAddress, mySecretKeyWallet);
 * wallet.setDefaultSigner(myAddress);
 *
 * const signed = await wallet.authorizeTransaction(unsignedTx);
 * ```
 */
export class OotleWallet implements Signer {
  private keyProviders: Map<string, Signer>;
  private defaultSignerAddress: string | null = null;

  constructor() {
    this.keyProviders = new Map();
  }

  /**
   * Registers a key provider (a `Signer`) for the given component address.
   *
   * Stealth capabilities (`getViewSecret`/`addStealthSignature`) are optional methods on
   * `Signer` (see {@link Signer}); the stealth spend authorizer uses them when present.
   *
   * @throws {InvalidArgumentError} when `address` is empty or whitespace-only.
   */
  public registerKeyProvider(address: string, provider: Signer): this {
    if (address.trim().length === 0) {
      throw new InvalidArgumentError("OotleWallet.registerKeyProvider: address must be a non-empty string");
    }
    this.keyProviders.set(address, provider);
    return this;
  }

  /**
   * Removes a previously registered key provider for `address`.
   * If `address` was the default signer, clears the default signer as well.
   *
   * @returns `true` if a provider was registered for `address`, otherwise `false`.
   */
  public unregisterKeyProvider(address: string): boolean {
    const existed = this.keyProviders.delete(address);
    if (existed && this.defaultSignerAddress === address) {
      this.defaultSignerAddress = null;
    }
    return existed;
  }

  /**
   * Sets the address used when `signTransaction` is called without specifying a signer.
   *
   * @throws {KeyProviderNotFoundError} when no key provider has been registered for
   *   `address`.
   */
  public setDefaultSigner(address: string): this {
    this.requireKeyProvider(address, "explicit");
    this.defaultSignerAddress = address;
    return this;
  }

  /**
   * Returns the default signer address, or throws if none is set.
   *
   * @throws {DefaultSignerNotSetError} when no default signer is configured.
   */
  public async getAddress(): Promise<string> {
    if (this.defaultSignerAddress === null) {
      throw new DefaultSignerNotSetError("No default signer address set. Call setDefaultSigner() first.");
    }
    return Promise.resolve(this.defaultSignerAddress);
  }

  /**
   * @throws {DefaultSignerNotSetError} when no default signer is configured.
   * @throws {KeyProviderNotFoundError} when the default address has no registered provider.
   */
  public async getPublicKey(): Promise<Uint8Array> {
    return this.getSignerOrThrow().getPublicKey();
  }

  /**
   * Signs using the default signer.
   *
   * @throws {DefaultSignerNotSetError} when no default signer is configured.
   * @throws {KeyProviderNotFoundError} when the default address has no registered provider.
   */
  public async signTransaction(
    unsignedTx: UnsignedTransactionV1,
    sealPublicKey: Uint8Array,
    authorizers: Uint8Array[],
  ): Promise<TransactionSignature[]> {
    return this.getSignerOrThrow().signTransaction(unsignedTx, sealPublicKey, canonicalAuthorizers(authorizers));
  }

  /**
   * The default signer's authorizer keys.
   *
   * @throws {DefaultSignerNotSetError} when no default signer is configured.
   * @throws {KeyProviderNotFoundError} when the default address has no registered provider.
   */
  public async getAuthorizerPublicKeys(): Promise<Uint8Array[]> {
    return collectAuthorizers([this.getSignerOrThrow()]);
  }

  /**
   * Returns the default signer's view-only secret for stealth scanning/spending.
   *
   * @throws {DefaultSignerNotSetError} when no default signer is configured.
   * @throws {KeyProviderNotFoundError} when the default address has no registered provider.
   * @throws {SignerError} when the default signer does not implement `getViewSecret`.
   */
  public async getViewSecret(): Promise<Uint8Array> {
    const signer = this.getSignerOrThrow();
    if (signer.getViewSecret === undefined) {
      throw new SignerError(`Default signer (${this.defaultSignerAddress}) does not expose a view secret.`);
    }
    return signer.getViewSecret();
  }

  /**
   * Produces a one-time spend-key signature for a stealth input using the default signer.
   *
   * @throws {DefaultSignerNotSetError} when no default signer is configured.
   * @throws {KeyProviderNotFoundError} when the default address has no registered provider.
   * @throws {SignerError} when the default signer does not implement `addStealthSignature`.
   */
  public async addStealthSignature(
    unsignedJson: string,
    publicNonce: Uint8Array,
    sealPublicKey: Uint8Array,
    ctx: { crypto: SignerStealthCrypto; viewSecret: Uint8Array; authorizers: Uint8Array[] },
  ): Promise<TransactionSignature> {
    const signer = this.getSignerOrThrow();
    if (signer.addStealthSignature === undefined) {
      throw new SignerError(
        `Default signer (${this.defaultSignerAddress}) cannot produce one-time stealth signatures.`,
      );
    }
    return signer.addStealthSignature(unsignedJson, publicNonce, sealPublicKey, ctx);
  }

  /**
   * Generates `TransactionAuthorization` (signatures) for a specific registered signer.
   * Mirrors `OotleWallet::authorize_transaction` from ootle-rs.
   *
   * `authorizers` is the transaction's full authorizer set, this signer's keys among them.
   *
   * @throws {KeyProviderNotFoundError} when no provider is registered for `signerAddress`.
   */
  public async authorizeTransaction(
    signerAddress: string,
    unsignedTx: UnsignedTransactionV1,
    sealPublicKey: Uint8Array,
    authorizers: Uint8Array[],
  ): Promise<TransactionAuthorization> {
    const provider = this.requireKeyProvider(signerAddress, "explicit");
    const signatures = await provider.signTransaction(unsignedTx, sealPublicKey, canonicalAuthorizers(authorizers));
    return { signerAddress, signatures };
  }

  /**
   * Collects authorizations from all registered key providers.
   * Useful when a transaction requires multiple signers.
   *
   * `authorizers` defaults to the keys of every registered provider; pass the full set when the
   * transaction has authorizers outside this wallet.
   */
  public async authorizeTransactionAll(
    unsignedTx: UnsignedTransactionV1,
    sealPublicKey: Uint8Array,
    authorizers?: Uint8Array[],
  ): Promise<TransactionAuthorization[]> {
    const set =
      authorizers !== undefined
        ? canonicalAuthorizers(authorizers)
        : await collectAuthorizers([...this.keyProviders.values()]);
    return Promise.all(
      [...this.keyProviders.keys()].map((addr) => this.authorizeTransaction(addr, unsignedTx, sealPublicKey, set)),
    );
  }

  /**
   * Returns the key provider for a specific address, if registered.
   */
  public getKeyProvider(address: string): Signer | undefined {
    return this.keyProviders.get(address);
  }

  /**
   * Returns all registered signer addresses.
   */
  public getSignerAddresses(): string[] {
    return [...this.keyProviders.keys()];
  }

  private getSignerOrThrow(): Signer {
    if (this.defaultSignerAddress === null) {
      throw new DefaultSignerNotSetError("No default signer address set. Call setDefaultSigner() first.");
    }
    return this.requireKeyProvider(this.defaultSignerAddress, "default");
  }

  private requireKeyProvider(address: string, hint: "default" | "explicit"): Signer {
    const provider = this.keyProviders.get(address);
    if (provider === undefined) {
      throw new KeyProviderNotFoundError(
        hint === "default"
          ? `No key provider registered for default address: ${address}. ` +
              `Call wallet.registerKeyProvider(address, signer) for that address, ` +
              `or pick a different default with setDefaultSigner(otherAddress).`
          : `No key provider registered for address: ${address}. ` +
              `Call wallet.registerKeyProvider(${JSON.stringify(address)}, signer) before signing.`,
        { address },
      );
    }
    return provider;
  }
}
