//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import type { IndexerClient } from "@tari-project/indexer-client";
import type { IndexerGetTransactionResultResponse } from "@tari-project/ootle-ts-bindings";
import type { CommitOutcome } from "@tari-project/ootle";
import {
  classifyOutcome,
  IndexerClientError,
  InvalidArgumentError,
  OperationCancelledError,
  TransactionRejectedError,
  TransactionTimeoutError,
} from "@tari-project/ootle";
import { openEventStream } from "./event-stream";

const POLL_INTERVAL_MS = 500;
const MAX_SET_TIMEOUT_MS = 2_147_483_647;

/**
 * Grace window for the pure SSE-timeout path. The start-anchored `deadline` is
 * already spent when the SSE timeout fires, so this gives REST polling a short
 * dedicated budget to still catch a tx that committed just after the timeout.
 */
const GRACE_MS = 3_000;

/** Shape of a `TransactionFinalized` SSE event payload from the indexer. */
interface TransactionFinalizedPayload {
  transaction_id: string;
  final_decision: "Commit" | { Abort: unknown };
  fee_decision?: "Commit" | { Abort: unknown };
  abort_details?: string | null;
}

/**
 * SSE-side decision before `PendingTransaction` maps it to a `TransactionOutcome`.
 * `Indeterminate` covers the LocalNet quirk where a `TransactionFinalized` event
 * arrives without `final_decision` — the REST receipt has the verdict.
 */
type SseFinalizedDecision =
  | { decision: "Commit" }
  | { decision: "Reject"; reason: string }
  | { decision: "Indeterminate" };

interface PendingWaiter {
  resolve: (decision: SseFinalizedDecision) => void;
  reject: (err: Error) => void;
}

/**
 * Subscribes to the indexer's SSE `/events` stream and routes
 * `TransactionFinalized` events to waiting callers.
 *
 * The stream is paused (abort + reconnect deferred) when no transactions are
 * being watched, and resumed on the first new `watch()` call.
 * Mirrors `TransactionWatcher` from the Rust ootle-rs crate.
 *
 * Lifecycle: call `start()` once (idempotent), then obtain
 * `PendingTransaction` handles via `watch()`. Call `stop()` to shut down.
 */
export class TransactionWatcher {
  private readonly baseUrl: string;
  private pending = new Map<string, Set<PendingWaiter>>();
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;

  constructor(baseUrl: string) {
    const trimmed = baseUrl.trim();
    if (trimmed === "") {
      throw new InvalidArgumentError("TransactionWatcher: baseUrl must be a non-empty string");
    }
    // Normalise: strip trailing slashes so we can append /events consistently.
    this.baseUrl = trimmed.replace(/\/+$/, "");
  }

  /**
   * Starts the background SSE loop (idempotent — safe to call multiple times).
   */
  public start(): void {
    if (this.abortController && !this.abortController.signal.aborted) return;
    const controller = new AbortController();
    this.abortController = controller;
    this.loopPromise = this.run(controller.signal).catch(() => {
      if (this.abortController === controller) {
        this.abortController = null;
      }
    });
  }

  /**
   * Stops the background loop and rejects any still-parked waiters with
   * `IndexerClientError("TransactionWatcher stopped")`. In normal use
   * `PendingTransaction` self-unregisters, so a hit here means a leaked handle.
   */
  public stop(): void {
    this.abortController?.abort();
    const err = new IndexerClientError("TransactionWatcher stopped", { url: this.baseUrl });
    for (const waiters of this.pending.values()) {
      for (const waiter of waiters) {
        waiter.reject(err);
      }
    }
    this.pending.clear();
  }

  /**
   * Returns a `PendingTransaction` that resolves when the network finalises
   * the given transaction ID, throwing on Reject / FeeIntentCommit / timeout.
   *
   * Automatically starts the watcher loop if it isn't running yet.
   */
  public watch(txId: string, client: IndexerClient, timeoutMs = 32_000): PendingTransaction {
    const pending = new PendingTransaction(txId, this, client, timeoutMs);
    this.start();
    return pending;
  }

