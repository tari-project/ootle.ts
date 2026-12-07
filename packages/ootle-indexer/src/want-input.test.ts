//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

// Unit tests for `resolveWantInputs`. Exercises real `@tari-project/ootle-wasm-bor` CBOR
// decoding against genuine tari-ootle v0.49+ served vectors (`SERVED_COMPONENT` + `SERVED_VAULT`)
// while stubbing the `IndexerClient` REST methods (`substatesGet` and `fetchSubstates`).

import type { IndexerClient } from "@tari-project/indexer-client";
import { describe, expect, it, vi } from "vitest";
import { IndexerClientError, InvalidArgumentError, WalletError } from "@tari-project/ootle";
import { resolveWantInputs } from "./want-input";
import { TEST_RESOURCE_ADDRESS } from "./test/fixtures";

/** Genuine CBOR `SubstateValue::Component` referencing `vault_11…11` and `vault_12…12`. */
const SERVED_COMPONENT =
  "ggCBgoVYIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAggCAgqCCAYBBAIIAgIGC2IRYIBERERERERERERERERERERERERERERERERERERERERER2IRYIBISEhISEhISEhISEhISEhISEhISEhISEhISEhISEhIS";

/** Genuine CBOR `SubstateValue::Vault` holding fungible `resource_22…22` (`9577588913`). */
const SERVED_VAULT_RES_22 = "ggKBgoIAg9iDWCAiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIiIhsAAAACOt5osQAA";

/**
 * Derive a second genuine CBOR fungible vault vector holding `resource_33…33` by replacing
 * the 32-byte `0x22` resource key inside `SERVED_VAULT_RES_22` with `0x33`.
 */
const SERVED_VAULT_RES_33 = (() => {
  const bytes = Uint8Array.from(Buffer.from(SERVED_VAULT_RES_22, "base64"));
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x22) {
      bytes[i] = 0x33;
    }
  }
  return Buffer.from(bytes).toString("base64");
})();

const COMPONENT_ADDR = `component_${"aa".repeat(32)}`;
const VAULT_11 = `vault_${"11".repeat(32)}`;
const VAULT_12 = `vault_${"12".repeat(32)}`;
const RESOURCE_22 = `resource_${"22".repeat(32)}`;
const RESOURCE_33 = `resource_${"33".repeat(32)}`;

function makeClient(opts: {
  substatesGet?: ReturnType<typeof vi.fn>;
  fetchSubstates?: ReturnType<typeof vi.fn>;
}): IndexerClient {
  return {
    substatesGet: opts.substatesGet ?? vi.fn(),
    fetchSubstates: opts.fetchSubstates ?? vi.fn(),
  } as unknown as IndexerClient;
}

