//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

// WASM-backed tests for the stealth capability on `SecretKeyWallet`. The vitest
// config inlines `@tari-project/ootle-wasm` so the real 0.38 crypto runs here.
// `addStealthSignature` takes an injected crypto provider; this test wraps the
// WASM `stealthDhSecret` in a minimal stub (the only method it calls).

import { describe, expect, it } from "vitest";
import {
  generateKeypair,
  generateOotleSecretKey,
  ootlePublicKeyFromSecretKey,
  publicKeyFromSecretKey,
  stealthDhSecret as wasmStealthDhSecret,
} from "@tari-project/ootle-wasm";
import { InvalidArgumentError, TransactionBuilder } from "@tari-project/ootle";
import { SecretKeyWallet } from "./secret-key-wallet";
import { TEST_MAX_EPOCH, TEST_NETWORK } from "./test/fixtures";

const HEX_64 = /^[0-9a-f]{64}$/;

/**
 * A fixed, valid 32-byte sender public nonce (a real compressed Ristretto point — a
 * random byte string is rejected by `stealthDhSecret`). Generated once from a throwaway
 * keypair so the DH derivation is reproducible across the cases below.
 */
const PUBLIC_NONCE = generateKeypair().public_key;

/**
 * Minimal `StealthCryptoProvider`-shaped stub: `SecretKeyWallet.addStealthSignature` only
 * uses `stealthDhSecret`, so only that method is implemented (backed by real WASM). The
 * authorizer set is the one-time spend public key alone, derived here from `ownerSecret` the
 * same way the wallet derives it.
 */
function cryptoCtx(
  ownerSecret: Uint8Array,
  viewSecret: Uint8Array,
): Parameters<NonNullable<SecretKeyWallet["addStealthSignature"]>>[3] {
  const oneTimePublicKey = publicKeyFromSecretKey(
    wasmStealthDhSecret(TEST_NETWORK, ownerSecret, viewSecret, PUBLIC_NONCE),
  );
  return {
    crypto: {
      stealthDhSecret: (
        network: number,
        ownerSecretKey: Uint8Array,
        viewSecretKey: Uint8Array,
        publicNonce: Uint8Array,
      ): Promise<Uint8Array> =>
        Promise.resolve(wasmStealthDhSecret(network, ownerSecretKey, viewSecretKey, publicNonce)),
    },
    viewSecret,
    authorizers: [oneTimePublicKey],
  };
}

/** A wallet with a view key, plus its owner secret (needed to derive the expected one-time key). */
function walletWithSecret(): { wallet: SecretKeyWallet; ownerSecret: Uint8Array } {
  const secrets = generateOotleSecretKey();
  const pub = ootlePublicKeyFromSecretKey(secrets.owner_key, secrets.view_key);
  return {
    wallet: SecretKeyWallet.fromKeypair(secrets.owner_key, pub.owner_key, TEST_NETWORK, secrets.view_key),
    ownerSecret: secrets.owner_key,
  };
}

/** A view secret for the tests that do not care which one is used. */
const VIEW_SECRET = generateOotleSecretKey().view_key;

/**
 * A minimal, schema-valid unsigned transaction. Built via `TransactionBuilder` (rather than
 * a hand-written literal) so its JSON carries every field `hashUnsignedTransaction` requires.
 */
function makeUnsignedJson(): string {
  const unsignedTx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
    .dropAllProofsInWorkspace()
    .buildUnsignedTransaction();
  return JSON.stringify(unsignedTx);
}

describe("SecretKeyWallet.getViewSecret", () => {
  it("resolves to the same bytes as getViewOnlySecret() when a view key is set", async () => {
    const wallet = SecretKeyWallet.randomWithViewKey(TEST_NETWORK);
    const fromAccessor = wallet.getViewOnlySecret();
    const fromSigner = await wallet.getViewSecret();

    expect(fromAccessor).not.toBeNull();
    expect(Array.from(fromSigner)).toEqual(Array.from(fromAccessor as Uint8Array));
  });

  it("rejects with a clear error when no view key is set", async () => {
    const { owner_key } = generateOotleSecretKey();
    const wallet = SecretKeyWallet.fromSecretKey(owner_key, TEST_NETWORK);

    expect(wallet.getViewOnlySecret()).toBeNull();
    await expect(wallet.getViewSecret()).rejects.toThrow(/view-only secret/i);
  });
});

