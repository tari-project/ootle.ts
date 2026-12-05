//   Copyright 2026 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import type { FeeReceipt, FinalizeResult } from "@tari-project/ootle-ts-bindings";
import { InvalidArgumentError } from "../errors";

/**
 * µTari a dry-run fee estimate carries on top of what the dry run was charged.
 *
 * Mirrors `tari_engine_types::fees::FEE_ESTIMATE_ALLOWANCE`: the most a real run of the same
 * transaction can cost over its dry run when built at a different fee.
 */
export const FEE_ESTIMATE_ALLOWANCE = 12n;

type ReceiptFeeSource = Pick<FeeReceipt, "cost_breakdown">;
type FinalizeFeeSource = Pick<FinalizeResult, "fee_receipt"> & {
  total_fees_required?: bigint | number | string | null;
};

function toFeeAmount(value: bigint | number | string, label: string): bigint {
  if (typeof value === "bigint") {
    if (value < 0n) {
      throw new InvalidArgumentError(`${label} must be non-negative, got ${value}`);
    }
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new InvalidArgumentError(`${label} must be a non-negative safe integer, got ${value}`);
    }
    return BigInt(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    return BigInt(value);
  }
  throw new InvalidArgumentError(`${label} must be a non-negative integer, got ${String(value)}`);
}

function receiptFeesCharged(receipt: ReceiptFeeSource): bigint {
  let total = 0n;
  for (const [source, value] of Object.entries(receipt.cost_breakdown.breakdown)) {
    // Receipts decoded from JSON carry numbers despite the bindings' `bigint` type.
    if (value !== undefined) {
      total += toFeeAmount(value as bigint | number | string, `cost_breakdown.${source}`);
    }
  }
  return total;
}

/**
 * The fee a receipt or finalized result was priced at (µTari), matching
 * `FeeReceipt::total_fees_charged` and `FinalizeResult::charged_fees` in `tari_engine_types`.
 *
 * When passed a `FinalizeResult` whose main intent aborted after the fee checkpoint
 * (`AcceptFeeRejectRest`), `fee_receipt` is re-derived over the fee checkpoint alone while
 * `total_fees_required` preserves the full transaction charge; taking their maximum avoids
 * underpricing a resubmission while falling back cleanly when `total_fees_required` is zero.
 *
 * For a dry run this is what the run cost, not a fee to submit at: use {@link estimatedFee} for that.
 */
export function feesCharged(source: ReceiptFeeSource | FinalizeFeeSource): bigint {
  if ("fee_receipt" in source) {
    const receiptTotal = receiptFeesCharged(source.fee_receipt);
    const required =
      source.total_fees_required !== undefined && source.total_fees_required !== null
        ? toFeeAmount(source.total_fees_required, "total_fees_required")
        : 0n;
    return required > receiptTotal ? required : receiptTotal;
  }
  return receiptFeesCharged(source);
}

/**
 * The fee (µTari) to submit a dry-run transaction at: {@link feesCharged} plus
 * {@link FEE_ESTIMATE_ALLOWANCE}, matching `FeeReceipt::required_fees` and
 * `FinalizeResult::required_fees` in `tari_engine_types`.
 *
 * The fee is itself an input to what a transaction is charged, so the real run of a transaction
 * built at a different fee than its dry run meters slightly differently; the allowance covers that
 * drift. It does not cover a different transaction: re-estimate after changing the inputs or
 * outputs.
 */
export function estimatedFee(source: ReceiptFeeSource | FinalizeFeeSource): bigint {
  return feesCharged(source) + FEE_ESTIMATE_ALLOWANCE;
}
