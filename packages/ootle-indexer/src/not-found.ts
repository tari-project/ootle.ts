//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import { IndexerClientError } from "@tari-project/ootle";

const MAX_CAUSE_DEPTH = 8;

function extractNumericStatus(err: unknown): number | undefined {
  let current: unknown = err;
  const seen = new Set<unknown>();
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && typeof current === "object" && current !== null; depth++) {
    if (seen.has(current)) break;
    seen.add(current);
    if ("status" in current && typeof (current as { status?: unknown }).status === "number") {
      const status = (current as { status: number }).status;
      if (Number.isFinite(status)) return status;
    }
    if (!("cause" in current)) break;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * Whether an indexer error means "the substate does not exist". An error (or any error in its `cause`
 * chain) that carries a finite numeric HTTP status is classified by that status alone, so a 500 whose
 * body happens to mention "404" or "not found" (for example a hex id such as `component_…a404…`) is
 * not mistaken for a missing substate. Transport-level `IndexerClientError` instances without an HTTP
 * status (e.g. DNS "Host not found") are never classified as missing substates. Other errors without a
 * status fall back to a "not found" message.
 */
export function isNotFoundError(err: unknown): boolean {
  const status = extractNumericStatus(err);
  if (status !== undefined) {
    return status === 404;
  }
  if (err instanceof IndexerClientError) {
    return false;
  }
  const message = err instanceof Error ? err.message : String(err);
  return /not found/i.test(message);
}
