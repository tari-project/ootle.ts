//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

// Unit coverage for `TransactionBuilder`. Each test focuses on a single observable
// shape: the structure of the produced `UnsignedTransactionV1` (or a specific
// instruction inside it). Workspace-state behaviour is exercised via the public
// surface (`saveVar` + `callMethod({ fromWorkspace })` + `resolveWorkspaceOffsetId`)
// — the `private` helpers are never reached for directly.

import { describe, expect, it } from "vitest";
import type { ConfidentialWithdrawProof, Instruction } from "@tari-project/ootle-ts-bindings";
import {
  DEFAULT_TRANSACTION_VALIDITY_EPOCHS,
  MAX_TRANSACTION_VALIDITY_EPOCHS,
  TransactionBuilder,
  resolveMaxEpoch,
} from "./builder";
import { InvalidArgumentError } from "./errors";
import { fakeProvider } from "./test/fake-provider";
import { resourceAddressLiteral } from "./helpers/cbor-literal";
import { Network } from "./network";
import { TEST_ACCOUNT_ADDRESS, TEST_MAX_EPOCH, TEST_NETWORK, XTR_RESOURCE } from "./test/fixtures";

const TEMPLATE_ADDRESS = "template_" + "11".repeat(32);
const OWNER_PUBLIC_KEY = "aa".repeat(32);

describe("TransactionBuilder.buildUnsignedTransaction", () => {
  it("returns the canonical empty shape for a fresh builder", () => {
    const tx = TransactionBuilder.new(Network.LocalNet, TEST_MAX_EPOCH).buildUnsignedTransaction();
    expect(tx).toEqual({
      network: Network.LocalNet,
      fee_instructions: [],
      instructions: [],
      inputs: [],
      min_epoch: null,
      max_epoch: TEST_MAX_EPOCH,
      dry_run: false,
      main_signer: "None",
      blobs: [],
      nonce: 0,
    });
  });

  it("returns fresh arrays on each call so callers can mutate without leaking back", () => {
    const builder = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).dropAllProofsInWorkspace();
    const first = builder.buildUnsignedTransaction();
    first.instructions.push("DropAllProofsInWorkspace");
    const second = builder.buildUnsignedTransaction();
    expect(second.instructions.length).toBe(1);
  });
});

describe("TransactionBuilder.publishTemplate", () => {
  it("stores the binary as a blob and references it by index (not inline)", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).publishTemplate("QUJD").buildUnsignedTransaction();
    expect(tx.blobs).toEqual(["QUJD"]);
    expect(tx.instructions).toEqual([{ PublishTemplate: { binary: 0, metadata_hash: null } }]);
  });

  it("assigns sequential blob indices and threads the optional metadata hash", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .publishTemplate("Zmlyc3Q=")
      .publishTemplate("c2Vjb25k", "0x1234")
      .buildUnsignedTransaction();
    expect(tx.blobs).toEqual(["Zmlyc3Q=", "c2Vjb25k"]);
    expect(tx.instructions).toEqual([
      { PublishTemplate: { binary: 0, metadata_hash: null } },
      { PublishTemplate: { binary: 1, metadata_hash: "0x1234" } },
    ]);
  });
});

describe("TransactionBuilder.callFunction", () => {
  it("emits a CallFunction instruction with the bare Hash32 address, function, and resolved args", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .callFunction({ templateAddress: TEMPLATE_ADDRESS, functionName: "new" }, [{ Literal: "42" }])
      .buildUnsignedTransaction();
    expect(tx.instructions).toEqual([
      {
        CallFunction: {
          address: "11".repeat(32),
          function: "new",
          args: [{ Literal: "42" }],
        },
      },
    ]);
  });
});

