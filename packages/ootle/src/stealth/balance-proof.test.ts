//   Copyright 2026 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import { describe, expect, it } from "vitest";
import { CryptoBridgeError } from "../errors";
import { statementJsonFor } from "./balance-proof";
import { StealthInputsStatement, StealthOutputsStatement } from "./statements";

describe("statementJsonFor", () => {
  it("rejects empty or whitespace-only outputs statementJson with CryptoBridgeError", () => {
    const emptyOutputs = new StealthOutputsStatement("");
    const blankOutputs = new StealthOutputsStatement("   \n\t ");
    expect(() => statementJsonFor(emptyOutputs)).toThrow(CryptoBridgeError);
    expect(() => statementJsonFor(blankOutputs)).toThrow(CryptoBridgeError);
  });

  it("rejects empty or whitespace-only inputs statementJson with CryptoBridgeError", () => {
    const emptyInputs = new StealthInputsStatement([], 100n, "");
    const blankInputs = new StealthInputsStatement([], 100n, "  ");
    expect(() => statementJsonFor(emptyInputs)).toThrow(CryptoBridgeError);
    expect(() => statementJsonFor(blankInputs)).toThrow(CryptoBridgeError);
  });

  it("returns canonical JSON for revealed-only inputs statement without WASM bytes", () => {
    const revealedOnly = new StealthInputsStatement([], 500n);
    expect(statementJsonFor(revealedOnly)).toBe(JSON.stringify(revealedOnly.toJSON()));
  });

  it("preserves non-empty WASM statementJson verbatim", () => {
    const raw = '{"outputs":[],"revealed_output_amount":0,"agg_range_proof":""}';
    const outputs = new StealthOutputsStatement(raw);
    expect(statementJsonFor(outputs)).toBe(raw);
  });
});
