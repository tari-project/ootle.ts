//   Copyright 2026 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import type { IndexerGetTransactionResultResponse } from "@tari-project/ootle-ts-bindings";
import type { PendingTransaction } from "@tari-project/ootle-indexer";
import { describe, expect, test, vi } from "vitest";
import { firstNewSubstate, wait } from "./wait.ts";

describe("wait / firstNewSubstate", () => {
  test("firstNewSubstate returns null for Pending or malformed result shapes", () => {
    expect(firstNewSubstate({ result: "Pending" }, "utxo_")).toBeNull();
    expect(firstNewSubstate({ result: null } as unknown as IndexerGetTransactionResultResponse, "utxo_")).toBeNull();
    expect(
      firstNewSubstate(
        { result: { Finalized: { execution_result: null } } } as unknown as IndexerGetTransactionResultResponse,
        "utxo_",
      ),
    ).toBeNull();
  });

  test("wait formats bigint fields in debug receipts without throwing TypeError", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const pending = {
        watch: vi.fn().mockRejectedValue(new Error("rejected")),
        getReceipt: vi.fn().mockResolvedValue({ fee: 500n, nested: { amount: 1_000_000n } }),
      } as unknown as PendingTransaction;

      await expect(wait("transfer", pending)).rejects.toThrow(/transfer: rejected[\s\S]*"fee": "500"/);
    } finally {
      logSpy.mockRestore();
    }
  });
});