describe("TransactionBuilder.callMethod", () => {
  it("emits a CallMethod with an Address call when componentAddress is given", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .callMethod({ componentAddress: TEST_ACCOUNT_ADDRESS, methodName: "withdraw" }, [{ Literal: XTR_RESOURCE }])
      .buildUnsignedTransaction();
    expect(tx.instructions).toEqual([
      {
        CallMethod: {
          call: { Address: TEST_ACCOUNT_ADDRESS },
          method: "withdraw",
          args: [{ Literal: XTR_RESOURCE }],
        },
      },
    ]);
  });

  it("emits a CallMethod with a Workspace call when fromWorkspace is given", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .callFunction({ templateAddress: TEMPLATE_ADDRESS, functionName: "new" }, [])
      .saveVar("acct")
      .callMethod({ fromWorkspace: "acct", methodName: "deposit" }, [])
      .buildUnsignedTransaction();
    const lastCall = tx.instructions.at(-1) as { CallMethod: { call: unknown } };
    expect(lastCall.CallMethod.call).toEqual({ Workspace: 0 });
  });

  it("throws when neither componentAddress nor fromWorkspace is supplied", () => {
    const builder = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH);
    expect(() => builder.callMethod({ methodName: "withdraw" } as { methodName: string }, [])).toThrow(
      /callMethod requires either `componentAddress` or `fromWorkspace`/,
    );
  });
});

describe("TransactionBuilder workspace state machine", () => {
  it("resolves a Workspace-arg by name after saveVar", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .callFunction({ templateAddress: TEMPLATE_ADDRESS, functionName: "new" }, [])
      .saveVar("bucket")
      .callMethod({ componentAddress: TEST_ACCOUNT_ADDRESS, methodName: "deposit" }, [{ Workspace: "bucket" }])
      .buildUnsignedTransaction();
    const depositArgs = (tx.instructions.at(-1) as { CallMethod: { args: unknown[] } }).CallMethod.args;
    expect(depositArgs).toEqual([{ Workspace: { id: 0, offset: null } }]);
  });

  it("throws when a Workspace arg references an undefined name", () => {
    expect(() =>
      TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).callMethod(
        { componentAddress: TEST_ACCOUNT_ADDRESS, methodName: "deposit" },
        [{ Workspace: "ghost" }],
      ),
    ).toThrow('No workspace variable named "ghost" has been defined');
  });

  it("throws when callMethod fromWorkspace references an undefined name", () => {
    expect(() =>
      TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).callMethod(
        { fromWorkspace: "ghost", methodName: "deposit" },
        [],
      ),
    ).toThrow('No workspace variable named "ghost" has been defined');
  });

  it("resolveWorkspaceOffsetId returns id + offset for dot-notation keys", () => {
    const builder = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .callFunction({ templateAddress: TEMPLATE_ADDRESS, functionName: "new" }, [])
      .saveVar("bucket");
    expect(builder.resolveWorkspaceOffsetId("bucket")).toEqual({ id: 0, offset: null });
    expect(builder.resolveWorkspaceOffsetId("bucket.2")).toEqual({ id: 0, offset: 2 });
  });

  it("resolveWorkspaceOffsetId throws when the name was never saved", () => {
    expect(() => TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).resolveWorkspaceOffsetId("ghost")).toThrow(
      'No workspace variable named "ghost" has been defined',
    );
  });

  it("rejects an empty workspace variable name when writing, matching the parser on read", () => {
    const builder = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).callFunction(
      { templateAddress: TEMPLATE_ADDRESS, functionName: "new" },
      [],
    );
    expect(() => builder.saveVar("")).toThrow(/Workspace variable name cannot be empty/);
    expect(() => builder.allocateAddress("Component", "")).toThrow(/Workspace variable name cannot be empty/);
    // Nothing was emitted or allocated by the rejected calls.
    expect(builder.buildUnsignedTransaction().instructions).toHaveLength(1);
  });

  it("withUnsignedTransaction resets the workspace state", () => {
    const builder = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .callFunction({ templateAddress: TEMPLATE_ADDRESS, functionName: "new" }, [])
      .saveVar("a");
    // Re-import the empty UnsignedTransactionV1 — this should clear named ids.
    const empty = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).buildUnsignedTransaction();
    builder.withUnsignedTransaction(empty);
    expect(() => builder.resolveWorkspaceOffsetId("a")).toThrow('No workspace variable named "a" has been defined');
  });
});

