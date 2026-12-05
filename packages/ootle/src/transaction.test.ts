//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

// Pure-logic coverage for `transaction.ts`: `classifyOutcome`, `resolveTransaction`,
// and `watchTransaction`. WASM-backed sign/seal flow lives in
// `transaction.flow.wasm.test.ts` so this file can run with `pollIntervalMs: 1`
// (real timers) and stay fast — no `vi.useFakeTimers()` machinery to coordinate.

import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  IndexerGetTransactionResultResponse,
  IndexerTransactionFinalizedResult,
  InputDeclaration,
} from "@tari-project/ootle-ts-bindings";
import {
  buildTransactionSignature,
  classifyOutcome,
  resolveTransaction,
  serializeUnsignedTx,
  signResolvedTransaction,
  watchTransaction,
} from "./transaction";
import { fromHexStr } from "./helpers";
import {
  InvalidArgumentError,
  OperationCancelledError,
  SignerError,
  TransactionRejectedError,
  TransactionTimeoutError,
} from "./errors";
import { RAW_JSON_FRAGMENT } from "./stealth/instruction";
import { fakeProvider } from "./test/fake-provider";
import { finalized, trivialUnsignedTx } from "./test/tx-builders";
import { SERVED_ACCEPT_FEE_REJECT_REST_RESULT } from "./test/encoded";

/** Build a `Finalized` indexer response for the given final_decision + finalize.result shape. */
describe("classifyOutcome", () => {
  it("returns null when the result is still Pending", () => {
    expect(classifyOutcome("Pending")).toBeNull();
  });

  it("returns Commit when the final decision is Commit", () => {
    expect(classifyOutcome(finalized("Commit"))).toEqual({ outcome: "Commit" });
  });

  it("returns FeeIntentCommit when Commit coexists with an AcceptFeeRejectRest execution result", () => {
    const result = finalized("Commit", {
      executionFinalizeResult: { AcceptFeeRejectRest: [{}, { ExecutionFailure: "x" }] },
    });
    expect(classifyOutcome(result)).toEqual({
      outcome: "FeeIntentCommit",
      reason: JSON.stringify({ ExecutionFailure: "x" }),
    });
  });

  it("decodes a served CBOR AcceptFeeRejectRest execution result under Commit as FeeIntentCommit", () => {
    const result = finalized("Commit");
    if (result === "Pending" || !("Finalized" in result)) throw new Error("unreachable");
    result.Finalized.execution_result = SERVED_ACCEPT_FEE_REJECT_REST_RESULT;
    expect(classifyOutcome(result)?.outcome).toBe("FeeIntentCommit");
  });

  it("returns Reject with details when the result is Rejected", () => {
    expect(
      classifyOutcome({
        Rejected: { details: "invalid signature", rejected_time: "2026-01-01T00:00:00Z" },
      }),
    ).toEqual({ outcome: "Reject", reason: "invalid signature" });
  });

  it("returns Reject with abort_details as the reason when the final decision is Abort", () => {
    const result = classifyOutcome(
      finalized({ Abort: "ExecutionFailure" }, { abort_details: "instruction 0 panicked" }),
    );
    expect(result).toEqual({ outcome: "Reject", reason: "instruction 0 panicked" });
  });

  it("falls back to the stringified Abort reason when abort_details is missing", () => {
    const result = classifyOutcome(finalized({ Abort: "ExecutionFailure" }));
    expect(result).toEqual({ outcome: "Reject", reason: '"ExecutionFailure"' });
  });

  it("returns FeeIntentCommit when Abort coexists with an AcceptFeeRejectRest execution result", () => {
    // The non-obvious branch in classifyOutcome: Abort decision but the
    // finalize.result is AcceptFeeRejectRest, meaning fees were paid even though
    // the rest of the transaction was rejected.
    const result = classifyOutcome(
      finalized(
        { Abort: "ExecutionFailure" },
        {
          abort_details: "user-side revert",
          executionFinalizeResult: { AcceptFeeRejectRest: [{}, { ExecutionFailure: "x" }] },
        },
      ),
    );
    expect(result).toEqual({ outcome: "FeeIntentCommit", reason: "user-side revert" });
  });

  it("uses the decoded AcceptFeeRejectRest reason under Abort when abort_details is null", () => {
    const result = classifyOutcome(
      finalized(
        { Abort: "ExecutionFailure" },
        {
          abort_details: null,
          executionFinalizeResult: { AcceptFeeRejectRest: [{}, { ExecutionFailure: "x" }] },
        },
      ),
    );
    expect(result).toEqual({
      outcome: "FeeIntentCommit",
      reason: JSON.stringify({ ExecutionFailure: "x" }),
    });
  });

  it("decodes a served CBOR AcceptFeeRejectRest execution result as FeeIntentCommit", () => {
    const result = finalized({ Abort: "ExecutionFailure" }, { abort_details: "main intent failed" });
    if (result === "Pending" || !("Finalized" in result)) throw new Error("unreachable");
    result.Finalized.execution_result = SERVED_ACCEPT_FEE_REJECT_REST_RESULT;
    expect(classifyOutcome(result)).toEqual({ outcome: "FeeIntentCommit", reason: "main intent failed" });
  });

  it("returns Reject (not a TypeError) when Abort coexists with a null finalize.result", () => {
    // Off-spec indexer quirk mirroring the `final_decision === null` case: an Abort whose
    // `execution_result.finalize.result` is null. `typeof null === "object"`, so without the
    // null guard `"AcceptFeeRejectRest" in null` would throw a raw TypeError out of the SDK.
    const result = classifyOutcome(
      finalized({ Abort: "ExecutionFailure" }, { abort_details: "boom", executionFinalizeResult: null }),
    );
    expect(result).toEqual({ outcome: "Reject", reason: "boom" });
  });

  it("returns null (not-yet-final) when final_decision is an explicit null", () => {
    // Off-spec REST quirk: an explicit `null` final_decision must not throw a raw
    // TypeError on `"Abort" in null`; treat it as still-pending so callers keep polling.
    const result = {
      Finalized: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        final_decision: null as any,
        execution_result: null,
        execution_time: { secs: 0, nanos: 0 },
        finalized_time: "1970-01-01T00:00:00Z",
        abort_details: null,
      },
    } as unknown as IndexerTransactionFinalizedResult;
    expect(classifyOutcome(result)).toBeNull();
  });

  it("throws when the final_decision is an unexpected variant", () => {
    const malformed = {
      Finalized: {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        final_decision: { Unknown: "x" } as any,
        execution_result: null,
        execution_time: { secs: 0, nanos: 0 },
        finalized_time: "1970-01-01T00:00:00Z",
        abort_details: null,
      },
    } as unknown as IndexerTransactionFinalizedResult;
    expect(() => classifyOutcome(malformed)).toThrow(InvalidArgumentError);
    expect(() => classifyOutcome(malformed)).toThrow(/Unexpected final_decision variant/);
  });
});