describe("resolveWantInputs — VaultForResource", () => {
  it("inspects the owning component's CBOR state, batch-fetches its vaults, and returns the matching vault SubstateRequirement", async () => {
    const substatesGet = vi.fn().mockResolvedValue({
      version: 2,
      state: { up: { substate: SERVED_COMPONENT } },
    });
    const fetchSubstates = vi.fn().mockResolvedValue({
      substates: {
        [VAULT_11]: { version: 7, value: SERVED_VAULT_RES_33 },
        [VAULT_12]: { version: 9, value: SERVED_VAULT_RES_22 },
      },
      proofs: {},
      commit_proofs: {},
    });
    const client = makeClient({ substatesGet, fetchSubstates });

    const result = await resolveWantInputs(client, [
      {
        type: "VaultForResource",
        componentAddress: COMPONENT_ADDR,
        resourceAddress: RESOURCE_22,
      },
    ]);

    expect(result).toEqual([{ substate_id: VAULT_12, version: 9 }]);
    expect(substatesGet).toHaveBeenCalledWith(COMPONENT_ADDR, {
      version: null,
      local_search_only: false,
      include_proof: false,
    });
    expect(fetchSubstates).toHaveBeenCalledWith({
      requests: [VAULT_11, VAULT_12],
      cached_only: false,
      include_proofs: false,
    });
  });

  it("reuses the fetched component and vault cache across multiple VaultForResource wants and matches uppercase/bare resource hex", async () => {
    const substatesGet = vi.fn().mockResolvedValue({
      version: 2,
      state: { up: { substate: SERVED_COMPONENT } },
    });
    const fetchSubstates = vi.fn().mockResolvedValue({
      substates: {
        [VAULT_11]: { version: 4, value: SERVED_VAULT_RES_33 },
        [VAULT_12]: { version: 9, value: SERVED_VAULT_RES_22 },
      },
      proofs: {},
      commit_proofs: {},
    });
    const client = makeClient({ substatesGet, fetchSubstates });

    const result = await resolveWantInputs(client, [
      {
        type: "VaultForResource",
        componentAddress: COMPONENT_ADDR,
        resourceAddress: "22".repeat(32).toUpperCase(),
      },
      {
        type: "VaultForResource",
        componentAddress: COMPONENT_ADDR,
        resourceAddress: `resource_${"33".repeat(32).toUpperCase()}`,
      },
    ]);

    expect(result).toEqual([
      { substate_id: VAULT_12, version: 9 },
      { substate_id: VAULT_11, version: 4 },
    ]);
    expect(substatesGet).toHaveBeenCalledTimes(1);
    expect(fetchSubstates).toHaveBeenCalledTimes(1);
  });

  it("throws WalletError when no vault on the component holds the requested resource (and omits when required is false)", async () => {
    const substatesGet = vi.fn().mockResolvedValue({
      version: 2,
      state: { up: { substate: SERVED_COMPONENT } },
    });
    const fetchSubstates = vi.fn().mockResolvedValue({
      substates: {
        [VAULT_11]: { version: 4, value: SERVED_VAULT_RES_33 },
        [VAULT_12]: { version: 9, value: SERVED_VAULT_RES_22 },
      },
      proofs: {},
      commit_proofs: {},
    });
    const client = makeClient({ substatesGet, fetchSubstates });

    await expect(
      resolveWantInputs(client, [
        {
          type: "VaultForResource",
          componentAddress: COMPONENT_ADDR,
          resourceAddress: TEST_RESOURCE_ADDRESS,
        },
      ]),
    ).rejects.toThrow(WalletError);
    await expect(
      resolveWantInputs(client, [
        {
          type: "VaultForResource",
          componentAddress: COMPONENT_ADDR,
          resourceAddress: TEST_RESOURCE_ADDRESS,
        },
      ]),
    ).rejects.toThrow(`Could not find a vault for resource address: ${TEST_RESOURCE_ADDRESS}`);

    const optionalMissing = await resolveWantInputs(client, [
      {
        type: "VaultForResource",
        componentAddress: COMPONENT_ADDR,
        resourceAddress: TEST_RESOURCE_ADDRESS,
        required: false,
      },
    ]);
    expect(optionalMissing).toEqual([]);
  });

  it("omits a missing component when required is false, and throws IndexerClientError when required is true", async () => {
    const notFoundErr = Object.assign(new Error("Substate not found"), { status: 404 });
    const client = makeClient({ substatesGet: vi.fn().mockRejectedValue(notFoundErr) });

    await expect(
      resolveWantInputs(client, [
        {
          type: "VaultForResource",
          componentAddress: COMPONENT_ADDR,
          resourceAddress: RESOURCE_22,
        },
      ]),
    ).rejects.toBeInstanceOf(IndexerClientError);

    await expect(
      resolveWantInputs(client, [
        {
          type: "VaultForResource",
          componentAddress: COMPONENT_ADDR,
          resourceAddress: RESOURCE_22,
          required: false,
        },
      ]),
    ).resolves.toEqual([]);
  });

  it("throws IndexerClientError when a component-referenced vault is missing from fetchSubstates (inconsistent indexer view)", async () => {
    const substatesGet = vi.fn().mockResolvedValue({
      version: 2,
      state: { up: { substate: SERVED_COMPONENT } },
    });
    // VAULT_12 is omitted even though VAULT_11 matches RESOURCE_33 — must fail rather than silently satisfy.
    const fetchSubstates = vi.fn().mockResolvedValue({
      substates: {
        [VAULT_11]: { version: 4, value: SERVED_VAULT_RES_33 },
      },
      proofs: {},
      commit_proofs: {},
    });
    const client = makeClient({ substatesGet, fetchSubstates });

    await expect(
      resolveWantInputs(client, [
        {
          type: "VaultForResource",
          componentAddress: COMPONENT_ADDR,
          resourceAddress: RESOURCE_33,
          required: false,
        },
      ]),
    ).rejects.toThrow(IndexerClientError);
  });

  it("throws IndexerClientError when componentAddress resolves to a non-Component substate", async () => {
    const substatesGet = vi.fn().mockResolvedValue({
      version: 1,
      state: { up: { substate: SERVED_VAULT_RES_22 } },
    });
    const client = makeClient({ substatesGet });

    await expect(
      resolveWantInputs(client, [
        {
          type: "VaultForResource",
          componentAddress: COMPONENT_ADDR,
          resourceAddress: RESOURCE_22,
        },
      ]),
    ).rejects.toThrow(/Expected a Component substate/);
  });

  it("rejects empty componentAddress or resourceAddress synchronously with InvalidArgumentError", async () => {
    const substatesGet = vi.fn();
    const client = makeClient({ substatesGet });

    await expect(
      resolveWantInputs(client, [{ type: "VaultForResource", componentAddress: "  ", resourceAddress: RESOURCE_22 }]),
    ).rejects.toThrow(InvalidArgumentError);
    await expect(
      resolveWantInputs(client, [{ type: "VaultForResource", componentAddress: COMPONENT_ADDR, resourceAddress: "" }]),
    ).rejects.toThrow(InvalidArgumentError);
    expect(substatesGet).not.toHaveBeenCalled();
  });
});

