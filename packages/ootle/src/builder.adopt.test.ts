//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

// Tests for `TransactionBuilder.withUnsignedTransaction` — the "adopt an existing
// transaction and keep building" path.
//
// Two invariants are pinned here, both of which the adopt path used to break while
// `buildUnsignedTransaction` upheld them a few lines away:
//
//  1. COPY-ON-ADOPT. The builder must not alias the caller's arrays. The documented
//     manual co-signing flow ships `JSON.stringify(unsigned)` across a process
//     boundary; if a later builder call mutates the object the caller already
//     serialized or signed, the two sides disagree and submission fails with the
//     opaque engine error "Transaction has one or more invalid signature(s)".
//
//  2. NON-COLLIDING WORKSPACE SLOTS. Workspace ids are positional slots in the
//     engine's workspace, not names. Adopting a transaction whose instructions
//     already occupy slots and then restarting allocation at 0 hands out a live
//     slot again: the second write clobbers it, and the pre-existing instruction
//     reading that slot silently consumes the wrong bucket.
//
// Slot accounting mirrors the Rust builder (`crates/transaction/src/builder`):
// `Instruction::allocated_workspace_id` defines which instructions claim a slot, and
// the fee instructions form a SEPARATE scope from the main ones — the engine drops the
// whole workspace between the two runs, so their slot numbering is independent.

import { describe, expect, it } from "vitest";
import type { Instruction, UnsignedTransactionV1 } from "@tari-project/ootle-ts-bindings";
import { TransactionBuilder } from "./builder";
import { FaucetInvokeBuilder } from "./builtin-templates";
import { TEST_ACCOUNT_ADDRESS, TEST_MAX_EPOCH, TEST_NETWORK, XTR_FAUCET_COMPONENT_ADDRESS } from "./test/fixtures";

const TEMPLATE_ADDRESS = "template_" + "ab".repeat(32);

/**
 * Every workspace slot ALLOCATED by `instructions`, in order.
 *
 * Deliberately re-implements `Instruction::allocated_workspace_id` rather than importing
 * the builder's copy, so a change to the production helper cannot silently agree with
 * itself here.
 */
function writtenSlots(instructions: Instruction[]): number[] {
  const slots: number[] = [];
  for (const instruction of instructions) {
    if (typeof instruction !== "object" || instruction === null) continue;
    if ("PutLastInstructionOutputOnWorkspace" in instruction) {
      slots.push(instruction.PutLastInstructionOutputOnWorkspace.key);
    } else if ("TakeFromBucket" in instruction) {
      slots.push(instruction.TakeFromBucket.output_bucket);
    } else if ("AllocateAddress" in instruction) {
      slots.push(instruction.AllocateAddress.workspace_id);
    }
  }
  return slots;
}

