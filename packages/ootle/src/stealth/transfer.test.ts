//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

// WASM-free tests for the send-side stealth transfer builder. Uses the deterministic
// fake crypto and a minimal stubbed Provider. Asserts the emitted instructions match
// the VERIFIED native `StealthTransfer` instruction shape (NOT the legacy
// `deposit_stealth` CallMethod stub), that the statement is carried as byte-exact
// compact JSON, and that inputs resolve through the stub provider.

import type { InputDeclaration } from "@tari-project/ootle-ts-bindings";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_TRANSACTION_VALIDITY_EPOCHS } from "../builder";
import { TARI_RESOURCE_ADDRESS } from "../helpers/constants";
import { Network } from "../network";
import type { Provider } from "../provider";
import { FakeStealthCrypto } from "../test/fake-crypto";
import { InvalidArgumentError } from "../errors";
import { createOutput, type Output } from "./primitives";
import { isStealthTransferInstruction, RAW_JSON_FRAGMENT } from "./instruction";
import { StealthTransfer } from "./transfer";
import { fromHexStr as fromHexStrLocal } from "../helpers/hex";
import { encodeForTest } from "../test/encoded";

const RESOURCE = "resource_" + "a".repeat(64);
const ACCOUNT = "component_" + "b".repeat(64);
// A valid Ootle address string is not parsed by the fake crypto, so any string works.
const DESTINATION = "account_dest_address";
const RECEIVER = new Uint8Array(32).fill(9);

/** A minimal Provider that only implements what the builder/authorizer call. */
function stubProvider(overrides: Partial<Provider> = {}): Provider {
  const base: Provider = {
    network: () => Network.LocalNet,
    getCurrentEpoch: vi.fn(async () => 90),
    // `resolveInputs` echoes inputs back with version filled in (the only path prepare hits).
    resolveInputs: vi.fn(async (inputs: InputDeclaration[]) => inputs.map((i) => ({ ...i, version: i.version ?? 0 }))),
    // `getSubstate` is called by the SDK's vault walker when prepare() has a revealed source.
    // Default to a vault-less Component so tests that don't care about vault inputs pass through.
    getSubstate: vi.fn(async () => ({
      address: "",
      version: 0,
      state: { up: { substate: encodeForTest({ Component: { body: { state: {} } } }) } },
      created_by_transaction: "",
    })),
    getStealthUtxo: vi.fn(),
    fetchSubstates: vi.fn(),
    getTemplateDefinition: vi.fn(),
    submitTransaction: vi.fn(),
    getTransactionResult: vi.fn(),
    listRecentTransactions: vi.fn(),
  } as unknown as Provider;
  return { ...base, ...overrides };
}

