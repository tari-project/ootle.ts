//   Copyright 2026 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import { describe, expect, it } from "vitest";
import type { FeeReceipt, FinalizeResult } from "@tari-project/ootle-ts-bindings";
import { InvalidArgumentError } from "../errors";
import { decodeExecuteResult } from "./decode";
import { FEE_ESTIMATE_ALLOWANCE, estimatedFee, feesCharged } from "./fees";
import { SERVED_ACCEPT_FEE_REJECT_REST_RESULT } from "../test/encoded";

function receipt(breakdown: Record<string, number | bigint>): Pick<FeeReceipt, "cost_breakdown"> {
  return { cost_breakdown: { breakdown } } as unknown as Pick<FeeReceipt, "cost_breakdown">;
}

function finalizeResult(
  breakdown: Record<string, number | bigint>,
  totalFeesRequired?: number | bigint | string | null,
): Pick<FinalizeResult, "fee_receipt"> & { total_fees_required?: number | bigint | string | null } {
  return {
    fee_receipt: receipt(breakdown) as FeeReceipt,
    ...(totalFeesRequired === undefined ? {} : { total_fees_required: totalFeesRequired }),
  };
}

describe("feesCharged", () => {
  it("sums the cost breakdown", () => {
    expect(feesCharged(receipt({ RuntimeCall: 14n, Storage: 90n, TemplateLoad: 450n }))).toBe(554n);
  });

  it("accepts the numbers a JSON-decoded receipt carries", () => {
    expect(feesCharged(receipt({ RuntimeCall: 14, Storage: 90 }))).toBe(104n);
  });

  it("is zero for an empty breakdown", () => {
    expect(feesCharged(receipt({}))).toBe(0n);
  });
});

describe("estimatedFee", () => {
  it("adds the allowance to the charge", () => {
    expect(estimatedFee(receipt({ RuntimeCall: 14n, Storage: 90n, TemplateLoad: 450n }))).toBe(
      554n + FEE_ESTIMATE_ALLOWANCE,
    );
  });

  it("matches the engine's allowance", () => {
    expect(FEE_ESTIMATE_ALLOWANCE).toBe(12n);
  });

  it("uses total_fees_required when a fee-only FinalizeResult re-derived a lower receipt breakdown", () => {
    // When only the fee intent commits (AcceptFeeRejectRest), fee_receipt is re-derived over the
    // fee checkpoint alone while total_fees_required records the full transaction price.
    const finalize = finalizeResult({ RuntimeCall: 120, Storage: 80 }, 1_250n);
    expect(feesCharged(finalize)).toBe(1_250n);
    expect(estimatedFee(finalize)).toBe(1_250n + FEE_ESTIMATE_ALLOWANCE);
  });

  it("falls back to the receipt breakdown when total_fees_required is zero or absent", () => {
    expect(feesCharged(finalizeResult({ RuntimeCall: 300, Storage: 200 }, 0))).toBe(500n);
    expect(estimatedFee(finalizeResult({ RuntimeCall: 300, Storage: 200 }))).toBe(500n + FEE_ESTIMATE_ALLOWANCE);
  });

  it("prices a real CBOR-decoded AcceptFeeRejectRest ExecuteResult losslessly above 2^53", () => {
    const decoded = decodeExecuteResult(SERVED_ACCEPT_FEE_REJECT_REST_RESULT);
    // The fixture carries Storage = 9007199254740999 (2^53 + 7, odd — plain JSON.parse rounds it
    // to 9007199254741000) + Initial = 1000 => 9007199254741999, and total_fees_required = 9007199254741999.
    expect(feesCharged(decoded.finalize.fee_receipt)).toBe(9007199254741999n);
    expect(feesCharged(decoded.finalize)).toBe(9007199254741999n);
    expect(estimatedFee(decoded.finalize)).toBe(9007199254741999n + FEE_ESTIMATE_ALLOWANCE);
  });

  it("rejects negative or non-integer breakdown entries with InvalidArgumentError", () => {
    expect(() => feesCharged(receipt({ RuntimeCall: -1 }))).toThrow(InvalidArgumentError);
    expect(() => feesCharged(receipt({ RuntimeCall: 1.5 }))).toThrow(InvalidArgumentError);
  });
});
