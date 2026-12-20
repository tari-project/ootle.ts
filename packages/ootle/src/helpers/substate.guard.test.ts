//   Copyright 2026 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import type { IndexerGetSubstateResponse } from "@tari-project/ootle-ts-bindings";
import { describe, expect, it, vi } from "vitest";
import { CryptoBridgeError } from "../errors";

vi.mock("./decode", () => ({
  decodeSubstateValue: vi.fn((encoded: string) => ({ decoded: encoded })),
}));

import { upSubstateValue } from "./substate";

describe("upSubstateValue runtime guards", () => {
  it("returns null when response.state is null or a non-object value", () => {
    expect(
      upSubstateValue({ version: 1, state: null, verified: false } as unknown as IndexerGetSubstateResponse),
    ).toBeNull();
    expect(
      upSubstateValue({ version: 1, state: "down", verified: false } as unknown as IndexerGetSubstateResponse),
    ).toBeNull();
  });

  it("throws CryptoBridgeError when response.state.up is missing or non-string substate", () => {
    expect(() =>
      upSubstateValue({ version: 1, state: { up: null }, verified: false } as unknown as IndexerGetSubstateResponse),
    ).toThrow(CryptoBridgeError);
    expect(() =>
      upSubstateValue({
        version: 1,
        state: { up: { substate: 123 } },
        verified: false,
      } as unknown as IndexerGetSubstateResponse),
    ).toThrow(CryptoBridgeError);
  });
});