describe("StealthTransfer.prepare", () => {
  it("emits the native StealthTransfer instruction (not deposit_stealth) carrying the statement as compact JSON", async () => {
    const crypto = new FakeStealthCrypto();
    const provider = stubProvider();

    const transfer = new StealthTransfer(provider, RESOURCE, crypto)
      .spendRevealedInput(ACCOUNT, 1000n)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 1000n, resourceAddress: RESOURCE }))
      .payFeeFromRevealed(50n);

    const spec = await transfer.prepare();

    const instrs = spec.unsignedTx.instructions;
    // withdraw -> saveVar -> StealthTransfer (no revealed change deposit here).
    expect(instrs.length).toBe(3);

    // 1. revealed withdraw is a CallMethod "withdraw" with BOR-CBOR Literal args:
    //    resource address as Tag(131, bytes(32)), amount as a bare CBOR integer.
    //    RESOURCE = "resource_" + "a".repeat(64); 1000 = 0x03e8 → uint16 (0x19 0x03 0xe8).
    const withdraw = instrs[0];
    expect(withdraw).toHaveProperty("CallMethod");
    if (typeof withdraw !== "object" || !("CallMethod" in withdraw)) throw new Error("expected CallMethod");
    expect(withdraw.CallMethod.method).toBe("withdraw");
    expect(withdraw.CallMethod.args).toEqual([{ Literal: "d8835820" + "a".repeat(64) }, { Literal: "1903e8" }]);

    // 2. saveVar (PutLastInstructionOutputOnWorkspace).
    expect(instrs[1]).toHaveProperty("PutLastInstructionOutputOnWorkspace");

    // 3. the native StealthTransfer instruction — NOT a CallMethod / deposit_stealth.
    const stealth = instrs[2];
    expect(isStealthTransferInstruction(stealth)).toBe(true);
    if (!isStealthTransferInstruction(stealth)) throw new Error("expected StealthTransfer instruction");
    expect(stealth).not.toHaveProperty("CallMethod");
    // resource_address_ref is { Address: <resource> }.
    expect(stealth.StealthTransfer.resource_address_ref).toEqual({ Address: RESOURCE });
    // revealed_input_bucket is a WorkspaceOffsetId pointing at the withdraw bucket.
    expect(stealth.StealthTransfer.revealed_input_bucket).toEqual({ id: 0, offset: null });

    // The statement is carried as the byte-exact canonical compact JSON fragment (NOT
    // deposit_stealth's JSON.stringify), spliced into the serialized tx by serializeUnsignedTx.
    const fragment = (stealth.StealthTransfer.statement as unknown as { [RAW_JSON_FRAGMENT]: string })[
      RAW_JSON_FRAGMENT
    ];
    expect(fragment).toBe(spec.statement.toCompactJson());
    // The incomplete statement has the inputs/outputs envelope keys and no balance proof
    // yet (the authorizer fills it). `balance_proof` is omitted from the compact JSON.
    expect(fragment).not.toContain("balance_proof");
    expect(fragment).toContain("inputs_statement");
    expect(fragment).toContain("outputs_statement");
  });

  it("resolves inputs through the provider", async () => {
    const crypto = new FakeStealthCrypto();
    const resolveInputs = vi.fn(async (inputs: InputDeclaration[]) => inputs.map((i) => ({ ...i, version: 7 })));
    const provider = stubProvider({ resolveInputs });

    await new StealthTransfer(provider, RESOURCE, crypto)
      .spendRevealedInput(ACCOUNT, 500n)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 500n, resourceAddress: RESOURCE }))
      .prepare();

    expect(resolveInputs).toHaveBeenCalledTimes(1);
  });

  it("supports multiple stealth outputs (toStealthOutput is repeatable)", async () => {
    const crypto = new FakeStealthCrypto();
    const provider = stubProvider();

    const spec = await new StealthTransfer(provider, RESOURCE, crypto)
      .spendRevealedInput(ACCOUNT, 900n)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 400n, resourceAddress: RESOURCE }))
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 500n, resourceAddress: RESOURCE }))
      .prepare();

    expect(spec.state.outputs.length).toBe(2);
    // Still exactly one stealth instruction regardless of output count.
    const stealthInstrs = spec.unsignedTx.instructions.filter(isStealthTransferInstruction);
    expect(stealthInstrs.length).toBe(1);
  });

  it("emits a revealed-change deposit when toRevealedOutput is used", async () => {
    const crypto = new FakeStealthCrypto();
    const provider = stubProvider();

    const spec = await new StealthTransfer(provider, RESOURCE, crypto)
      .spendRevealedInput(ACCOUNT, 1000n)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 600n, resourceAddress: RESOURCE }))
      .toRevealedOutput(400n, RECEIVER)
      .prepare();

    // withdraw -> saveVar -> StealthTransfer -> saveVar -> deposit (change).
    const instrs = spec.unsignedTx.instructions;
    expect(instrs.length).toBe(5);
    const deposit = instrs[4];
    expect(deposit).toHaveProperty("CallMethod");
    if (typeof deposit !== "object" || !("CallMethod" in deposit)) throw new Error("expected CallMethod");
    expect(deposit.CallMethod.method).toBe("deposit");
  });

  it("threads the accumulated revealed output and its receiver to the outputs statement", async () => {
    const crypto = new FakeStealthCrypto();
    const generate = vi.spyOn(crypto, "generateOutputsStatement");

    await new StealthTransfer(stubProvider(), RESOURCE, crypto)
      .spendRevealedInput(ACCOUNT, 1000n)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 600n, resourceAddress: RESOURCE }))
      .toRevealedOutput(100n, RECEIVER)
      .toRevealedOutput(300n, RECEIVER)
      .prepare();

    expect(generate).toHaveBeenCalledExactlyOnceWith(expect.any(Array), { amount: 400n, receiver: RECEIVER });
  });

  it("passes a null revealed output when the transfer reveals nothing", async () => {
    const crypto = new FakeStealthCrypto();
    const generate = vi.spyOn(crypto, "generateOutputsStatement");

    await new StealthTransfer(stubProvider(), RESOURCE, crypto)
      .spendRevealedInput(ACCOUNT, 500n)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 500n, resourceAddress: RESOURCE }))
      .prepare();

    expect(generate).toHaveBeenCalledExactlyOnceWith(expect.any(Array), null);
  });

  it("rejects toRevealedOutput to two different receivers", () => {
    const transfer = new StealthTransfer(stubProvider(), RESOURCE, new FakeStealthCrypto()).toRevealedOutput(
      100n,
      RECEIVER,
    );
    expect(() => transfer.toRevealedOutput(100n, new Uint8Array(32).fill(1))).toThrow(/one receiver/);
  });

  it("rejects a toRevealedOutput receiver that is not 32 bytes", () => {
    const transfer = new StealthTransfer(stubProvider(), RESOURCE, new FakeStealthCrypto());
    expect(() => transfer.toRevealedOutput(100n, new Uint8Array(31))).toThrow(/receiver/);
  });

  it("throws when there are no inputs", async () => {
    const crypto = new FakeStealthCrypto();
    const provider = stubProvider();
    const transfer = new StealthTransfer(provider, RESOURCE, crypto).toStealthOutput(
      createOutput({ destination: DESTINATION, amount: 100n, resourceAddress: RESOURCE }),
    );
    await expect(transfer.prepare()).rejects.toThrow(/no inputs/);
  });

  it("throws when there are no outputs", async () => {
    const crypto = new FakeStealthCrypto();
    const provider = stubProvider();
    const transfer = new StealthTransfer(provider, RESOURCE, crypto).spendRevealedInput(ACCOUNT, 100n);
    await expect(transfer.prepare()).rejects.toThrow(/no outputs/);
  });

  it("throws when the balance equation does not hold", async () => {
    const crypto = new FakeStealthCrypto();
    const provider = stubProvider();
    const transfer = new StealthTransfer(provider, RESOURCE, crypto)
      .spendRevealedInput(ACCOUNT, 1000n)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 700n, resourceAddress: RESOURCE }));
    // 1000 in != 700 out.
    await expect(transfer.prepare()).rejects.toThrow(/unbalanced/);
  });

  it("rejects spendRevealedInput from two different accounts", () => {
    const crypto = new FakeStealthCrypto();
    const provider = stubProvider();
    const transfer = new StealthTransfer(provider, RESOURCE, crypto).spendRevealedInput(ACCOUNT, 100n);
    expect(() => transfer.spendRevealedInput("component_" + "c".repeat(64), 100n)).toThrow(/one account/);
  });

  it("rejects toStealthOutput when output resourceAddress does not match the transfer resource", () => {
    const otherResource = "resource_" + "f".repeat(64);
    const transfer = new StealthTransfer(stubProvider(), RESOURCE, new FakeStealthCrypto());
    const mismatchedOutput = createOutput({
      destination: DESTINATION,
      amount: 100n,
      resourceAddress: otherResource,
    });
    expect(() => transfer.toStealthOutput(mismatchedOutput)).toThrow(/does not match transfer resource/);
  });

  it.each<[string, Partial<Output>, RegExp]>([
    ["amount 0n", { amount: 0n }, /toStealthOutput: output amount must be > 0, got 0/],
    ["negative minimumValuePromise", { minimumValuePromise: -1n }, /output minimumValuePromise must be in .* got -1/],
    ["minimumValuePromise > amount", { minimumValuePromise: 101n }, /output minimumValuePromise must be in .* got 101/],
    ["31-byte resourceViewKey", { resourceViewKey: new Uint8Array(31) }, /output\.resourceViewKey must be 32 bytes/],
  ])("rejects a hand-built Output with %s in toStealthOutput", (_name, override, message) => {
    const transfer = new StealthTransfer(stubProvider(), RESOURCE, new FakeStealthCrypto());
    // A literal Output bypasses createOutput's validation, so toStealthOutput must catch it.
    const output: Output = {
      destination: DESTINATION,
      amount: 100n,
      resourceAddress: RESOURCE,
      payTo: { StealthPublicKey: {} },
      minimumValuePromise: 0n,
      ...override,
    };
    expect(() => transfer.toStealthOutput(output)).toThrow(InvalidArgumentError);
    expect(() => transfer.toStealthOutput(output)).toThrow(message);
  });

  it("throws a reachable error when revealed change is requested without a revealed source", async () => {
    const crypto = new FakeStealthCrypto();
    const provider = stubProvider();
    const transfer = new StealthTransfer(provider, RESOURCE, crypto)
      .spendStealthInput(ACCOUNT, fromHexStrLocal("aa".repeat(32)))
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 1n, resourceAddress: RESOURCE }))
      .toRevealedOutput(500n, RECEIVER);
    // No spendRevealedInput call — the revealed change has nowhere to land. The type system
    // no longer rules this out (the source is part of the optional `revealedInput` tag), but
    // it is a real user error and `validate()` catches it with a guiding message.
    await expect(transfer.prepare()).rejects.toThrow(/revealed change requires a revealed source/);
  });

  it("adds the revealed source account and every vault it touches to tx.inputs", async () => {
    const crypto = new FakeStealthCrypto();
    const vaultA = "vault_" + "11".repeat(32);
    const vaultB = "vault_" + "22".repeat(32);
    const componentState = {
      vaults: [
        { "@cbor": "tag", tag: 132, value: { "@cbor": "bytes", hex: "11".repeat(32) } },
        { "@cbor": "tag", tag: 132, value: { "@cbor": "bytes", hex: "22".repeat(32) } },
      ],
    };
    const provider = stubProvider({
      getSubstate: vi.fn(async () => ({
        address: ACCOUNT,
        version: 0,
        state: { up: { substate: encodeForTest({ Component: { body: { state: componentState } } }) } },
        created_by_transaction: "",
      })) as unknown as Provider["getSubstate"],
    });

    const spec = await new StealthTransfer(provider, RESOURCE, crypto)
      .spendRevealedInput(ACCOUNT, 1000n)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 1000n, resourceAddress: RESOURCE }))
      .prepare();

    const inputIds = spec.unsignedTx.inputs.map((i) => i.substate_id);
    expect(inputIds).toContain(ACCOUNT);
    expect(inputIds).toContain(vaultA);
    expect(inputIds).toContain(vaultB);
  });

  it("does not query getSubstate when there is no revealed input (stealth-input-only)", async () => {
    const crypto = new FakeStealthCrypto();
    const getSubstate = vi.fn();
    const provider = stubProvider({ getSubstate });

    await new StealthTransfer(provider, RESOURCE, crypto)
      .spendStealthInput(ACCOUNT, fromHexStrLocal("aa".repeat(32)))
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 1n, resourceAddress: RESOURCE }))
      .prepare();

    expect(getSubstate).not.toHaveBeenCalled();
  });

  it("throws on a second prepare() (does not re-emit instructions into the same builder)", async () => {
    const crypto = new FakeStealthCrypto();
    const provider = stubProvider();
    const transfer = new StealthTransfer(provider, RESOURCE, crypto)
      .spendRevealedInput(ACCOUNT, 1000n)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 1000n, resourceAddress: RESOURCE }));

    await transfer.prepare();
    await expect(transfer.prepare()).rejects.toThrow(/already prepared/);
  });

  // The builder needs `max_epoch` at construction, but the chain tip only becomes
  // reachable inside the async `prepare()` — so the window is stamped there.
  it("stamps max_epoch from the chain tip during prepare()", async () => {
    const crypto = new FakeStealthCrypto();
    const getCurrentEpoch = vi.fn(async () => 90);
    const provider = stubProvider({ getCurrentEpoch });

    const spec = await new StealthTransfer(provider, RESOURCE, crypto)
      .spendRevealedInput(ACCOUNT, 1000n)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 1000n, resourceAddress: RESOURCE }))
      .prepare();

    expect(getCurrentEpoch).toHaveBeenCalledOnce();
    expect(spec.unsignedTx.max_epoch).toBe(90 + DEFAULT_TRANSACTION_VALIDITY_EPOCHS);
  });

  it("withMaxEpoch overrides the window and skips the chain-tip lookup", async () => {
    const crypto = new FakeStealthCrypto();
    const getCurrentEpoch = vi.fn(async () => 90);
    const provider = stubProvider({ getCurrentEpoch });

    const spec = await new StealthTransfer(provider, RESOURCE, crypto)
      .withMaxEpoch(555)
      .spendRevealedInput(ACCOUNT, 1000n)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 1000n, resourceAddress: RESOURCE }))
      .prepare();

    expect(getCurrentEpoch).not.toHaveBeenCalled();
    expect(spec.unsignedTx.max_epoch).toBe(555);
  });

  it("accepts a min_epoch set through withBuilder before max_epoch is stamped", async () => {
    const crypto = new FakeStealthCrypto();
    const provider = stubProvider({ getCurrentEpoch: vi.fn(async () => 90) });

    const spec = await new StealthTransfer(provider, RESOURCE, crypto)
      .withBuilder((b) => b.withMinEpoch(95))
      .spendRevealedInput(ACCOUNT, 1000n)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 1000n, resourceAddress: RESOURCE }))
      .prepare();

    expect(spec.unsignedTx.min_epoch).toBe(95);
    expect(spec.unsignedTx.max_epoch).toBe(90 + DEFAULT_TRANSACTION_VALIDITY_EPOCHS);
  });

  it("rejects a min_epoch set through withBuilder that exceeds the final max_epoch", async () => {
    const crypto = new FakeStealthCrypto();
    const provider = stubProvider();

    const transfer = new StealthTransfer(provider, RESOURCE, crypto)
      .withMaxEpoch(100)
      .withBuilder((b) => b.withMinEpoch(101))
      .spendRevealedInput(ACCOUNT, 1000n)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 1000n, resourceAddress: RESOURCE }));

    await expect(transfer.prepare()).rejects.toThrow(/min_epoch \(101\) must not exceed max_epoch \(100\)/);
  });

  it("declares non-TARI resource as a read-only tx input (without duplicating pre-added inputs)", async () => {
    const crypto = new FakeStealthCrypto();
    const provider = stubProvider();

    const spec = await new StealthTransfer(provider, RESOURCE, crypto)
      .spendRevealedInput(ACCOUNT, 1000n)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 1000n, resourceAddress: RESOURCE }))
      .prepare();

    expect(spec.unsignedTx.inputs).toContainEqual({
      substate_id: RESOURCE,
      version: 0,
      is_write: false,
    });

    const deduped = await new StealthTransfer(provider, RESOURCE, crypto)
      .withBuilder((b) => b.addInput({ substate_id: RESOURCE, version: null, is_write: false }))
      .spendRevealedInput(ACCOUNT, 1000n)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 1000n, resourceAddress: RESOURCE }))
      .prepare();

    expect(deduped.unsignedTx.inputs.filter((i) => i.substate_id === RESOURCE)).toHaveLength(1);
  });

  it("upgrades pre-declared read-only account, vault, and stealth UTXO inputs to write locks while preserving explicit versions", async () => {
    const crypto = new FakeStealthCrypto();
    const vaultA = "vault_" + "11".repeat(32);
    const commitment = fromHexStrLocal("cc".repeat(32));
    const utxoId = `utxo_${"a".repeat(64)}_${"cc".repeat(32)}`;
    const componentState = {
      vaults: [{ "@cbor": "tag", tag: 132, value: { "@cbor": "bytes", hex: "11".repeat(32) } }],
    };
    const provider = stubProvider({
      getSubstate: vi.fn(async () => ({
        address: ACCOUNT,
        version: 0,
        state: { up: { substate: encodeForTest({ Component: { body: { state: componentState } } }) } },
        created_by_transaction: "",
      })) as unknown as Provider["getSubstate"],
    });

    const spec = await new StealthTransfer(provider, RESOURCE, crypto)
      .withBuilder((b) =>
        b.withInputs([
          { substate_id: RESOURCE, version: 3, is_write: true },
          { substate_id: ACCOUNT, version: 5, is_write: false },
          { substate_id: vaultA, version: 6, is_write: false },
          { substate_id: utxoId, version: 7, is_write: false },
        ]),
      )
      .spendRevealedInput(ACCOUNT, 500n)
      .spendStealthInput(ACCOUNT, commitment)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 1000n, resourceAddress: RESOURCE }))
      .prepare();

    expect(spec.unsignedTx.inputs).toEqual([
      { substate_id: RESOURCE, version: 3, is_write: true },
      { substate_id: ACCOUNT, version: 5, is_write: true },
      { substate_id: vaultA, version: 6, is_write: true },
      { substate_id: utxoId, version: 7, is_write: true },
    ]);
  });

  it("does not declare TARI_RESOURCE_ADDRESS as a redundant tx input", async () => {
    const crypto = new FakeStealthCrypto();
    const provider = stubProvider();

    const spec = await new StealthTransfer(provider, TARI_RESOURCE_ADDRESS, crypto)
      .spendRevealedInput(ACCOUNT, 1000n)
      .toStealthOutput(
        createOutput({ destination: DESTINATION, amount: 1000n, resourceAddress: TARI_RESOURCE_ADDRESS }),
      )
      .prepare();

    expect(spec.unsignedTx.inputs.some((i) => i.substate_id === TARI_RESOURCE_ADDRESS)).toBe(false);
  });
});
