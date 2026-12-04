//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

// Unit tests for `TransactionWatcher` and `PendingTransaction`. SSE plumbing is
// faked by mocking `openEventStream` (the only `./event-stream` consumer in
// `tx-watcher.ts`); the fake yields events from a queue the test owns so each
// case can drive the stream timing precisely. `client.getTransactionResult` is
// stubbed as a plain `vi.fn()` — `PendingTransaction` is the only place the
// `IndexerClient` shape is consumed and only the one method is called.

import type { IndexerClient } from "@tari-project/indexer-client";
import type {
  IndexerGetTransactionResultResponse,
  IndexerTransactionFinalizedResult,
} from "@tari-project/ootle-ts-bindings";
import type { CommitOutcome } from "@tari-project/ootle";
import {
  IndexerClientError,
  InvalidArgumentError,
  OperationCancelledError,
  TransactionRejectedError,
  TransactionTimeoutError,
} from "@tari-project/ootle";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A pushable async iterable backing the `openEventStream` mock. Each test gets
 * a fresh queue; `push()` yields the next event, `close()` ends the stream.
 */
interface EventQueue {
  push: (event: { type: string; data: unknown }) => void;
  close: () => void;
}

let activeQueue: EventQueue | null = null;
let lastOpenedUrl: string | null = null;

/** The mocked event stream installs `activeQueue` on its first await; this asserts it is present. */
function requireQueue(): EventQueue {
  if (!activeQueue) {
    throw new Error("activeQueue was not installed — call flushQueueInstall() first");
  }
  return activeQueue;
}