describe("resolveWantInputs — SpecificSubstate", () => {
  it("returns an already-versioned input without calling substatesGet and deduplicates matching entries", async () => {
    const substatesGet = vi.fn();
    const client = makeClient({ substatesGet });

    const result = await resolveWantInputs(client, [
      { type: "SpecificSubstate", substateId: "component_xxx", version: 3 },
      { type: "SpecificSubstate", substateId: "component_xxx", version: 3 },
    ]);

    expect(result).toEqual([{ substate_id: "component_xxx", version: 3 }]);
    expect(substatesGet).not.toHaveBeenCalled();
  });

  it("calls substatesGet to fill in the version when none is provided", async () => {
    const substatesGet = vi.fn().mockResolvedValue({ version: 4, state: { up: { substate: SERVED_COMPONENT } } });
    const client = makeClient({ substatesGet });

    const result = await resolveWantInputs(client, [{ type: "SpecificSubstate", substateId: "component_yyy" }]);

    expect(result).toEqual([{ substate_id: "component_yyy", version: 4 }]);
    expect(substatesGet).toHaveBeenCalledWith("component_yyy", {
      version: null,
      local_search_only: false,
      include_proof: false,
    });
  });

  it("omits a not-found SpecificSubstate when required is false, and wraps errors in IndexerClientError otherwise", async () => {
    const notFoundErr = new Error("Substate not found");
    const client404 = makeClient({ substatesGet: vi.fn().mockRejectedValue(notFoundErr) });
    await expect(
      resolveWantInputs(client404, [{ type: "SpecificSubstate", substateId: "component_missing" }]),
    ).rejects.toMatchObject({
      name: "IndexerClientError",
      message: expect.stringContaining('Failed to find input "component_missing"'),
      cause: notFoundErr,
    });

    await expect(
      resolveWantInputs(client404, [{ type: "SpecificSubstate", substateId: "component_missing", required: false }]),
    ).resolves.toEqual([]);

    const netErr = new Error("connection refused");
    const clientNet = makeClient({ substatesGet: vi.fn().mockRejectedValue(netErr) });
    await expect(
      resolveWantInputs(clientNet, [{ type: "SpecificSubstate", substateId: "component_down", required: false }]),
    ).rejects.toBeInstanceOf(IndexerClientError);
  });
});