describe("buildTransactionSignature", () => {
  const publicKey = new Uint8Array(32).fill(0x11);
  const signature = new Uint8Array(64).fill(0x33);

  it("returns the expected hex-encoded shape for a 32-byte key and a 64-byte signature", () => {
    const out = buildTransactionSignature(publicKey, signature);

    expect(out.public_key).toBe("11".repeat(32));
    expect(out.signature).toBe("33".repeat(64));
    expect(Array.from(fromHexStr(out.public_key))).toEqual(Array.from(publicKey));
    expect(Array.from(fromHexStr(out.signature))).toEqual(Array.from(signature));
  });

  it("throws InvalidArgumentError for a 31-byte publicKey", () => {
    expect(() => buildTransactionSignature(new Uint8Array(31), signature)).toThrow(InvalidArgumentError);
    expect(() => buildTransactionSignature(new Uint8Array(31), signature)).toThrow(
      /publicKey must be 32 bytes, got 31/,
    );
  });

  it("throws InvalidArgumentError for a 32-byte (Schnorr-sized) signature", () => {
    expect(() => buildTransactionSignature(publicKey, new Uint8Array(32))).toThrow(InvalidArgumentError);
    expect(() => buildTransactionSignature(publicKey, new Uint8Array(32))).toThrow(
      /sr25519 signature must be 64 bytes, got 32/,
    );
  });
});