describe("withUnsignedTransaction — copy on adopt", () => {
  it("does not mutate the adopted transaction's instructions", () => {
    const adopted = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .callFunction({ templateAddress: TEMPLATE_ADDRESS, functionName: "new" }, [])
      .buildUnsignedTransaction();
    const before = [...adopted.instructions];

    TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).withUnsignedTransaction(adopted).dropAllProofsInWorkspace();

    expect(adopted.instructions).toEqual(before);
  });

  it("does not mutate the adopted transaction's blobs", () => {
    const adopted = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).buildUnsignedTransaction();
    expect(adopted.blobs).toEqual([]);

    TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).withUnsignedTransaction(adopted).publishTemplate("QUJD");

    expect(adopted.blobs).toEqual([]);
  });

  it("does not mutate the adopted transaction's fee_instructions", () => {
    const adopted = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).buildUnsignedTransaction();
    const before = [...adopted.fee_instructions];

    TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .withUnsignedTransaction(adopted)
      .feeTransactionPayFromComponent(TEST_ACCOUNT_ADDRESS, 1_000n);

    expect(adopted.fee_instructions).toEqual(before);
  });

  it("does not mutate the adopted transaction's inputs", () => {
    const adopted = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).buildUnsignedTransaction();
    const before = [...adopted.inputs];

    TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .withUnsignedTransaction(adopted)
      .withInputs([{ substate_id: TEST_ACCOUNT_ADDRESS, version: null }]);

    expect(adopted.inputs).toEqual(before);
  });

  it("does not mutate the adopted transaction's input objects when withFeeInstructionsBuilder merges a substate", () => {
    const adopted = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .addInput({ substate_id: TEST_ACCOUNT_ADDRESS, version: null, is_write: false })
      .buildUnsignedTransaction();

    const out = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .withUnsignedTransaction(adopted)
      .withFeeInstructionsBuilder((b) => b.addInput({ substate_id: TEST_ACCOUNT_ADDRESS, version: 3, is_write: true }))
      .buildUnsignedTransaction();

    expect(out.inputs).toEqual([{ substate_id: TEST_ACCOUNT_ADDRESS, version: 3, is_write: true }]);
    expect(adopted.inputs).toEqual([{ substate_id: TEST_ACCOUNT_ADDRESS, version: null, is_write: false }]);
  });

  it("copies adopted input objects and merges duplicate substate_id entries on adopt", () => {
    const inputObj = { substate_id: TEST_ACCOUNT_ADDRESS, version: null as number | null, is_write: false };
    const adopted: UnsignedTransactionV1 = {
      ...TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).buildUnsignedTransaction(),
      inputs: [inputObj, { substate_id: TEST_ACCOUNT_ADDRESS, version: 4, is_write: true }],
    };

    const builder = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).withUnsignedTransaction(adopted);
    inputObj.version = 99;

    expect(builder.buildUnsignedTransaction().inputs).toEqual([
      { substate_id: TEST_ACCOUNT_ADDRESS, version: 4, is_write: true },
    ]);
  });

  it("rejects conflicting explicit input versions in an adopted transaction without altering builder state", () => {
    const builder = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .callFunction({ templateAddress: TEMPLATE_ADDRESS, functionName: "new" }, [])
      .saveVar("kept");
    const conflicting: UnsignedTransactionV1 = {
      ...TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).buildUnsignedTransaction(),
      inputs: [
        { substate_id: TEST_ACCOUNT_ADDRESS, version: 1, is_write: false },
        { substate_id: TEST_ACCOUNT_ADDRESS, version: 2, is_write: true },
      ],
    };

    expect(() => builder.withUnsignedTransaction(conflicting)).toThrow(/conflicting versions/);
    expect(builder.resolveWorkspaceOffsetId("kept")).toEqual({ id: 0, offset: null });
  });

  it("keeps a serialized snapshot of the adopted transaction valid (the co-signing flow)", () => {
    // The failure this guards: a co-signer serializes `adopted`, the local builder keeps
    // building, and the two sides now hash different transactions.
    const adopted = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .callFunction({ templateAddress: TEMPLATE_ADDRESS, functionName: "new" }, [])
      .buildUnsignedTransaction();
    const snapshot = JSON.stringify(adopted);

    TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .withUnsignedTransaction(adopted)
      .saveVar("bucket")
      .publishTemplate("QUJD")
      .buildUnsignedTransaction();

    expect(JSON.stringify(adopted)).toBe(snapshot);
  });
});