  /** Internal: register a waiter for a transaction ID. */
  public register(txId: string): { promise: Promise<SseFinalizedDecision>; waiter: PendingWaiter } {
    let waiter!: PendingWaiter;
    const promise = new Promise<SseFinalizedDecision>((resolve, reject) => {
      waiter = { resolve, reject };
    });
    let waiters = this.pending.get(txId);
    if (!waiters) {
      waiters = new Set();
      this.pending.set(txId, waiters);
    }
    waiters.add(waiter);
    return { promise, waiter };
  }

  /** Internal: remove one pending waiter for `txId`. */
  public unregister(txId: string, waiter: PendingWaiter): void {
    const waiters = this.pending.get(txId);
    if (!waiters) return;
    waiters.delete(waiter);
    if (waiters.size === 0) {
      this.pending.delete(txId);
    }
  }

  private async run(signal: AbortSignal): Promise<void> {
    const url = `${this.baseUrl}/events`;

    for await (const event of openEventStream(url, signal)) {
      if (event.type !== "TransactionFinalized") continue;
      if (typeof event.data !== "object" || event.data === null) continue;

      const payload = event.data as TransactionFinalizedPayload;
      const waiters = this.pending.get(payload.transaction_id);
      if (!waiters) continue;

      this.pending.delete(payload.transaction_id);

      const decision = payload.final_decision;
      let outcome: SseFinalizedDecision;
      if (decision === "Commit") {
        outcome = { decision: "Commit" };
      } else if (typeof decision === "object" && decision !== null && "Abort" in decision) {
        const reason = payload.abort_details ?? JSON.stringify(decision.Abort);
        outcome = { decision: "Reject", reason };
      } else {
        // Missing `final_decision` — let PendingTransaction fall back to REST.
        outcome = { decision: "Indeterminate" };
      }
      for (const waiter of waiters) {
        waiter.resolve(outcome);
      }
    }
  }
}

/**
 * A handle for a submitted transaction.
 *
 * Mirrors `PendingTransaction` from the Rust ootle-rs crate.
 *
 * @example
 * ```ts
 * const pending = watcher.watch(txId, client);
 * try {
 *   await pending.watch();              // SSE-driven, throws on non-Commit / timeout
 * } catch (err) {
 *   if (err instanceof TransactionRejectedError) { ... }
 * }
 * const receipt = await pending.getReceipt(); // full receipt if needed
 * ```
 */
export class PendingTransaction {
  private readonly txId: string;
  private readonly watcher: TransactionWatcher;
  private readonly client: IndexerClient;
  private readonly timeoutMs: number;
  private readonly activeWatches = new Set<{
    waiter: PendingWaiter;
    reject: (err: Error) => void;
    abort: AbortController;
  }>();

  constructor(txId: string, watcher: TransactionWatcher, client: IndexerClient, timeoutMs: number) {
    const trimmedTxId = txId.trim();
    if (trimmedTxId === "") {
      throw new InvalidArgumentError("PendingTransaction: txId must be a non-empty string");
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new InvalidArgumentError(
        `PendingTransaction: timeoutMs must be a positive finite number, got ${timeoutMs}`,
      );
    }
    this.txId = trimmedTxId;
    this.watcher = watcher;
    this.client = client;
    this.timeoutMs = timeoutMs;
  }