describe("SecretKeyWallet.addStealthSignature", () => {
  it("returns a well-formed TransactionSignature with all hex fields populated", async () => {
    const { wallet, ownerSecret } = walletWithSecret();
    const unsignedJson = makeUnsignedJson();
    const sealPublicKey = await wallet.getPublicKey();

    const sig = await wallet.addStealthSignature(
      unsignedJson,
      PUBLIC_NONCE,
      sealPublicKey,
      cryptoCtx(ownerSecret, VIEW_SECRET),
    );

    expect(sig.public_key).toMatch(HEX_64);
    expect(sig.signature).toMatch(/^[0-9a-f]{128}$/);
  });

  it("uses the one-time spend public key, not the wallet's owner public key", async () => {
    const { wallet, ownerSecret } = walletWithSecret();
    const unsignedJson = makeUnsignedJson();
    const ownerPublicKey = await wallet.getPublicKey();

    const sig = await wallet.addStealthSignature(
      unsignedJson,
      PUBLIC_NONCE,
      ownerPublicKey,
      cryptoCtx(ownerSecret, VIEW_SECRET),
    );

    // The one-time spend key is derived from the DH secret, so its public key differs from
    // the wallet's owner public key (it authorizes the specific stealth UTXO).
    expect(sig.public_key).not.toBe(Buffer.from(ownerPublicKey).toString("hex"));
  });

  it("derives a deterministic one-time spend key for fixed inputs", async () => {
    // Fixed owner secret + view secret so the spend-key derivation is reproducible. The
    // one-time spend key (and thus the signature's `public_key`) is a pure function of
    // (network, ownerSecret, viewSecret, publicNonce) via `stealthDhSecret`, so it reproduces exactly.
    const secrets = generateOotleSecretKey();
    const pub = ootlePublicKeyFromSecretKey(secrets.owner_key, secrets.view_key);
    const wallet = SecretKeyWallet.fromKeypair(secrets.owner_key, pub.owner_key, TEST_NETWORK, secrets.view_key);
    const unsignedJson = makeUnsignedJson();
    const sealPublicKey = pub.owner_key;

    const sig1 = await wallet.addStealthSignature(
      unsignedJson,
      PUBLIC_NONCE,
      sealPublicKey,
      cryptoCtx(secrets.owner_key, secrets.view_key),
    );
    const sig2 = await wallet.addStealthSignature(
      unsignedJson,
      PUBLIC_NONCE,
      sealPublicKey,
      cryptoCtx(secrets.owner_key, secrets.view_key),
    );

    expect(sig1.public_key).toBe(sig2.public_key);
    // NOTE: sr25519 signing uses a fresh random nonce per call, so the signatures
    // intentionally differ between runs — both must still validate against the same
    // `public_key`. We assert the deterministic spend-key derivation, not the signature.
    expect(sig1.signature).not.toBe(sig2.signature);
  });

  it("keys the one-time spend key on the view secret", async () => {
    const { wallet, ownerSecret } = walletWithSecret();
    const unsignedJson = makeUnsignedJson();
    const sealPublicKey = await wallet.getPublicKey();

    const a = await wallet.addStealthSignature(
      unsignedJson,
      PUBLIC_NONCE,
      sealPublicKey,
      cryptoCtx(ownerSecret, VIEW_SECRET),
    );
    const b = await wallet.addStealthSignature(
      unsignedJson,
      PUBLIC_NONCE,
      sealPublicKey,
      cryptoCtx(ownerSecret, generateOotleSecretKey().view_key),
    );

    expect(a.public_key).not.toBe(b.public_key);
  });

  it("rejects non-32-byte publicNonce, sealPublicKey, or viewSecret with InvalidArgumentError", async () => {
    const { wallet, ownerSecret } = walletWithSecret();
    const unsignedJson = makeUnsignedJson();
    const sealPublicKey = await wallet.getPublicKey();
    const ctx = cryptoCtx(ownerSecret, VIEW_SECRET);

    await expect(wallet.addStealthSignature(unsignedJson, new Uint8Array(31), sealPublicKey, ctx)).rejects.toThrow(
      InvalidArgumentError,
    );
    await expect(wallet.addStealthSignature(unsignedJson, PUBLIC_NONCE, new Uint8Array(31), ctx)).rejects.toThrow(
      InvalidArgumentError,
    );
    await expect(
      wallet.addStealthSignature(unsignedJson, PUBLIC_NONCE, sealPublicKey, {
        ...ctx,
        viewSecret: new Uint8Array(31),
      }),
    ).rejects.toThrow(InvalidArgumentError);
  });

  it("zeroizes the transient derived oneTimeSpendKey buffer after signing and on signing failure", async () => {
    const { wallet, ownerSecret } = walletWithSecret();
    const unsignedJson = makeUnsignedJson();
    const sealPublicKey = await wallet.getPublicKey();
    const baseCtx = cryptoCtx(ownerSecret, VIEW_SECRET);

    const derivedBuffers: Uint8Array[] = [];
    const trackingCtx = {
      ...baseCtx,
      crypto: {
        stealthDhSecret: async (
          network: number,
          ownerSecretKey: Uint8Array,
          viewSecretKey: Uint8Array,
          publicNonce: Uint8Array,
        ): Promise<Uint8Array> => {
          const derived = await baseCtx.crypto.stealthDhSecret(network, ownerSecretKey, viewSecretKey, publicNonce);
          derivedBuffers.push(derived);
          return derived;
        },
      },
    };

    await wallet.addStealthSignature(unsignedJson, PUBLIC_NONCE, sealPublicKey, trackingCtx);
    await expect(wallet.addStealthSignature("not-json", PUBLIC_NONCE, sealPublicKey, trackingCtx)).rejects.toThrow();

    expect(derivedBuffers).toHaveLength(2);
    expect(derivedBuffers[0].every((b) => b === 0)).toBe(true);
    expect(derivedBuffers[1].every((b) => b === 0)).toBe(true);
  });
});
