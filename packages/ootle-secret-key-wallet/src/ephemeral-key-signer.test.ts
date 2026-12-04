//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

// Unit tests for the `EphemeralKeySigner`. The production class generates a
// fresh keypair on each `.generate()` and signs once via the same WASM path as
// `SecretKeyWallet.signTransaction` — these tests assert that contract end-to-
// end with real WASM in the loop.

import { describe, expect, it, vi } from "vitest";
import { InvalidArgumentError, TransactionBuilder, fromHexStr, toHexStr } from "@tari-project/ootle";
import { KeypairResult, generateKeypair } from "@tari-project/ootle-wasm";
import { EphemeralKeySigner } from "./ephemeral-key-signer";
import { TEST_MAX_EPOCH, TEST_NETWORK } from "./test/fixtures";

const HEX_64 = /^[0-9a-f]{64}$/;

function trivialUnsignedTx() {
  return TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).dropAllProofsInWorkspace().buildUnsignedTransaction();
}

describe("EphemeralKeySigner.generate", () => {
  it("returns a usable signer with a 32-byte public key and a non-empty address", async () => {
    const signer = EphemeralKeySigner.generate(TEST_NETWORK);
    const pub = await signer.getPublicKey();
    const address = await signer.getAddress();

    expect(pub).toBeInstanceOf(Uint8Array);
    expect(pub.length).toBe(32);
    expect(typeof address).toBe("string");
    expect(address.length).toBeGreaterThan(0);
  });

  it("produces distinct keypairs across calls", async () => {
    const a = EphemeralKeySigner.generate(TEST_NETWORK);
    const b = EphemeralKeySigner.generate(TEST_NETWORK);
    expect(toHexStr(await a.getPublicKey())).not.toBe(toHexStr(await b.getPublicKey()));
  });

  it("deterministically frees both generated WASM KeypairResult handles on construction", () => {
    const freeSpy = vi.spyOn(KeypairResult.prototype, "free");
    try {
      EphemeralKeySigner.generate(TEST_NETWORK);
      expect(freeSpy).toHaveBeenCalledTimes(2);
    } finally {
      freeSpy.mockRestore();
    }
  });
});

describe("EphemeralKeySigner.signTransaction", () => {
  it("returns one signature whose public_key matches the signer's public key", async () => {
    const signer = EphemeralKeySigner.generate(TEST_NETWORK);
    const sealPub = generateKeypair().public_key;
    const tx = trivialUnsignedTx();

    const sigs = await signer.signTransaction(tx, sealPub, [await signer.getPublicKey()]);

    expect(sigs).toHaveLength(1);
    const [sig] = sigs;
    expect(sig.public_key).toBe(toHexStr(await signer.getPublicKey()));
    // A 64-byte sr25519 signature.
    expect(fromHexStr(sig.signature).length).toBe(64);
  });

  it("rejects a non-32-byte seal public key", async () => {
    const signer = EphemeralKeySigner.generate(TEST_NETWORK);
    const tx = trivialUnsignedTx();
    await expect(signer.signTransaction(tx, new Uint8Array(31), [await signer.getPublicKey()])).rejects.toThrow(
      InvalidArgumentError,
    );
  });

  it("returns a defensive copy from getPublicKey so caller mutation does not corrupt the signer", async () => {
    const signer = EphemeralKeySigner.generate(TEST_NETWORK);
    const originalHex = toHexStr(await signer.getPublicKey());
    const mutated = await signer.getPublicKey();
    mutated.fill(0);

    expect(toHexStr(await signer.getPublicKey())).toBe(originalHex);
  });
});
