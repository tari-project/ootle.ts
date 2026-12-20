//   Copyright 2026 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import type { Instruction } from "@tari-project/ootle-ts-bindings";
import { describe, expect, it } from "vitest";
import { InvalidArgumentError } from "../errors";
import { isStealthTransferInstruction, statementAsWire, stealthTransferInstruction } from "./instruction";
import type { StealthTransferStatement } from "./statements";

const RESOURCE = `resource_${"a".repeat(64)}`;

function stubStatement(compactJson: string): StealthTransferStatement {
  return { toCompactJson: () => compactJson } as unknown as StealthTransferStatement;
}

describe("stealth instruction guards", () => {
  it("isStealthTransferInstruction rejects null, primitive, and array StealthTransfer payloads", () => {
    expect(isStealthTransferInstruction({ StealthTransfer: null } as unknown as Instruction)).toBe(false);
    expect(isStealthTransferInstruction({ StealthTransfer: "bad" } as unknown as Instruction)).toBe(false);
    expect(isStealthTransferInstruction({ StealthTransfer: [] } as unknown as Instruction)).toBe(false);
    expect(
      isStealthTransferInstruction({
        StealthTransfer: { resource_address_ref: { Address: RESOURCE }, statement: {}, revealed_input_bucket: null },
      } as unknown as Instruction),
    ).toBe(true);
  });

  it("stealthTransferInstruction rejects blank resourceAddress and blank revealedInputBucket", () => {
    const resolve = () => ({ id: 0, offset: null });
    expect(() =>
      stealthTransferInstruction(
        { resourceAddress: "   ", revealedInputBucket: null, statement: stubStatement("{}") },
        resolve,
      ),
    ).toThrow(InvalidArgumentError);
    expect(() =>
      stealthTransferInstruction(
        { resourceAddress: RESOURCE, revealedInputBucket: "  ", statement: stubStatement("{}") },
        resolve,
      ),
    ).toThrow(InvalidArgumentError);
  });

  it("statementAsWire rejects empty compact JSON", () => {
    expect(() => statementAsWire(stubStatement(""))).toThrow(InvalidArgumentError);
    expect(() => statementAsWire(stubStatement("   "))).toThrow(InvalidArgumentError);
  });
});