describe("TransactionBuilder fee instructions", () => {
  it("feeTransactionPayFromComponent emits a pay_fee CallMethod with a BOR-CBOR hex Literal max-fee", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .feeTransactionPayFromComponent(TEST_ACCOUNT_ADDRESS, 1234n)
      .buildUnsignedTransaction();
    expect(tx.fee_instructions).toEqual([
      {
        CallMethod: {
          call: { Address: TEST_ACCOUNT_ADDRESS },
          method: "pay_fee",
          args: [{ Literal: "1904d2" }],
        },
      },
    ]);
  });

  it("feeTransactionPayFromComponent routes µTari through amountLiteral (bare CBOR integer)", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .feeTransactionPayFromComponent(TEST_ACCOUNT_ADDRESS, 1234n)
      .buildUnsignedTransaction();
    const arg = (tx.fee_instructions[0] as { CallMethod: { args: unknown[] } }).CallMethod.args[0];
    expect(arg).toEqual({ Literal: "1904d2" });
  });

  it("feeTransactionPayFromComponentConfidential throws (proof BOR encoding is unimplemented)", () => {
    const proof = {} as unknown as ConfidentialWithdrawProof;
    expect(() =>
      TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).feeTransactionPayFromComponentConfidential(
        TEST_ACCOUNT_ADDRESS,
        proof,
      ),
    ).toThrow(/not implemented/);
  });
});

describe("TransactionBuilder bulk operations and metadata", () => {
  it("withInstructions appends to instructions in order", () => {
    const a: Instruction = "DropAllProofsInWorkspace";
    const b: Instruction = "DropAllProofsInWorkspace";
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).withInstructions([a, b]).buildUnsignedTransaction();
    expect(tx.instructions).toEqual([a, b]);
  });

  it("withFeeInstructions appends to fee_instructions in order", () => {
    const fee: Instruction = {
      CallMethod: {
        call: { Address: TEST_ACCOUNT_ADDRESS },
        method: "pay_fee",
        args: [{ Literal: "1" }],
      },
    };
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .withFeeInstructions([fee, fee])
      .buildUnsignedTransaction();
    expect(tx.fee_instructions).toEqual([fee, fee]);
  });

  it("withFeeInstructionsBuilder copies the inner builder's instructions into fee_instructions", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .withFeeInstructionsBuilder((b) =>
        b.callMethod({ componentAddress: TEST_ACCOUNT_ADDRESS, methodName: "pay_fee" }, [{ Literal: "100" }]),
      )
      .buildUnsignedTransaction();
    expect(tx.instructions).toEqual([]);
    expect(tx.fee_instructions).toEqual([
      {
        CallMethod: {
          call: { Address: TEST_ACCOUNT_ADDRESS },
          method: "pay_fee",
          args: [{ Literal: "100" }],
        },
      },
    ]);
  });

  it("withInputs / withMinEpoch / withMaxEpoch set the corresponding fields", () => {
    const inputs = [{ substate_id: "component_x", version: 1 }];
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .withInputs(inputs)
      .withMinEpoch(10)
      .withMaxEpoch(20)
      .buildUnsignedTransaction();
    // A SubstateRequirement carries no access intent, so it is declared a write.
    expect(tx.inputs).toEqual([{ substate_id: "component_x", version: 1, is_write: true }]);
    expect(tx.min_epoch).toBe(10);
    expect(tx.max_epoch).toBe(20);
  });

  it("addInput / withInputs keep an explicit is_write", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .addInput({ substate_id: "component_r", version: null, is_write: false })
      .withInputs([{ substate_id: "component_w", version: 2, is_write: true }])
      .buildUnsignedTransaction();
    expect(tx.inputs).toEqual([
      { substate_id: "component_r", version: null, is_write: false },
      { substate_id: "component_w", version: 2, is_write: true },
    ]);
  });

  it("dropAllProofsInWorkspace emits the bare-string instruction (not an object)", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .dropAllProofsInWorkspace()
      .buildUnsignedTransaction();
    expect(tx.instructions).toEqual(["DropAllProofsInWorkspace"]);
  });

  it("createAccount emits a CreateAccount instruction with the supplied owner public key", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .createAccount(OWNER_PUBLIC_KEY)
      .buildUnsignedTransaction();
    expect(tx.instructions).toEqual([
      {
        CreateAccount: {
          owner_public_key: OWNER_PUBLIC_KEY,
          owner_rule: null,
          access_rules: null,
          bucket_workspace_id: null,
        },
      },
    ]);
  });

  it("createProof emits a create_proof_for_resource CallMethod", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .createProof(TEST_ACCOUNT_ADDRESS, XTR_RESOURCE)
      .buildUnsignedTransaction();
    expect(tx.instructions).toEqual([
      {
        CallMethod: {
          call: { Address: TEST_ACCOUNT_ADDRESS },
          method: "create_proof_for_resource",
          args: [resourceAddressLiteral(XTR_RESOURCE)],
        },
      },
    ]);
  });

  it("allocateAddress emits an AllocateAddress and reserves the workspace id", () => {
    const builder = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).allocateAddress("Component", "alloc");
    const tx = builder.buildUnsignedTransaction();
    expect(tx.instructions).toEqual([
      {
        AllocateAddress: { allocatable_type: "Component", workspace_id: 0 },
      },
    ]);
    // The name is reachable via resolveWorkspaceOffsetId, proving the id was reserved.
    expect(builder.resolveWorkspaceOffsetId("alloc")).toEqual({ id: 0, offset: null });
  });
});