  /**
   * Waits for the transaction to finalise via SSE, with REST as the verdict
   * source when SSE is ambiguous. `Commit`, `Indeterminate`, and `Abort` all poll
   * the REST receipt within `timeoutMs` to classify the final outcome (`Commit` vs
   * `FeeIntentCommit` vs `Reject`, retrying transient errors and waiting if the
   * receipt is not yet finalized; `Abort` falls back to the SSE abort reason if
   * REST never answers before `timeoutMs`); SSE silence falls back to REST polling
   * within `timeoutMs` + a short grace window.
   *
   * @throws {TransactionRejectedError} on Reject or FeeIntentCommit (FIC's
   *   `.reason` is prefixed `"FeeIntentCommit: "`).
   * @throws {TransactionTimeoutError} when neither SSE nor REST sees finality in time.
   * @throws {OperationCancelledError} when `cancel()` was called.
   */
  public async watch(): Promise<CommitOutcome> {
    const { promise: ssePromise, waiter: registeredWaiter } = this.watcher.register(this.txId);
    const deadline = Date.now() + this.timeoutMs;

    let sseTimeoutHandle: ReturnType<typeof setTimeout> | null = null;
    const sseTimeout = new Promise<"sse-timeout">((resolve) => {
      const schedule = (): void => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          resolve("sse-timeout");
          return;
        }
        sseTimeoutHandle = setTimeout(schedule, Math.min(remaining, MAX_SET_TIMEOUT_MS));
      };
      sseTimeoutHandle = setTimeout(schedule, Math.min(this.timeoutMs, MAX_SET_TIMEOUT_MS));
    });

    let cancellationReject: (err: Error) => void = () => {};
    const cancellationPromise = new Promise<never>((_, reject) => {
      cancellationReject = reject;
    });
    // The same signal threaded into `restPollUntilFinal` so `cancel()` doesn't just stop
    // *waiting* for the poll loop (the race below) but actually *stops* it — otherwise the
    // detached loop keeps hitting the indexer until its deadline.
    const abortController = new AbortController();
    const activeEntry = { waiter: registeredWaiter, reject: cancellationReject, abort: abortController };
    this.activeWatches.add(activeEntry);

    try {
      const result = await Promise.race([ssePromise, sseTimeout, cancellationPromise]);
      if (sseTimeoutHandle !== null) clearTimeout(sseTimeoutHandle);

      // Race the polling fallback against cancellation too — so a `cancel()` during REST
      // polling returns immediately even while a poll request is in flight; the signal also
      // halts the loop itself so it stops issuing further requests.
      if (result === "sse-timeout") {
        // No finality signal arrived at all; the start-anchored `deadline` is spent,
        // so poll a short dedicated grace window for a tx that committed just after it.
        return await Promise.race([
          this.restPollUntilFinal(Date.now() + GRACE_MS, abortController.signal, GRACE_MS),
          cancellationPromise,
        ]);
      }
      if (result.decision === "Commit" || result.decision === "Indeterminate") {
        // Consensus maps AcceptFeeRejectRest to Commit, so an SSE `Commit` must also
        // check the REST receipt (just like `Indeterminate`). Poll within the remaining
        // budget so transient receipt-fetch errors retry and `cancel()` aborts cleanly.
        return await Promise.race([this.restPollUntilFinal(deadline, abortController.signal, 0), cancellationPromise]);
      }
      // Abort: REST receipt distinguishes Reject from FeeIntentCommit; poll within the
      // remaining budget so receipt lag or transient errors do not misclassify FIC or leak
      // raw transport errors, falling back to the SSE abort reason on deadline.
      return await Promise.race([
        this.restPollUntilFinal(deadline, abortController.signal, 0, result.reason),
        cancellationPromise,
      ]);
    } finally {
      this.watcher.unregister(this.txId, registeredWaiter);
      this.activeWatches.delete(activeEntry);
      if (sseTimeoutHandle !== null) clearTimeout(sseTimeoutHandle);
    }
  }

  private throwFromReceipt(receipt: IndexerGetTransactionResultResponse, fallbackReason: string): never {
    const classified = classifyOutcome(receipt.result);
    if (classified?.outcome === "FeeIntentCommit") {
      throw new TransactionRejectedError(
        `Transaction ${this.txId} only committed fees (execution aborted): ${classified.reason ?? fallbackReason}`,
        { txId: this.txId, reason: `FeeIntentCommit: ${classified.reason ?? fallbackReason}` },
      );
    }
    const reason = classified?.reason ?? fallbackReason;
    throw new TransactionRejectedError(`Transaction ${this.txId} was rejected: ${reason}`, {
      txId: this.txId,
      reason,
    });
  }

  private async restPollUntilFinal(
    deadline: number,
    signal: AbortSignal,
    graceMs: number,
    sseAbortReason?: string,
  ): Promise<CommitOutcome> {
    // At least one attempt even if the budget is already spent. The `Indeterminate`
    // caller arrives because an SSE event signalled finality, so the receipt is
    // usually ready now; the `sse-timeout` caller gets its own short grace window.
    let lastError: unknown;
    do {
      // Stop issuing requests once cancelled — `cancel()` aborts this signal, so the loop
      // does not keep hitting the indexer after the caller has given up.
      if (signal.aborted) {
        throw new OperationCancelledError(`Wait for transaction ${this.txId} was cancelled`);
      }
      let receipt: IndexerGetTransactionResultResponse | null = null;
      try {
        receipt = await this.client.getTransactionResult(this.txId);
        lastError = null;
      } catch (err) {
        // Transient (5xx / network / parse): remember and keep polling within budget,
        // but surface it as the timeout's cause rather than masking it as "still pending".
        lastError = err;
      }
      if (receipt) {
        const classified = classifyOutcome(receipt.result);
        if (classified) {
          if (classified.outcome === "Commit") return { outcome: "Commit" };
          return this.throwFromReceipt(receipt, sseAbortReason ?? classified.reason ?? "");
        }
      }
      if (Date.now() >= deadline) break;
      await this.delay(POLL_INTERVAL_MS, signal);
    } while (Date.now() < deadline && !signal.aborted);
    if (signal.aborted) {
      throw new OperationCancelledError(`Wait for transaction ${this.txId} was cancelled`);
    }
    if (sseAbortReason !== undefined) {
      throw new TransactionRejectedError(`Transaction ${this.txId} was rejected: ${sseAbortReason}`, {
        txId: this.txId,
        reason: sseAbortReason,
        ...(lastError != null ? { cause: lastError } : {}),
      });
    }
    // Report the actual wait. The SSE-timeout path adds a grace window on top of `timeoutMs`,
    // so the bare `timeoutMs` would understate the elapsed budget and mislead operators tuning
    // timeouts; the Indeterminate path passes `graceMs = 0` and reads exactly `timeoutMs`.
    const waitedMs = this.timeoutMs + graceMs;
    const graceNote = graceMs > 0 ? ` (incl. ${graceMs}ms grace)` : "";
    throw new TransactionTimeoutError(`Transaction ${this.txId} did not finalise within ${waitedMs}ms${graceNote}`, {
      txId: this.txId,
      ...(lastError != null ? { cause: lastError } : {}),
    });
  }

  /** Sleep `ms`, waking early if `signal` aborts (so cancellation isn't delayed a full interval). */
  private delay(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const onAbort = (): void => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  /**
   * Cancels an in-flight `watch()`. The watch promise rejects with
   * `OperationCancelledError`. Idempotent; a no-op when no watch is active.
   */
  public cancel(): void {
    const entries = [...this.activeWatches];
    this.activeWatches.clear();
    const err = new OperationCancelledError(`Wait for transaction ${this.txId} was cancelled`);
    for (const entry of entries) {
      this.watcher.unregister(this.txId, entry.waiter);
      // Abort the poll loop (stops further indexer requests) AND reject the in-flight `watch()`
      // (returns immediately even while a poll request is still in flight).
      entry.abort.abort();
      entry.reject(err);
    }
  }

  /**
   * Polls the indexer once for the current transaction result and returns
   * the raw response. Useful for fetching full receipt data after `watch()`.
   */
  public async getReceipt(): Promise<IndexerGetTransactionResultResponse> {
    return this.client.getTransactionResult(this.txId);
  }
}