describe("serializeUnsignedTx", () => {
  it("is byte-identical to JSON.stringify for a fragment-free transaction", () => {
    const tx = trivialUnsignedTx();
    expect(serializeUnsignedTx(tx)).toBe(JSON.stringify(tx));
  });

  it("splices a raw-JSON fragment verbatim, preserving a > 2^53 bare-number u64", () => {
    // u64 max exceeds Number.MAX_SAFE_INTEGER (2^53 - 1); a JSON.parse round-trip would
    // round it. The fragment must survive byte-for-byte through serialization.
    const bigU64 = "18446744073709551615";
    const fragment = `{"inputs_statement":{"revealed_amount":${bigU64}},"outputs_statement":{"outputs":[{"amount":${bigU64}}]}}`;
    const tx = trivialUnsignedTx();
    tx.instructions = [
      {
        StealthTransfer: {
          resource_address_ref: { Address: "resource_" + "a".repeat(64) },
          statement: { [RAW_JSON_FRAGMENT]: fragment } as never,
          revealed_input_bucket: null,
        },
      },
    ];

    const serialized = serializeUnsignedTx(tx);

    expect(serialized).toContain(`"statement":${fragment}`);
    expect(serialized).toContain(`"amount":${bigU64}`);
    // The carrier key never leaks into the output, and no placeholder remains.
    expect(serialized).not.toContain(RAW_JSON_FRAGMENT);
    expect(serialized).not.toContain("ootleRawJson");
    // Sanity: a naive JSON.parse round-trip WOULD have corrupted the u64.
    expect(
      String(JSON.parse(serialized).instructions[0].StealthTransfer.statement.outputs_statement.outputs[0].amount),
    ).not.toBe(bigU64);
  });

  it("splices multiple raw-JSON fragments independently", () => {
    const fragA = `{"a":18446744073709551615}`;
    const fragB = `{"b":18446744073709551614}`;
    const tx = trivialUnsignedTx();
    const mk = (frag: string) => ({
      StealthTransfer: {
        resource_address_ref: { Address: "resource_" + "a".repeat(64) },
        statement: { [RAW_JSON_FRAGMENT]: frag } as never,
        revealed_input_bucket: null,
      },
    });
    tx.instructions = [mk(fragA), mk(fragB)];

    const serialized = serializeUnsignedTx(tx);

    expect(serialized).toContain(`"statement":${fragA}`);
    expect(serialized).toContain(`"statement":${fragB}`);
    expect(serialized).not.toContain("ootleRawJson");
  });

  it("splices a fragment containing `$`-substitution patterns byte-exact", () => {
    // `String.prototype.replace(pattern, string)` interprets `$$`, `$&`, `` $` ``, `$'`, and
    // `$1` in the replacement string. The splice must NOT apply those substitutions — the
    // fragment is verbatim signed bytes. (Not triggerable by today's hex/decimal statements,
    // but the splice sits on the signing path, so a silent corruption here is a bad bug.)
    const fragment = `{"m":"a$$b $& c $\` d $' e $1 f"}`;
    const tx = trivialUnsignedTx();
    tx.instructions = [
      {
        StealthTransfer: {
          resource_address_ref: { Address: "resource_" + "a".repeat(64) },
          statement: { [RAW_JSON_FRAGMENT]: fragment } as never,
          revealed_input_bucket: null,
        },
      },
    ];

    const serialized = serializeUnsignedTx(tx);

    expect(serialized).toContain(`"statement":${fragment}`);
    expect(serialized).not.toContain("ootleRawJson");
  });
});

describe("resolveTransaction", () => {
  it("delegates input resolution to the provider and returns a new tx with the resolved inputs", async () => {
    const resolved: InputDeclaration[] = [{ substate_id: "component_x", version: 7, is_write: true }];
    const resolveInputs = vi.fn().mockResolvedValue(resolved);
    const provider = fakeProvider({ resolveInputs });

    const tx = trivialUnsignedTx();
    tx.inputs = [{ substate_id: "component_x", version: null, is_write: true }];

    const out = await resolveTransaction(provider, tx);

    expect(resolveInputs).toHaveBeenCalledTimes(1);
    expect(resolveInputs).toHaveBeenCalledWith(tx.inputs);
    expect(out).toEqual({ ...tx, inputs: resolved });
  });
});