describe("TransactionBuilder validity window and nonce", () => {
  it("carries the maxEpoch passed to the constructor", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, 4242).buildUnsignedTransaction();
    expect(tx.max_epoch).toBe(4242);
  });

  it.each([-1, 1.5, Number.NaN])("rejects %s as a maxEpoch", (bad) => {
    expect(() => TransactionBuilder.new(TEST_NETWORK, bad)).toThrow(/non-negative integer epoch/);
  });

  it("withMaxEpoch overrides the constructor's window", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, 100).withMaxEpoch(200).buildUnsignedTransaction();
    expect(tx.max_epoch).toBe(200);
  });

  it("withMinEpoch rejects a non-integer epoch", () => {
    expect(() => TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).withMinEpoch(-3)).toThrow(
      /non-negative integer epoch/,
    );
  });

  it("defaults the nonce to 0", () => {
    expect(TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).buildUnsignedTransaction().nonce).toBe(0);
  });

  it("withNonce accepts a number and a bigint", () => {
    expect(TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).withNonce(7).buildUnsignedTransaction().nonce).toBe(7);
    expect(TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).withNonce(7n).buildUnsignedTransaction().nonce).toBe(7);
  });

  it("keeps a nonce above Number.MAX_SAFE_INTEGER as a bigint so it survives serialization", () => {
    const big = 2n ** 64n - 1n;
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).withNonce(big).buildUnsignedTransaction();
    expect(tx.nonce).toBe(big);
  });

  it("rejects a nonce outside u64", () => {
    expect(() => TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).withNonce(-1)).toThrow(/unsigned 64-bit/);
    expect(() => TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).withNonce(2n ** 64n)).toThrow(/unsigned 64-bit/);
    expect(() => TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).withNonce(1.5)).toThrow(/must be an integer/);
  });

  it("withUnsignedTransaction defaults a nonce absent from a JSON-crossed transaction", () => {
    const adopted = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).buildUnsignedTransaction();
    // Simulate a wire value produced before `nonce` existed.
    delete (adopted as { nonce?: unknown }).nonce;
    const out = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .withUnsignedTransaction(adopted)
      .buildUnsignedTransaction();
    expect(out.nonce).toBe(0);
  });

  it("withUnsignedTransaction refuses a transaction with no max_epoch", () => {
    const adopted = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).buildUnsignedTransaction();
    (adopted as { max_epoch: unknown }).max_epoch = null;
    expect(() => TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).withUnsignedTransaction(adopted)).toThrow(
      /max_epoch must be a non-negative integer epoch/,
    );
  });

  it("withFeeInstructionsBuilder gives the nested builder the same window", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, 777)
      .withFeeInstructionsBuilder((b) => b.dropAllProofsInWorkspace())
      .buildUnsignedTransaction();
    expect(tx.max_epoch).toBe(777);
    expect(tx.fee_instructions).toEqual(["DropAllProofsInWorkspace"]);
  });

  it("accepts withMinEpoch above the constructor's max_epoch when withMaxEpoch later widens the window", () => {
    // The constructor's `max_epoch` is often a default (e.g. `resolveMaxEpoch`) the caller
    // overrides next, so only the final window is checked.
    const tx = TransactionBuilder.new(TEST_NETWORK, 50).withMinEpoch(100).withMaxEpoch(200).buildUnsignedTransaction();
    expect(tx.min_epoch).toBe(100);
    expect(tx.max_epoch).toBe(200);
  });

  it("accepts a window narrowed through a transient inversion", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, 200)
      .withMinEpoch(100)
      .withMaxEpoch(50)
      .withMinEpoch(40)
      .buildUnsignedTransaction();
    expect(tx.min_epoch).toBe(40);
    expect(tx.max_epoch).toBe(50);
  });

  it("buildUnsignedTransaction rejects a final window with min_epoch above max_epoch, in either call order", () => {
    expect(() => TransactionBuilder.new(TEST_NETWORK, 100).withMinEpoch(101).buildUnsignedTransaction()).toThrow(
      /min_epoch \(101\) must not exceed max_epoch \(100\)/,
    );
    expect(() =>
      TransactionBuilder.new(TEST_NETWORK, 100).withMinEpoch(50).withMaxEpoch(49).buildUnsignedTransaction(),
    ).toThrow(/min_epoch \(50\) must not exceed max_epoch \(49\)/);
    expect(() =>
      TransactionBuilder.new(TEST_NETWORK, 100).withMaxEpoch(49).withMinEpoch(50).buildUnsignedTransaction(),
    ).toThrow(/min_epoch \(50\) must not exceed max_epoch \(49\)/);
  });

  it("buildUnsignedTransaction accepts min_epoch equal to max_epoch", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, 100).withMinEpoch(100).buildUnsignedTransaction();
    expect(tx.min_epoch).toBe(100);
  });

  it("maxEpoch reads the current max_epoch without checking the window", () => {
    const builder = TransactionBuilder.new(TEST_NETWORK, 0).withMinEpoch(10);
    expect(builder.maxEpoch).toBe(0);
    expect(builder.withMaxEpoch(20).maxEpoch).toBe(20);
  });

  it("withUnsignedTransaction rejects an adopted transaction with min_epoch above max_epoch", () => {
    const adopted = TransactionBuilder.new(TEST_NETWORK, 100).buildUnsignedTransaction();
    adopted.min_epoch = 120;
    expect(() => TransactionBuilder.new(TEST_NETWORK, 100).withUnsignedTransaction(adopted)).toThrow(
      /withUnsignedTransaction: min_epoch \(120\) must not exceed max_epoch \(100\)/,
    );
  });

  it("withFeeInstructionsBuilder forwards inputs (merging duplicates) and shifts PublishTemplate blob indices", () => {
    const sharedComponent = "component_" + "22".repeat(32);
    const feeOnlyComponent = "component_" + "33".repeat(32);
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .publishTemplate("b3V0ZXI=")
      .addInput({ substate_id: sharedComponent, version: null, is_write: false })
      .withFeeInstructionsBuilder((b) =>
        b
          .addInput({ substate_id: sharedComponent, version: 3, is_write: true })
          .addInput({ substate_id: feeOnlyComponent, version: 1, is_write: false })
          .publishTemplate("aW5uZXI="),
      )
      .buildUnsignedTransaction();

    expect(tx.blobs).toEqual(["b3V0ZXI=", "aW5uZXI="]);
    expect(tx.instructions).toEqual([{ PublishTemplate: { binary: 0, metadata_hash: null } }]);
    expect(tx.fee_instructions).toEqual([{ PublishTemplate: { binary: 1, metadata_hash: null } }]);
    expect(tx.inputs).toEqual([
      { substate_id: sharedComponent, version: 3, is_write: true },
      { substate_id: feeOnlyComponent, version: 1, is_write: false },
    ]);
  });

  it("withFeeInstructionsBuilder throws InvalidArgumentError on conflicting explicit input versions", () => {
    const sharedComponent = "component_" + "22".repeat(32);
    const builder = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).addInput({
      substate_id: sharedComponent,
      version: 2,
      is_write: false,
    });

    expect(() =>
      builder.withFeeInstructionsBuilder((b) =>
        b.addInput({ substate_id: sharedComponent, version: 3, is_write: true }),
      ),
    ).toThrow(InvalidArgumentError);
  });

  it("withFeeInstructionsBuilder accepts matching explicit input versions without mutating prior snapshots", () => {
    const sharedComponent = "component_" + "22".repeat(32);
    const builder = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).addInput({
      substate_id: sharedComponent,
      version: 2,
      is_write: false,
    });
    const prior = builder.buildUnsignedTransaction();

    const updated = builder
      .withFeeInstructionsBuilder((b) => b.addInput({ substate_id: sharedComponent, version: 2, is_write: true }))
      .buildUnsignedTransaction();

    expect(updated.inputs).toEqual([{ substate_id: sharedComponent, version: 2, is_write: true }]);
    expect(prior.inputs).toEqual([{ substate_id: sharedComponent, version: 2, is_write: false }]);
  });

  it("withFeeInstructionsBuilder remaps { Blob } InstructionArg indices in CallFunction, CallMethod, and UpdateComponentTemplate when nested blobs are present", () => {
    const innerTxWithBlobs = {
      ...TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).buildUnsignedTransaction(),
      blobs: ["ZmVlLTA=", "ZmVlLTE="],
      instructions: [
        {
          CallFunction: {
            address: "11".repeat(32),
            function: "sponsor_fee",
            args: [{ Blob: 0 }, { Literal: "1864" }],
          },
        },
        {
          CallMethod: {
            call: { Address: TEST_ACCOUNT_ADDRESS },
            method: "pay_fee_with_payload",
            args: [{ Blob: 1 }],
          },
        },
        {
          UpdateComponentTemplate: {
            component: { Address: TEST_ACCOUNT_ADDRESS },
            migrate: { name: "migrate_v2", args: [{ Blob: 0 }, { Blob: 1 }] },
            new_template: "22".repeat(32),
          },
        },
      ] satisfies Instruction[],
    };

    const merged = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .publishTemplate("b3V0ZXItMA==")
      .publishTemplate("b3V0ZXItMQ==")
      .withFeeInstructionsBuilder((b) => b.withUnsignedTransaction(innerTxWithBlobs))
      .buildUnsignedTransaction();

    expect(merged.blobs).toEqual(["b3V0ZXItMA==", "b3V0ZXItMQ==", "ZmVlLTA=", "ZmVlLTE="]);
    expect(merged.fee_instructions).toEqual([
      {
        CallFunction: {
          address: "11".repeat(32),
          function: "sponsor_fee",
          args: [{ Blob: 2 }, { Literal: "1864" }],
        },
      },
      {
        CallMethod: {
          call: { Address: TEST_ACCOUNT_ADDRESS },
          method: "pay_fee_with_payload",
          args: [{ Blob: 3 }],
        },
      },
      {
        UpdateComponentTemplate: {
          component: { Address: TEST_ACCOUNT_ADDRESS },
          migrate: { name: "migrate_v2", args: [{ Blob: 2 }, { Blob: 3 }] },
          new_template: "22".repeat(32),
        },
      },
    ]);
  });

  it("withFeeInstructionsBuilder leaves { Blob } args unshifted when the nested fee builder adds no blobs, and rejects >256 total blobs", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .publishTemplate("b3V0ZXItMA==")
      .withFeeInstructionsBuilder((b) =>
        b.callMethod({ componentAddress: TEST_ACCOUNT_ADDRESS, methodName: "use_outer_blob" }, [{ Blob: 0 }]),
      )
      .buildUnsignedTransaction();

    expect(tx.blobs).toEqual(["b3V0ZXItMA=="]);
    expect(tx.fee_instructions).toEqual([
      {
        CallMethod: {
          call: { Address: TEST_ACCOUNT_ADDRESS },
          method: "use_outer_blob",
          args: [{ Blob: 0 }],
        },
      },
    ]);

    const fullBuilder = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH);
    for (let i = 0; i < 256; i++) {
      fullBuilder.publishTemplate("QUJD");
    }
    expect(() => fullBuilder.publishTemplate("QUJD")).toThrow(InvalidArgumentError);
    expect(() => fullBuilder.withFeeInstructionsBuilder((b) => b.publishTemplate("QUJD"))).toThrow(
      InvalidArgumentError,
    );
    expect(fullBuilder.buildUnsignedTransaction().blobs).toHaveLength(256);
  });
});