vi.mock("./event-stream", () => ({
  openEventStream: async function* (url: string, signal: AbortSignal) {
    lastOpenedUrl = url;
    // Per-test event queue: tests grab `activeQueue` to push events.
    const pending: { type: string; data: unknown }[] = [];
    let resolveNext: (() => void) | null = null;
    let closed = false;

    activeQueue = {
      push: (event) => {
        pending.push(event);
        resolveNext?.();
        resolveNext = null;
      },
      close: () => {
        closed = true;
        resolveNext?.();
        resolveNext = null;
      },
    };

    while (!signal.aborted && !closed) {
      if (pending.length > 0) {
        const next = pending.shift();
        if (next !== undefined) {
          yield next;
        }
        continue;
      }
      await new Promise<void>((resolve) => {
        resolveNext = resolve;
        const onAbort = () => {
          resolveNext?.();
          resolveNext = null;
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
  },
}));

// Imported AFTER the mock is declared so the watcher picks up the stubbed module.
import { PendingTransaction, TransactionWatcher } from "./tx-watcher";

function commitEvent(txId: string): { type: string; data: unknown } {
  return {
    type: "TransactionFinalized",
    data: {
      transaction_id: txId,
      final_decision: "Commit",
    },
  };
}

function abortEvent(txId: string, reason: string): { type: string; data: unknown } {
  return {
    type: "TransactionFinalized",
    data: {
      transaction_id: txId,
      final_decision: { Abort: { ExecutionFailure: reason } },
      abort_details: reason,
    },
  };
}

/** Build a `Finalized` indexer response for the given final_decision + finalize.result shape. */
/**
 * A served CBOR `ExecuteResult` whose finalize result is `AcceptFeeRejectRest`, from tari-ootle v0.49.0
 * `crates/ootle_sdk_core/fixtures/parse_finalized_result/accept_fee_reject_rest.json`.
 */
const SERVED_ACCEPT_FEE_REJECT_REST_RESULT =
  "hYZYIFFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRUVFRgYSCAIHYgFggQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFYIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAa3N0ZC5kZXBvc2l02IGhZmFtb3VudGcxMDAwMDAwgYJxdHJhbnNmZXIgZXhlY3V0ZWSCAoCCAYKDgYKCAIHYgFggQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUGCggCBgoVYIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAggCAgqCCAYBBAIIAgIGB2IRYIENDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDQ0NDAIGCggKB2IRYIEJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCAYCCAIKCDIBybWFpbiBpbnRlbnQgZmFpbGVkhRsAIAAAAAAH0BsAIAAAAAAF3ACBooIAgBkD6IICgBsAIAAAAAAABwAbACAAAAAAA++iZHNlY3MBZW5hbm9zAAcAAA==";

function finalizedResult(
  decision: IndexerTransactionFinalizedResult extends infer T
    ? T extends { Finalized: { final_decision: infer D } }
      ? D
      : never
    : never,
  opts: {
    abort_details?: string | null;
    /** The CBOR-encoded `ExecuteResult`, as the indexer serves it. */
    executionResult?: string;
  } = {},
): IndexerGetTransactionResultResponse {
  return {
    result: {
      Finalized: {
        final_decision: decision,
        execution_result: opts.executionResult ?? null,
        execution_time: { secs: 0, nanos: 0 },
        finalized_time: "1970-01-01T00:00:00Z",
        abort_details: opts.abort_details ?? null,
      },
    } as IndexerTransactionFinalizedResult,
  };
}

function makeClient(getTransactionResult: ReturnType<typeof vi.fn>): IndexerClient {
  return { getTransactionResult } as unknown as IndexerClient;
}

/**
 * Microtask flush so the mocked `openEventStream` async generator runs up to
 * its first `await` and installs `activeQueue`. Two awaits suffice in practice.
 */
async function flushQueueInstall(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("TransactionWatcher SSE routing", () => {
  let watcher: TransactionWatcher;

  beforeEach(() => {
    activeQueue = null;
    watcher = new TransactionWatcher("http://localhost:18300");
    watcher.start();
  });

  afterEach(() => {
    watcher.stop();
    vi.useRealTimers();
  });

  it("fetches and checks the receipt on SSE Commit before resolving Commit", async () => {
    const getTransactionResult = vi.fn().mockResolvedValue(finalizedResult("Commit"));
    const client = makeClient(getTransactionResult);
    const pending = watcher.watch("tx_match", client, 60_000);

    await flushQueueInstall();
    requireQueue().push(commitEvent("tx_match"));

    const outcome = await pending.watch();
    expect(outcome).toEqual({ outcome: "Commit" });
    expect(getTransactionResult).toHaveBeenCalledWith("tx_match");
  });

  it("throws Reject on SSE Abort with a plain Reject receipt", async () => {
    const getTransactionResult = vi
      .fn()
      .mockResolvedValue(finalizedResult({ Abort: "ExecutionFailure" }, { abort_details: "fees exceeded" }));
    const client = makeClient(getTransactionResult);
    const pending = watcher.watch("tx_abort", client, 60_000);

    await flushQueueInstall();
    requireQueue().push(abortEvent("tx_abort", "fees exceeded"));

    await expect(pending.watch()).rejects.toThrow(/was rejected: fees exceeded/);
    expect(getTransactionResult).toHaveBeenCalledWith("tx_abort");
  });

  it("throws FeeIntentCommit on SSE Abort when receipt shows AcceptFeeRejectRest", async () => {
    const getTransactionResult = vi.fn().mockResolvedValue(
      finalizedResult(
        { Abort: "ExecutionFailure" },
        {
          abort_details: "user-side revert",
          executionResult: SERVED_ACCEPT_FEE_REJECT_REST_RESULT,
        },
      ),
    );
    const client = makeClient(getTransactionResult);
    const pending = watcher.watch("tx_fee", client, 60_000);

    await flushQueueInstall();
    requireQueue().push(abortEvent("tx_fee", "user-side revert"));

    await expect(pending.watch()).rejects.toThrow(/only committed fees \(execution aborted\): user-side revert/);
  });

  it("polls past Pending receipt on SSE Abort until finalized FeeIntentCommit arrives", async () => {
    const getTransactionResult = vi
      .fn()
      .mockResolvedValueOnce({ result: "Pending" })
      .mockResolvedValueOnce(
        finalizedResult(
          { Abort: "ExecutionFailure" },
          {
            abort_details: "user-side revert",
            executionResult: SERVED_ACCEPT_FEE_REJECT_REST_RESULT,
          },
        ),
      );
    const client = makeClient(getTransactionResult);
    const pending = watcher.watch("tx_abort_lag", client, 60_000);

    await flushQueueInstall();
    requireQueue().push(abortEvent("tx_abort_lag", "user-side revert"));

    const err = await pending.watch().catch((e) => e);
    expect(err).toBeInstanceOf(TransactionRejectedError);
    expect((err as TransactionRejectedError).reason).toBe("FeeIntentCommit: user-side revert");
    expect(getTransactionResult).toHaveBeenCalledTimes(2);
  });

  it("retries transient receipt-fetch errors on SSE Abort and classifies FeeIntentCommit", async () => {
    const getTransactionResult = vi
      .fn()
      .mockRejectedValueOnce(new Error("HTTP 503: temporary indexer outage"))
      .mockResolvedValueOnce(
        finalizedResult(
          { Abort: "ExecutionFailure" },
          {
            abort_details: "user-side revert",
            executionResult: SERVED_ACCEPT_FEE_REJECT_REST_RESULT,
          },
        ),
      );
    const client = makeClient(getTransactionResult);
    const pending = watcher.watch("tx_abort_retry", client, 60_000);

    await flushQueueInstall();
    requireQueue().push(abortEvent("tx_abort_retry", "user-side revert"));

    const err = await pending.watch().catch((e) => e);
    expect(err).toBeInstanceOf(TransactionRejectedError);
    expect((err as TransactionRejectedError).reason).toBe("FeeIntentCommit: user-side revert");
    expect(getTransactionResult).toHaveBeenCalledTimes(2);
  });

  it("falls back to SSE abort reason with cause when REST receipt fetch fails past deadline on SSE Abort", async () => {
    const outage = new Error("HTTP 502: bad gateway");
    const getTransactionResult = vi.fn().mockRejectedValue(outage);
    const client = makeClient(getTransactionResult);
    const pending = watcher.watch("tx_abort_outage", client, 5);

    await flushQueueInstall();
    requireQueue().push(abortEvent("tx_abort_outage", "consensus abort"));

    const err = await pending.watch().catch((e) => e);
    expect(err).toBeInstanceOf(TransactionRejectedError);
    expect((err as TransactionRejectedError).reason).toBe("consensus abort");
    expect((err as Error).cause).toBe(outage);
  });

  it("throws FeeIntentCommit on SSE Commit when receipt shows AcceptFeeRejectRest", async () => {
    const getTransactionResult = vi.fn().mockResolvedValue(
      finalizedResult("Commit", {
        executionResult: SERVED_ACCEPT_FEE_REJECT_REST_RESULT,
      }),
    );
    const client = makeClient(getTransactionResult);
    const pending = watcher.watch("tx_commit_fee", client, 60_000);

    await flushQueueInstall();
    requireQueue().push(commitEvent("tx_commit_fee"));

    const err = await pending.watch().catch((e) => e);
    expect(err).toBeInstanceOf(TransactionRejectedError);
    expect((err as TransactionRejectedError).message).toMatch(/only committed fees \(execution aborted\)/);
    expect((err as TransactionRejectedError).reason).toMatch(/^FeeIntentCommit: /);
    expect(getTransactionResult).toHaveBeenCalledWith("tx_commit_fee");
  });

  it("falls back to REST polling when SSE Commit arrives before the receipt is finalized", async () => {
    const getTransactionResult = vi
      .fn()
      .mockResolvedValueOnce({ result: "Pending" })
      .mockResolvedValueOnce(finalizedResult("Commit"));
    const client = makeClient(getTransactionResult);
    const pending = watcher.watch("tx_commit_lag", client, 60_000);

    await flushQueueInstall();
    requireQueue().push(commitEvent("tx_commit_lag"));

    const outcome = await pending.watch();
    expect(outcome).toEqual({ outcome: "Commit" });
    expect(getTransactionResult).toHaveBeenCalledTimes(2);
  });

  it("retries transient receipt-fetch errors on SSE Commit and resolves to Commit", async () => {
    const getTransactionResult = vi
      .fn()
      .mockRejectedValueOnce(new Error("HTTP 503: temporary indexer outage"))
      .mockResolvedValueOnce(finalizedResult("Commit"));
    const client = makeClient(getTransactionResult);
    const pending = watcher.watch("tx_commit_retry", client, 60_000);

    await flushQueueInstall();
    requireQueue().push(commitEvent("tx_commit_retry"));

    const outcome = await pending.watch();
    expect(outcome).toEqual({ outcome: "Commit" });
    expect(getTransactionResult).toHaveBeenCalledTimes(2);
  });

  it("falls back to REST polling when the SSE event lacks final_decision", async () => {
    // The indexer occasionally fires `TransactionFinalized` with a missing
    // `final_decision` (observed on LocalNet); the receipt is reliable.
    const getTransactionResult = vi.fn().mockResolvedValue(finalizedResult("Commit"));
    const client = makeClient(getTransactionResult);
    const pending = watcher.watch("tx_indet", client, 60_000);

    await flushQueueInstall();
    requireQueue().push({
      type: "TransactionFinalized",
      data: { transaction_id: "tx_indet" }, // no final_decision
    });

    const outcome = await pending.watch();
    expect(outcome).toEqual({ outcome: "Commit" });
    expect(getTransactionResult).toHaveBeenCalledWith("tx_indet");
  });

  it("ignores SSE events for an unrelated tx and resolves the matching watcher", async () => {
    const getTransactionResult = vi.fn().mockResolvedValue(finalizedResult("Commit"));
    const client = makeClient(getTransactionResult);
    const pendingMatch = watcher.watch("tx_match", client, 60_000);

    await flushQueueInstall();
    requireQueue().push(commitEvent("tx_other"));
    requireQueue().push(commitEvent("tx_match"));

    const outcome = await pendingMatch.watch();
    expect(outcome).toEqual({ outcome: "Commit" });
  });

  it("ignores null or non-object TransactionFinalized SSE payloads without crashing the loop", async () => {
    const getTransactionResult = vi.fn().mockResolvedValue(finalizedResult("Commit"));
    const client = makeClient(getTransactionResult);
    const pending = watcher.watch("tx_after_malformed", client, 60_000);

    await flushQueueInstall();
    requireQueue().push({ type: "TransactionFinalized", data: null });
    requireQueue().push({ type: "TransactionFinalized", data: "not-json" });
    requireQueue().push({ type: "TransactionFinalized", data: {} });
    requireQueue().push(commitEvent("tx_after_malformed"));

    const outcome = await pending.watch();
    expect(outcome).toEqual({ outcome: "Commit" });
  });

  it("resolves all concurrent watchers for the same txId and isolates per-handle cancel()", async () => {
    const client = makeClient(vi.fn().mockResolvedValue(finalizedResult("Commit")));
    const pending1 = watcher.watch("tx_shared", client, 60_000);
    const pending2 = watcher.watch("tx_shared", client, 60_000);
    const pendingCancelled = watcher.watch("tx_shared", client, 60_000);

    const p1 = pending1.watch();
    const p2 = pending2.watch();
    const pCancelled = pendingCancelled.watch().catch((err) => err);

    await flushQueueInstall();
    pendingCancelled.cancel();
    expect(await pCancelled).toBeInstanceOf(OperationCancelledError);

    requireQueue().push(commitEvent("tx_shared"));
    expect(await p1).toEqual({ outcome: "Commit" });
    expect(await p2).toEqual({ outcome: "Commit" });
  });
});

describe("PendingTransaction timeout", () => {
  let watcher: TransactionWatcher;

  beforeEach(() => {
    activeQueue = null;
    watcher = new TransactionWatcher("http://localhost:18300");
    watcher.start();
  });

  afterEach(() => {
    watcher.stop();
    vi.useRealTimers();
  });

  it("rejects with TransactionTimeoutError reporting timeoutMs + grace on the SSE-timeout path", async () => {
    // REST returns "Pending" forever, SSE never delivers — both miss the deadline. The
    // SSE-timeout path waits timeoutMs (5) + GRACE_MS (3000), so the message must report
    // 3005ms, not the bare configured 5ms (which would understate the real wait).
    const getTransactionResult = vi.fn().mockResolvedValue({ result: "Pending" });
    const client = makeClient(getTransactionResult);
    const pending = new PendingTransaction("tx_stuck", watcher, client, 5);

    const err = await pending.watch().catch((e) => e);
    expect(err).toBeInstanceOf(TransactionTimeoutError);
    expect((err as Error).message).toContain("within 3005ms");
    expect((err as Error).message).toContain("3000ms grace");
  });

  it("reports the bare timeoutMs (no grace) on the Indeterminate REST-fallback path", async () => {
    // An Indeterminate SSE event uses the start-anchored deadline (no grace), so its timeout
    // message must read the configured timeoutMs exactly — unlike the SSE-timeout path.
    vi.useFakeTimers();
    try {
      const getTransactionResult = vi.fn().mockResolvedValue({ result: "Pending" });
      const client = makeClient(getTransactionResult);
      const pending = new PendingTransaction("tx_indet_timeout", watcher, client, 5);
      const captured = pending.watch().catch((e) => e);

      await flushQueueInstall();
      requireQueue().push({
        type: "TransactionFinalized",
        data: { transaction_id: "tx_indet_timeout" }, // no final_decision → Indeterminate
      });

      await vi.advanceTimersByTimeAsync(600); // past the 5ms deadline (one inter-poll sleep)
      const err = await captured;
      expect(err).toBeInstanceOf(TransactionTimeoutError);
      expect((err as Error).message).toContain("within 5ms");
      expect((err as Error).message).not.toContain("grace");
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers via the grace window when the tx commits just after the SSE timeout (Point 5)", async () => {
    // SSE never delivers, so the watch hits the sse-timeout path (timeoutMs = 5ms).
    // REST returns Pending on the first poll and Commit on the next — within the
    // dedicated grace window — so the watch resolves to Commit, not a timeout.
    const getTransactionResult = vi
      .fn()
      .mockResolvedValueOnce({ result: "Pending" })
      .mockResolvedValue(finalizedResult("Commit"));
    const client = makeClient(getTransactionResult);
    const pending = new PendingTransaction("tx_late_commit", watcher, client, 5);

    const outcome = await pending.watch();
    expect(outcome).toEqual({ outcome: "Commit" });
    expect(getTransactionResult.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it("surfaces the underlying transport error as the timeout's cause (Point 11)", async () => {
    // A persistent 5xx-style failure throughout the poll window must NOT look like
    // "still pending": the resulting TransactionTimeoutError carries the real error.
    const transportError = new Error("HTTP 502: bad gateway");
    const getTransactionResult = vi.fn().mockRejectedValue(transportError);
    const client = makeClient(getTransactionResult);
    const pending = new PendingTransaction("tx_outage", watcher, client, 5);

    const err = await pending.watch().catch((e) => e);
    expect(err).toBeInstanceOf(TransactionTimeoutError);
    expect((err as Error).cause).toBe(transportError);
  });

  it("rejects with TransactionRejectedError via Indeterminate SSE fallback when REST returns Rejected", async () => {
    const getTransactionResult = vi.fn().mockResolvedValue({
      result: { Rejected: { details: "invalid epoch", rejected_time: "2026-01-01T00:00:00Z" } },
    });
    const client = makeClient(getTransactionResult);
    const pending = new PendingTransaction("tx_rest_rejected", watcher, client, 50);

    await flushQueueInstall();
    requireQueue().push({
      type: "TransactionFinalized",
      data: { transaction_id: "tx_rest_rejected" },
    });

    const err = await pending.watch().catch((e) => e);
    expect(err).toBeInstanceOf(TransactionRejectedError);
    expect((err as TransactionRejectedError).message).toMatch(/was rejected: invalid epoch/);
    expect((err as TransactionRejectedError).reason).toBe("invalid epoch");
    expect(getTransactionResult).toHaveBeenCalledTimes(1);
  });

  it("rejects with TransactionRejectedError on the SSE-silent grace-window path when REST returns Rejected", async () => {
    // The indexer emits no SSE event for mempool rejections (`Rejected`), so a real
    // watch waits `timeoutMs` and catches the rejection on the grace-window REST poll
    // rather than throwing TransactionTimeoutError.
    const getTransactionResult = vi.fn().mockResolvedValue({
      result: { Rejected: { details: "invalid epoch", rejected_time: "2026-01-01T00:00:00Z" } },
    });
    const client = makeClient(getTransactionResult);
    const pending = new PendingTransaction("tx_sse_silent_rejected", watcher, client, 5);

    const err = await pending.watch().catch((e) => e);
    expect(err).toBeInstanceOf(TransactionRejectedError);
    expect((err as TransactionRejectedError).message).toMatch(/was rejected: invalid epoch/);
    expect((err as TransactionRejectedError).reason).toBe("invalid epoch");
    expect(getTransactionResult).toHaveBeenCalledTimes(1);
  });

  it("clears a resolved transient error so it is not surfaced as the timeout's cause", async () => {
    // A transient glitch that later recovers (subsequent polls succeed but stay
    // pending) must NOT leave the stale error as the timeout's cause.
    const transportError = new Error("HTTP 502: bad gateway");
    const getTransactionResult = vi.fn().mockRejectedValueOnce(transportError).mockResolvedValue({ result: "Pending" });
    const client = makeClient(getTransactionResult);
    const pending = new PendingTransaction("tx_recovered", watcher, client, 5);

    const err = await pending.watch().catch((e) => e);
    expect(err).toBeInstanceOf(TransactionTimeoutError);
    expect((err as Error).cause).toBeUndefined();
  });

  it("treats a null final_decision in the REST receipt as not-final (Point 3)", async () => {
    // The off-spec `final_decision: null` quirk must keep polling, not throw a
    // TypeError; with no later verdict it ends in a plain timeout (no cause).
    const getTransactionResult = vi.fn().mockResolvedValue(
      finalizedResult(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        null as any,
      ),
    );
    const client = makeClient(getTransactionResult);
    const pending = new PendingTransaction("tx_null_decision", watcher, client, 5);

    const err = await pending.watch().catch((e) => e);
    expect(err).toBeInstanceOf(TransactionTimeoutError);
    expect((err as Error).cause).toBeUndefined();
  });

  it("watch() resolves to a CommitOutcome — only { outcome: 'Commit' } is assignable", async () => {
    const getTransactionResult = vi.fn().mockResolvedValue(finalizedResult("Commit"));
    const client = makeClient(getTransactionResult);
    const pending = new PendingTransaction("tx_type", watcher, client, 5);

    const outcome: CommitOutcome = await pending.watch();
    expect(outcome).toEqual({ outcome: "Commit" });
  });

  it("unregisters the waiter on timeout so a later stop() does not double-reject", async () => {
    const getTransactionResult = vi.fn().mockResolvedValue({ result: "Pending" });
    const client = makeClient(getTransactionResult);
    const pending = new PendingTransaction("tx_stuck", watcher, client, 5);

    const captured = pending.watch().catch((err) => err);
    const first = await captured;
    expect(first).toBeInstanceOf(TransactionTimeoutError);

    // After timeout the waiter must already be gone — stop() should be silent
    // (i.e. not flip the original error's identity by rejecting a still-parked promise).
    watcher.stop();
    expect(first).toBeInstanceOf(TransactionTimeoutError);
  });
});

describe("PendingTransaction.cancel()", () => {
  let watcher: TransactionWatcher;

  beforeEach(() => {
    activeQueue = null;
    watcher = new TransactionWatcher("http://localhost:18300");
    watcher.start();
  });

  afterEach(() => {
    watcher.stop();
    vi.useRealTimers();
  });

  it("rejects an in-flight watch with OperationCancelledError", async () => {
    const client = makeClient(vi.fn());
    const pending = new PendingTransaction("tx_cancel", watcher, client, 60_000);

    const captured = pending.watch().catch((err) => err);
    await flushQueueInstall();
    pending.cancel();

    const err = await captured;
    expect(err).toBeInstanceOf(OperationCancelledError);
  });

  it("rejects with OperationCancelledError when cancelled during the REST polling fallback", async () => {
    // An Indeterminate SSE event pushes the watch past the SSE race into
    // `restPollUntilFinal`; the REST call never settles, so the watch is parked
    // mid-poll when we cancel. Before the fix the polling promise wasn't raced
    // against cancellation, so `cancel()` was ignored and `watch()` hung until timeout.
    const getTransactionResult = vi.fn().mockReturnValue(new Promise<never>(() => {}));
    const client = makeClient(getTransactionResult);
    const pending = new PendingTransaction("tx_cancel_poll", watcher, client, 60_000);

    const captured = pending.watch().catch((err) => err);
    await flushQueueInstall();
    requireQueue().push({
      type: "TransactionFinalized",
      data: { transaction_id: "tx_cancel_poll" }, // no final_decision → Indeterminate → REST fallback
    });

    // Drain microtasks until the watch has left the SSE race and issued its first
    // poll — asserting this is what makes the test exercise the polling phase
    // specifically (the SSE race at line ~190 already handles cancellation).
    for (let i = 0; i < 20 && getTransactionResult.mock.calls.length === 0; i++) {
      await Promise.resolve();
    }
    expect(getTransactionResult).toHaveBeenCalledWith("tx_cancel_poll");

    pending.cancel();

    const err = await captured;
    expect(err).toBeInstanceOf(OperationCancelledError);
  });

  it("stops the REST poll loop on cancel() — no wasted indexer traffic afterwards", async () => {
    // An Indeterminate SSE event drives the watch into `restPollUntilFinal`, where REST
    // returns Pending forever. Before the fix, `cancel()` only stopped *waiting* for the
    // loop (the race) while the detached loop kept polling every interval until the deadline.
    vi.useFakeTimers();
    try {
      const getTransactionResult = vi.fn().mockResolvedValue({ result: "Pending" });
      const client = makeClient(getTransactionResult);
      const pending = new PendingTransaction("tx_cancel_stops_poll", watcher, client, 60_000);
      const captured = pending.watch().catch((err) => err);

      await flushQueueInstall();
      requireQueue().push({
        type: "TransactionFinalized",
        data: { transaction_id: "tx_cancel_stops_poll" }, // no final_decision → Indeterminate → REST fallback
      });

      // Drain microtasks until the loop has issued its FIRST poll and parked in the sleep.
      for (let i = 0; i < 50 && getTransactionResult.mock.calls.length === 0; i++) {
        await Promise.resolve();
      }
      expect(getTransactionResult).toHaveBeenCalledTimes(1);

      pending.cancel();
      expect(await captured).toBeInstanceOf(OperationCancelledError);

      // Advancing far past several 500ms poll intervals must produce NO further polls.
      await vi.advanceTimersByTimeAsync(500 * 5);
      expect(getTransactionResult).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("removes the waiter so a subsequent stop() does not also reject it", async () => {
    const client = makeClient(vi.fn());
    const pending = new PendingTransaction("tx_cancel_stop", watcher, client, 60_000);

    const captured = pending.watch().catch((err) => err);
    await flushQueueInstall();
    pending.cancel();
    const err = await captured;
    expect(err).toBeInstanceOf(OperationCancelledError);

    // stop() now broadcasts to the (empty) pending map. Nothing else should reject.
    watcher.stop();
    // No assertions on errors here beyond the initial — the test passes by not
    // throwing an unhandled rejection while tests teardown.
  });

  it("rejects with OperationCancelledError when cancelled during SSE Abort receipt fetch", async () => {
    const getTransactionResult = vi.fn().mockReturnValue(new Promise<never>(() => {}));
    const client = makeClient(getTransactionResult);
    const pending = new PendingTransaction("tx_cancel_abort_poll", watcher, client, 60_000);

    const captured = pending.watch().catch((err) => err);
    await flushQueueInstall();
    requireQueue().push(abortEvent("tx_cancel_abort_poll", "aborted"));

    for (let i = 0; i < 20 && getTransactionResult.mock.calls.length === 0; i++) {
      await Promise.resolve();
    }
    expect(getTransactionResult).toHaveBeenCalledWith("tx_cancel_abort_poll");

    pending.cancel();

    const err = await captured;
    expect(err).toBeInstanceOf(OperationCancelledError);
  });

  it("cancels all concurrent watch() calls on the same PendingTransaction handle", async () => {
    const getTransactionResult = vi
      .fn()
      .mockResolvedValueOnce(finalizedResult("Commit"))
      .mockReturnValueOnce(new Promise<never>(() => {}));
    const client = makeClient(getTransactionResult);
    const pending = new PendingTransaction("tx_same_handle", watcher, client, 60_000);

    const w1 = pending.watch();
    const w2 = pending.watch().catch((err) => err);
    await flushQueueInstall();

    // SSE event resolves both SSE waiters; w1 settles via REST while w2 stays parked in REST fetch.
    requireQueue().push(commitEvent("tx_same_handle"));
    expect(await w1).toEqual({ outcome: "Commit" });

    // w1's finally block must not wipe w2's cancellation handle.
    pending.cancel();
    expect(await w2).toBeInstanceOf(OperationCancelledError);

    // Concurrent watches parked in the SSE phase are all cancelled together too.
    const w3 = pending.watch().catch((err) => err);
    const w4 = pending.watch().catch((err) => err);
    await flushQueueInstall();
    pending.cancel();
    expect(await w3).toBeInstanceOf(OperationCancelledError);
    expect(await w4).toBeInstanceOf(OperationCancelledError);
    watcher.stop();
  });

  it("validates baseUrl, txId, and timeoutMs and handles > 32-bit timeoutMs without 1ms overflow", async () => {
    const client = makeClient(vi.fn().mockResolvedValue(finalizedResult("Commit")));

    expect(() => new TransactionWatcher("   ")).toThrow(InvalidArgumentError);
    expect(() => watcher.watch("   ", client, 1_000)).toThrow(InvalidArgumentError);
    expect(() => watcher.watch("tx_bad_timeout", client, 0)).toThrow(InvalidArgumentError);
    expect(() => watcher.watch("tx_bad_timeout", client, -10)).toThrow(InvalidArgumentError);
    expect(() => watcher.watch("tx_bad_timeout", client, Number.NaN)).toThrow(InvalidArgumentError);
    expect(() => watcher.watch("tx_bad_timeout", client, Number.POSITIVE_INFINITY)).toThrow(InvalidArgumentError);

    const slashWatcher = new TransactionWatcher("  http://localhost:18300///  ");
    slashWatcher.start();
    await flushQueueInstall();
    expect(lastOpenedUrl).toBe("http://localhost:18300/events");
    slashWatcher.stop();

    // A finite timeout exceeding 2^31 - 1 ms must not overflow setTimeout into firing in 1ms.
    vi.useFakeTimers();
    try {
      const getTransactionResult = vi.fn().mockResolvedValue({ result: "Pending" });
      const longPending = watcher.watch("tx_32bit_overflow", makeClient(getTransactionResult), 3_000_000_000);
      const promise = longPending.watch().catch((err) => err);
      await flushQueueInstall();

      await vi.advanceTimersByTimeAsync(5_000);
      expect(getTransactionResult).not.toHaveBeenCalled();

      longPending.cancel();
      expect(await promise).toBeInstanceOf(OperationCancelledError);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("TransactionWatcher.stop() — leaked-handle contract", () => {
  it("rejects parked waiters with IndexerClientError so leaks are loud", async () => {
    const watcher = new TransactionWatcher("http://localhost:18300");
    watcher.start();

    // Simulate a leak: register directly without going through PendingTransaction's
    // self-cleanup. In real misuse this would be a caller who awaited watch() and
    // then discarded the rejection without cleanup, or shared state across handles.
    const { promise: leaked } = watcher.register("tx_leaked");
    const captured = leaked.catch((err) => err);

    watcher.stop();
    const err = await captured;
    expect(err).toBeInstanceOf(IndexerClientError);
    expect((err as Error).message).toMatch(/TransactionWatcher stopped/);
  });
});

describe("TransactionWatcher concurrent waiters for the same txId", () => {
  it("resolves all concurrent watchers on a single TransactionFinalized event", async () => {
    const watcher = new TransactionWatcher("http://localhost:18300");
    watcher.start();
    const client = makeClient(vi.fn().mockResolvedValue(finalizedResult("Commit")));

    const first = watcher.watch("tx_shared", client, 60_000).watch();
    const second = watcher.watch("tx_shared", client, 60_000).watch();
    await flushQueueInstall();

    requireQueue().push(commitEvent("tx_shared"));
    await expect(Promise.all([first, second])).resolves.toEqual([{ outcome: "Commit" }, { outcome: "Commit" }]);
    watcher.stop();
  });

  it("cancelling one watcher does not unregister another watcher for the same txId", async () => {
    const watcher = new TransactionWatcher("http://localhost:18300");
    watcher.start();
    const client = makeClient(vi.fn().mockResolvedValue(finalizedResult("Commit")));

    const first = watcher.watch("tx_shared_cancel", client, 60_000);
    const second = watcher.watch("tx_shared_cancel", client, 60_000);

    const firstResult = first.watch().catch((err) => err);
    const secondResult = second.watch();
    await flushQueueInstall();

    first.cancel();
    expect(await firstResult).toBeInstanceOf(OperationCancelledError);

    requireQueue().push(commitEvent("tx_shared_cancel"));
    await expect(secondResult).resolves.toEqual({ outcome: "Commit" });
    watcher.stop();
  });

  it("calling cancel() twice or on an idle handle does not unregister other concurrent waiters", async () => {
    const watcher = new TransactionWatcher("http://localhost:18300");
    watcher.start();
    const client = makeClient(vi.fn().mockResolvedValue(finalizedResult("Commit")));

    const active = watcher.watch("tx_shared_cancel_idempotent", client, 60_000);
    const cancelled = watcher.watch("tx_shared_cancel_idempotent", client, 60_000);
    const idle = watcher.watch("tx_shared_cancel_idempotent", client, 60_000);

    const activeResult = active.watch();
    const cancelledResult = cancelled.watch().catch((err) => err);
    await flushQueueInstall();

    // cancel an idle handle (never watched)
    idle.cancel();

    // cancel an in-flight handle twice
    cancelled.cancel();
    cancelled.cancel();
    expect(await cancelledResult).toBeInstanceOf(OperationCancelledError);

    // Active watcher should still resolve cleanly when the SSE event arrives
    requireQueue().push(commitEvent("tx_shared_cancel_idempotent"));
    await expect(activeResult).resolves.toEqual({ outcome: "Commit" });
    watcher.stop();
  });
});