describe("watchTransaction", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("resolves with the final response after Pending → Pending → Commit", async () => {
    const responses: IndexerGetTransactionResultResponse[] = [
      { result: "Pending" },
      { result: "Pending" },
      { result: finalized("Commit") },
    ];
    let i = 0;
    const getTransactionResult = vi.fn(async () => responses[i++]);
    const provider = fakeProvider({ getTransactionResult });

    const out = await watchTransaction(provider, "tx_abc", { pollIntervalMs: 1, timeoutMs: 5_000 });

    expect(out).toBe(responses[2]);
    expect(getTransactionResult).toHaveBeenCalledTimes(3);
    expect(getTransactionResult).toHaveBeenLastCalledWith("tx_abc");
  });

  it("keeps polling when Finalized has a null final_decision until Commit arrives", async () => {
    const nullDecisionResponse: IndexerGetTransactionResultResponse = {
      result: {
        Finalized: {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          final_decision: null as any,
          execution_result: null,
          execution_time: { secs: 0, nanos: 0 },
          finalized_time: "1970-01-01T00:00:00Z",
          abort_details: null,
        },
      } as unknown as IndexerTransactionFinalizedResult,
    };
    const commitResponse: IndexerGetTransactionResultResponse = { result: finalized("Commit") };
    const responses = [nullDecisionResponse, commitResponse];
    let i = 0;
    const getTransactionResult = vi.fn(async () => responses[i++]);
    const provider = fakeProvider({ getTransactionResult });

    const out = await watchTransaction(provider, "tx_null_then_commit", { pollIntervalMs: 1, timeoutMs: 5_000 });

    expect(out).toBe(commitResponse);
    expect(getTransactionResult).toHaveBeenCalledTimes(2);
  });

  it("rejects with a Reject message when the transaction is finalized with Abort + execution Reject", async () => {
    const getTransactionResult = vi.fn(async () => ({
      result: finalized(
        { Abort: "ExecutionFailure" },
        { abort_details: "boom", executionFinalizeResult: { Reject: { ExecutionFailure: "boom" } } },
      ),
    }));
    const provider = fakeProvider({ getTransactionResult });

    await expect(watchTransaction(provider, "tx_xyz", { pollIntervalMs: 1 })).rejects.toThrow(TransactionRejectedError);
    await expect(watchTransaction(provider, "tx_xyz", { pollIntervalMs: 1 })).rejects.toThrow(
      "Transaction tx_xyz was rejected: boom",
    );
  });

  it("rejects with a FeeIntentCommit-specific message when only fees were committed", async () => {
    const getTransactionResult = vi.fn(async () => ({
      result: finalized(
        { Abort: "ExecutionFailure" },
        {
          abort_details: "fee-only",
          executionFinalizeResult: { AcceptFeeRejectRest: [{}, { ExecutionFailure: "x" }] },
        },
      ),
    }));
    const provider = fakeProvider({ getTransactionResult });

    await expect(watchTransaction(provider, "tx_fee", { pollIntervalMs: 1 })).rejects.toThrow(TransactionRejectedError);
    await expect(watchTransaction(provider, "tx_fee", { pollIntervalMs: 1 })).rejects.toThrow(
      "Transaction tx_fee only committed fees (execution aborted): fee-only",
    );
  });

  it("rejects immediately with TransactionRejectedError when result is Rejected", async () => {
    const getTransactionResult = vi.fn(async () => ({
      result: { Rejected: { details: "mempool rejected", rejected_time: "2026-01-01T00:00:00Z" } },
    }));
    const provider = fakeProvider({ getTransactionResult });

    await expect(watchTransaction(provider, "tx_rej", { pollIntervalMs: 1, timeoutMs: 5_000 })).rejects.toThrow(
      TransactionRejectedError,
    );
    await expect(watchTransaction(provider, "tx_rej", { pollIntervalMs: 1, timeoutMs: 5_000 })).rejects.toThrow(
      "Transaction tx_rej was rejected: mempool rejected",
    );
    expect(getTransactionResult).toHaveBeenCalledTimes(2);
  });

  it("rejects with a timeout message when the result stays Pending past the deadline", async () => {
    const getTransactionResult = vi.fn(async () => ({ result: "Pending" as const }));
    const provider = fakeProvider({ getTransactionResult });

    await expect(watchTransaction(provider, "tx_slow", { pollIntervalMs: 1, timeoutMs: 20 })).rejects.toThrow(
      TransactionTimeoutError,
    );
    await expect(watchTransaction(provider, "tx_slow", { pollIntervalMs: 1, timeoutMs: 20 })).rejects.toThrow(
      /Transaction tx_slow did not finalize within 20ms/,
    );
  });

  it("clamps sleep to remaining deadline instead of oversleeping pollIntervalMs", async () => {
    const getTransactionResult = vi.fn(async () => ({ result: "Pending" as const }));
    const provider = fakeProvider({ getTransactionResult });

    const start = Date.now();
    await expect(watchTransaction(provider, "tx_clamp", { pollIntervalMs: 5_000, timeoutMs: 25 })).rejects.toThrow(
      TransactionTimeoutError,
    );
    expect(Date.now() - start).toBeLessThan(500);
  });

  it("validates pollIntervalMs and timeoutMs instead of hanging on NaN or negative values", async () => {
    const provider = fakeProvider({ getTransactionResult: vi.fn(async () => ({ result: "Pending" as const })) });

    await expect(watchTransaction(provider, "tx_nan", { timeoutMs: Number.NaN })).rejects.toThrow(InvalidArgumentError);
    await expect(watchTransaction(provider, "tx_neg_timeout", { timeoutMs: -1 })).rejects.toThrow(InvalidArgumentError);
    await expect(watchTransaction(provider, "tx_zero_poll", { pollIntervalMs: 0 })).rejects.toThrow(
      InvalidArgumentError,
    );
    await expect(watchTransaction(provider, "tx_nan_poll", { pollIntervalMs: Number.NaN })).rejects.toThrow(
      InvalidArgumentError,
    );
  });

  it("cancels immediately with OperationCancelledError when AbortSignal fires", async () => {
    const getTransactionResult = vi.fn(async () => ({ result: "Pending" as const }));
    const provider = fakeProvider({ getTransactionResult });

    const preAborted = new AbortController();
    preAborted.abort("stop");
    await expect(
      watchTransaction(provider, "tx_pre_abort", { pollIntervalMs: 50, timeoutMs: 5_000, signal: preAborted.signal }),
    ).rejects.toThrow(OperationCancelledError);
    expect(getTransactionResult).not.toHaveBeenCalled();

    const inFlight = new AbortController();
    setTimeout(() => inFlight.abort("user cancelled"), 15);
    const start = Date.now();
    await expect(
      watchTransaction(provider, "tx_mid_abort", { pollIntervalMs: 5_000, timeoutMs: 5_000, signal: inFlight.signal }),
    ).rejects.toThrow(OperationCancelledError);
    expect(Date.now() - start).toBeLessThan(500);
  });

  it("splices raw-JSON fragments without colliding when user instruction text mentions the placeholder prefix", () => {
    const frag = '{"ok":1}';
    const tx = trivialUnsignedTx();
    tx.instructions = [
      {
        CallFunction: {
          address: "ab".repeat(32),
          function: "__ootleRawJson:0__",
          args: [],
        },
      },
      {
        StealthTransfer: {
          resource_address_ref: { Address: "resource_" + "a".repeat(64) },
          statement: { [RAW_JSON_FRAGMENT]: frag } as never,
          revealed_input_bucket: null,
        },
      },
    ];

    const serialized = serializeUnsignedTx(tx);
    expect(serialized).toContain('"function":"__ootleRawJson:0__"');
    expect(serialized).toContain(`"statement":${frag}`);
  });

  it("wraps malformed signature hex/lengths from custom Signers in SignerError before WASM sealing", async () => {
    const pubKey = new Uint8Array(32).fill(0x22);
    const badSigner = {
      getAddress: async () => "component_" + "22".repeat(32),
      getPublicKey: async () => pubKey,
      signTransaction: async () => [{ public_key: "22".repeat(32), signature: "aa".repeat(32) }],
    };
    const sealKp = { secret_key: new Uint8Array(32).fill(1), public_key: new Uint8Array(32).fill(2) };
    await expect(signResolvedTransaction([badSigner], trivialUnsignedTx(), sealKp)).rejects.toThrow(SignerError);
  });
});