describe("resolveMaxEpoch", () => {
  it("adds the default lead to the provider's current epoch", async () => {
    const provider = fakeProvider({ getCurrentEpoch: async () => 500 });
    expect(await resolveMaxEpoch(provider)).toBe(500 + DEFAULT_TRANSACTION_VALIDITY_EPOCHS);
  });

  it("honours an explicit lead", async () => {
    const provider = fakeProvider({ getCurrentEpoch: async () => 500 });
    expect(await resolveMaxEpoch(provider, 3)).toBe(503);
  });

  it("rejects a lead beyond the network's maximum validity window", async () => {
    const provider = fakeProvider({ getCurrentEpoch: async () => 500 });
    await expect(resolveMaxEpoch(provider, MAX_TRANSACTION_VALIDITY_EPOCHS + 1)).rejects.toThrow(
      /exceeds the network's maximum validity window/,
    );
  });

  it("rejects a non-positive lead", async () => {
    const provider = fakeProvider({ getCurrentEpoch: async () => 500 });
    await expect(resolveMaxEpoch(provider, 0)).rejects.toThrow(/positive integer/);
  });
});

describe("TransactionBuilder component rules instructions", () => {
  it("emits SetComponentAccessRules for the component address", () => {
    const accessRules = { method_access: { withdraw: "DenyAll" as const }, default: "AllowAll" as const };
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .setComponentAccessRules(TEST_ACCOUNT_ADDRESS, accessRules)
      .buildUnsignedTransaction();
    expect(tx.instructions).toEqual([
      { SetComponentAccessRules: { component: { Address: TEST_ACCOUNT_ADDRESS }, access_rules: accessRules } },
    ]);
  });

  it("emits SetComponentOwnerRule for the component address", () => {
    const tx = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .setComponentOwnerRule(TEST_ACCOUNT_ADDRESS, { ByPublicKey: OWNER_PUBLIC_KEY })
      .buildUnsignedTransaction();
    expect(tx.instructions).toEqual([
      {
        SetComponentOwnerRule: {
          component: { Address: TEST_ACCOUNT_ADDRESS },
          owner_rule: { ByPublicKey: OWNER_PUBLIC_KEY },
        },
      },
    ]);
  });
});
