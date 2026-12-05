//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

// Unit tests for the send-side wallet helper `generateOutputsStatement` — the
// one-shot "build a complete transfer statement from output specs" entry point
// exported from the package root.
//
// It is a thin composition, but the composition is the contract: a stealth-output-only
// transfer has NO stealth inputs, so the helper must build a revealed-only inputs
// statement whose revealed-input amount equals ∑(stealth outputs) + revealed output,
// and sign the balance proof against a ZERO input mask. Getting either wrong produces
// a statement that fails validation on-chain, so both are asserted here rather than
// assumed.
//
// Uses the fake crypto seam (no WASM): what is under test is the wiring, and the
// fake makes the mask/amount arguments observable. The real balance check is pinned
// by wallet-helpers.send.wasm.test.ts.

import { describe, expect, it, vi } from "vitest";
import { generateOutputsStatement } from "./wallet-helpers";
import { createOutput, Mask, type Output } from "./primitives";
import { StealthTransferStatement } from "./statements";
import { FakeStealthCrypto } from "../test/fake-crypto";
import { InvalidArgumentError } from "../errors";
import { TEST_ACCOUNT_ADDRESS, XTR_RESOURCE } from "../test/fixtures";

const REVEALED = { amount: 250n, receiver: new Uint8Array(32).fill(7) };

function outputSpec(amount: bigint) {
  return createOutput({ destination: TEST_ACCOUNT_ADDRESS, amount, resourceAddress: XTR_RESOURCE });
}

describe("generateOutputsStatement", () => {
  it("returns a complete statement carrying a balance proof", async () => {
    const crypto = new FakeStealthCrypto();

    const statement = await generateOutputsStatement(crypto, [outputSpec(1_000n)], null);

    expect(statement).toBeInstanceOf(StealthTransferStatement);
    expect(statement.balanceProof).toBeDefined();
    // A complete statement must serialise to the signed wire form without throwing.
    expect(() => statement.toCompactJson()).not.toThrow();
  });

  it("builds a revealed-only inputs statement balancing stealth + revealed outputs", async () => {
    const crypto = new FakeStealthCrypto();
    const buildInputsStatement = vi.spyOn(crypto, "buildInputsStatement");

    const statement = await generateOutputsStatement(crypto, [outputSpec(1_000n)], REVEALED);

    // No stealth inputs, and the revealed INPUT amount equals sum(stealth outputs) + revealed output.
    expect(buildInputsStatement).toHaveBeenCalledExactlyOnceWith([], 1_250n);
    expect(statement.inputsStatement.inputs).toEqual([]);
    expect(statement.inputsStatement.revealedAmount).toBe(1_250n);
  });

  it("threads the revealed output to the outputs statement", async () => {
    const crypto = new FakeStealthCrypto();
    const generate = vi.spyOn(crypto, "generateOutputsStatement");
    const specs = [outputSpec(1_000n), outputSpec(2_000n)];

    await generateOutputsStatement(crypto, specs, REVEALED);

    expect(generate).toHaveBeenCalledExactlyOnceWith(specs, REVEALED);
  });

  it("signs the balance proof against a ZERO input mask", async () => {
    const crypto = new FakeStealthCrypto();
    const sign = vi.spyOn(crypto, "generateBalanceProofSignature");

    await generateOutputsStatement(crypto, [outputSpec(1_000n)], null);

    expect(sign).toHaveBeenCalledTimes(1);
    const [inputMask] = sign.mock.calls[0];
    expect(inputMask.toHex()).toBe(Mask.zero().toHex());
  });

  it("throws InvalidArgumentError when no outputs are supplied", async () => {
    const crypto = new FakeStealthCrypto();

    await expect(generateOutputsStatement(crypto, [], null)).rejects.toThrow(InvalidArgumentError);
    await expect(generateOutputsStatement(crypto, [], null)).rejects.toThrow(/at least one stealth output is required/);
  });

  it("does not call into the crypto seam at all when the spec list is empty", async () => {
    const crypto = new FakeStealthCrypto();
    const generate = vi.spyOn(crypto, "generateOutputsStatement");

    await expect(generateOutputsStatement(crypto, [], null)).rejects.toThrow(InvalidArgumentError);

    expect(generate).not.toHaveBeenCalled();
  });

  it.each<[string, Partial<Output>, RegExp]>([
    ["amount 0n", { amount: 0n }, /specs\[1\] amount must be > 0, got 0/],
    ["amount > u64", { amount: 1n << 64n }, /specs\[1\] amount overflows u64/],
    ["negative minimumValuePromise", { minimumValuePromise: -1n }, /specs\[1\] minimumValuePromise must be in/],
    ["minimumValuePromise > amount", { minimumValuePromise: 1_001n }, /specs\[1\] minimumValuePromise must be in/],
    [
      "31-byte resourceViewKey",
      { resourceViewKey: new Uint8Array(31) },
      /specs\[1\]\.resourceViewKey must be 32 bytes, got 31/,
    ],
  ])("rejects a hand-built spec with %s before calling the crypto seam", async (_name, override, message) => {
    const crypto = new FakeStealthCrypto();
    const generate = vi.spyOn(crypto, "generateOutputsStatement");
    const bad: Output = { ...outputSpec(1_000n), ...override };

    await expect(generateOutputsStatement(crypto, [outputSpec(1_000n), bad], null)).rejects.toThrow(
      InvalidArgumentError,
    );
    await expect(generateOutputsStatement(crypto, [outputSpec(1_000n), bad], null)).rejects.toThrow(message);
    expect(generate).not.toHaveBeenCalled();
  });

  it("rejects mixed resourceAddress or mismatched resourceViewKey across specs before calling crypto", async () => {
    const crypto = new FakeStealthCrypto();
    const generate = vi.spyOn(crypto, "generateOutputsStatement");
    const otherResource = "resource_" + "ef".repeat(32);

    await expect(
      generateOutputsStatement(
        crypto,
        [
          outputSpec(500n),
          createOutput({ destination: TEST_ACCOUNT_ADDRESS, amount: 500n, resourceAddress: otherResource }),
        ],
        null,
      ),
    ).rejects.toThrow(InvalidArgumentError);

    const viewKeyA = new Uint8Array(32).fill(1);
    const viewKeyB = new Uint8Array(32).fill(2);
    await expect(
      generateOutputsStatement(
        crypto,
        [
          createOutput({
            destination: TEST_ACCOUNT_ADDRESS,
            amount: 500n,
            resourceAddress: XTR_RESOURCE,
            resourceViewKey: viewKeyA,
          }),
          createOutput({
            destination: TEST_ACCOUNT_ADDRESS,
            amount: 500n,
            resourceAddress: XTR_RESOURCE,
            resourceViewKey: viewKeyB,
          }),
        ],
        null,
      ),
    ).rejects.toThrow(/resourceViewKey/);
    expect(generate).not.toHaveBeenCalled();
  });

  it("rejects non-positive revealed output amount or malformed receiver before calling crypto", async () => {
    const crypto = new FakeStealthCrypto();
    const generate = vi.spyOn(crypto, "generateOutputsStatement");

    await expect(
      generateOutputsStatement(crypto, [outputSpec(500n)], { amount: 0n, receiver: new Uint8Array(32).fill(7) }),
    ).rejects.toThrow(InvalidArgumentError);
    await expect(
      generateOutputsStatement(crypto, [outputSpec(500n)], { amount: 100n, receiver: new Uint8Array(31) }),
    ).rejects.toThrow(/revealed\.receiver must be 32 bytes/);
    expect(generate).not.toHaveBeenCalled();
  });
});