describe("withUnsignedTransaction — workspace slot allocation", () => {
  it("does not re-issue a workspace slot the adopted transaction already occupies", () => {
    // The faucet builder emits `PutLastInstructionOutputOnWorkspace { key: 0 }`.
    const adopted = new FaucetInvokeBuilder(TEST_NETWORK, TEST_MAX_EPOCH, XTR_FAUCET_COMPONENT_ADDRESS)
      .takeMaxFaucetFunds(TEST_ACCOUNT_ADDRESS)
      .build();
    expect(writtenSlots(adopted.instructions)).toEqual([0]);

    const out = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .withUnsignedTransaction(adopted)
      .callMethod({ componentAddress: TEST_ACCOUNT_ADDRESS, methodName: "noop" }, [])
      .saveVar("bucket")
      .buildUnsignedTransaction();

    const slots = writtenSlots(out.instructions);
    expect(new Set(slots).size, `duplicate workspace slots: ${slots.join(", ")}`).toBe(slots.length);
  });

  it("resumes allocation past the highest occupied slot in the MAIN scope", () => {
    // Slots 3 and 1 occupied out of order, so the seed has to come from the max rather
    // than from a count or from the last instruction.
    const adopted: UnsignedTransactionV1 = {
      ...TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).buildUnsignedTransaction(),
      instructions: [
        { PutLastInstructionOutputOnWorkspace: { key: 3 } },
        { PutLastInstructionOutputOnWorkspace: { key: 1 } },
      ],
    };

    const out = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .withUnsignedTransaction(adopted)
      .saveVar("next")
      .buildUnsignedTransaction();

    expect(writtenSlots(out.instructions)).toEqual([3, 1, 4]);
  });

  it("keeps the fee scope independent of the main scope", () => {
    // The engine drops the workspace between the fee run and the main run, so a slot
    // claimed by a fee instruction must NOT push the main counter along (and vice versa).
    // Rust models this as a separate fee-instruction builder with its own WorkspaceIds.
    const adopted: UnsignedTransactionV1 = {
      ...TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).buildUnsignedTransaction(),
      fee_instructions: [{ PutLastInstructionOutputOnWorkspace: { key: 5 } }],
      instructions: [],
    };

    const out = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .withUnsignedTransaction(adopted)
      .saveVar("next")
      .buildUnsignedTransaction();

    expect(writtenSlots(out.fee_instructions)).toEqual([5]);
    // Main scope is untouched by the fee slot: allocation still starts at 0.
    expect(writtenSlots(out.instructions)).toEqual([0]);
  });

  it("counts TakeFromBucket output_bucket as an allocation", () => {
    // The third allocator in Rust's `allocated_workspace_id`; `input_bucket` only reads.
    const adopted: UnsignedTransactionV1 = {
      ...TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).buildUnsignedTransaction(),
      instructions: [
        {
          TakeFromBucket: {
            input_bucket: { id: 0, offset: null },
            amount: "100",
            output_bucket: 4,
          },
        } as Instruction,
      ],
    };

    const out = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .withUnsignedTransaction(adopted)
      .saveVar("next")
      .buildUnsignedTransaction();

    expect(writtenSlots(out.instructions)).toEqual([4, 5]);
  });

  it("addInstruction accounts for a pre-built instruction's slot (as Rust's add_instruction does)", () => {
    // Not an adopt path: slots that arrive through the public escape hatches must be
    // accounted for too, or the next saveVar collides with them.
    const out = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .addInstruction({ PutLastInstructionOutputOnWorkspace: { key: 2 } })
      .saveVar("next")
      .buildUnsignedTransaction();

    expect(writtenSlots(out.instructions)).toEqual([2, 3]);
  });

  it("withInstructions accounts for pre-built slots too", () => {
    const out = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .withInstructions([
        { PutLastInstructionOutputOnWorkspace: { key: 0 } },
        { AllocateAddress: { allocatable_type: "Component", workspace_id: 7 } },
      ])
      .saveVar("next")
      .buildUnsignedTransaction();

    expect(writtenSlots(out.instructions)).toEqual([0, 7, 8]);
  });

  it("counts AllocateAddress workspace ids as occupied", () => {
    const adopted = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .allocateAddress("Component", "addr")
      .buildUnsignedTransaction();
    expect(writtenSlots(adopted.instructions)).toEqual([0]);

    const out = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .withUnsignedTransaction(adopted)
      .saveVar("bucket")
      .buildUnsignedTransaction();

    expect(writtenSlots(out.instructions)).toEqual([0, 1]);
  });

  it("still starts at 0 when the adopted transaction occupies no slots", () => {
    const adopted = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .callFunction({ templateAddress: TEMPLATE_ADDRESS, functionName: "new" }, [])
      .buildUnsignedTransaction();

    const out = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .withUnsignedTransaction(adopted)
      .saveVar("bucket")
      .buildUnsignedTransaction();

    expect(writtenSlots(out.instructions)).toEqual([0]);
  });

  it("still clears the name→id mapping, so adopted names are not resolvable", () => {
    // Unchanged behaviour: names are not recoverable from the wire form, only slots are.
    const builder = TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH)
      .callFunction({ templateAddress: TEMPLATE_ADDRESS, functionName: "new" }, [])
      .saveVar("a");
    builder.withUnsignedTransaction(TransactionBuilder.new(TEST_NETWORK, TEST_MAX_EPOCH).buildUnsignedTransaction());

    expect(() => builder.resolveWorkspaceOffsetId("a")).toThrow('No workspace variable named "a" has been defined');
  });
});
