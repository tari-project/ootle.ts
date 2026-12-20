//   Copyright 2026 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import { IndexerClientError } from "@tari-project/ootle";
import { describe, expect, it } from "vitest";
import { isNotFoundError } from "./not-found";

describe("isNotFoundError", () => {
  it("classifies top-level HTTP status directly", () => {
    expect(isNotFoundError(new IndexerClientError("missing", { status: 404 }))).toBe(true);
    expect(isNotFoundError(new IndexerClientError("substate not found", { status: 500 }))).toBe(false);
    expect(isNotFoundError({ status: 404 })).toBe(true);
    expect(isNotFoundError({ status: 503, message: "not found" })).toBe(false);
  });

  it("respects numeric HTTP status carried on an inner cause before message fallback", () => {
    const wrapped500 = new Error("Substate not found during lookup", {
      cause: new IndexerClientError("backend failure", { status: 500 }),
    });
    const wrapped404 = new Error("lookup failed", {
      cause: new IndexerClientError("missing", { status: 404 }),
    });
    expect(isNotFoundError(wrapped500)).toBe(false);
    expect(isNotFoundError(wrapped404)).toBe(true);
  });

  it("does not misclassify transport-level IndexerClientError without status as 404", () => {
    const dnsErr = new IndexerClientError("fetch failed: Host not found");
    expect(isNotFoundError(dnsErr)).toBe(false);
  });

  it("handles circular cause chains without infinite recursion", () => {
    const err = new Error("Substate not found") as Error & { cause?: unknown };
    err.cause = err;
    expect(isNotFoundError(err)).toBe(true);
  });

  it("falls back to message matching for plain non-transport errors without status", () => {
    expect(isNotFoundError(new Error("Substate not found"))).toBe(true);
    expect(isNotFoundError(new Error("connect ECONNREFUSED 127.0.0.1:4040"))).toBe(false);
  });
});
