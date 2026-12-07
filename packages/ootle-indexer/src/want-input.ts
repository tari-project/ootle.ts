//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import type {
  ComponentAddress,
  EncodedSubstate,
  ResourceAddress,
  ResourceContainer,
  SubstateId,
  SubstateRequirement,
  Vault,
} from "@tari-project/ootle-ts-bindings";
import {
  IndexerClientError,
  InvalidArgumentError,
  OotleError,
  WalletError,
  decodeSubstateValue,
  iterVaultIdsInState,
  upSubstateValue,
} from "@tari-project/ootle";
import type { IndexerClient } from "@tari-project/indexer-client";
import { isNotFoundError } from "./not-found";

/** Maximum substate IDs the indexer `POST /substates/fetch` endpoint accepts per batch. */
const MAX_SUBSTATES_PER_FETCH = 20;

interface ComponentSubstateArm {
  Component: { body: { state: unknown } };
}

interface VaultSubstateArm {
  Vault: Vault;
}

interface ResolvedComponentVault {
  vaultId: string;
  version: number;
  resourceAddress: string;
}

function isComponentSubstate(value: unknown): value is ComponentSubstateArm {
  return (
    typeof value === "object" &&
    value !== null &&
    "Component" in value &&
    typeof (value as { Component?: unknown }).Component === "object" &&
    (value as { Component: unknown }).Component !== null
  );
}

function isVaultSubstate(value: unknown): value is VaultSubstateArm {
  return (
    typeof value === "object" &&
    value !== null &&
    "Vault" in value &&
    typeof (value as { Vault?: unknown }).Vault === "object" &&
    (value as { Vault: unknown }).Vault !== null
  );
}

function vaultResourceAddress(container: ResourceContainer): ResourceAddress {
  if ("Fungible" in container) return container.Fungible.address;
  if ("NonFungible" in container) return container.NonFungible.address;
  if ("Confidential" in container) return container.Confidential.address;
  if ("Stealth" in container) return container.Stealth.address;
  throw new IndexerClientError("Decoded Vault substate has an unknown ResourceContainer variant");
}

function normalizeResourceAddress(address: string): string {
  const trimmed = address.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return `resource_${trimmed.toLowerCase()}`;
  }
  if (trimmed.startsWith("resource_") && /^[0-9a-fA-F]{64}$/.test(trimmed.slice("resource_".length))) {
    return `resource_${trimmed.slice("resource_".length).toLowerCase()}`;
  }
  return trimmed;
}

function requireNonEmpty(value: string, label: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new InvalidArgumentError(`resolveWantInputs: ${label} must be a non-empty string`);
  }
  return value.trim();
}

/**
 * Lazily describes an input the transaction needs, resolved by querying the indexer.
 * Mirrors `WantInput` from the Rust `ootle-rs` crate.
 *
 * - `VaultForResource` — inspect `componentAddress`'s state and resolve the vault(s) holding
 *   `resourceAddress`. When `required` is `false`, a missing component or absent vault for that
 *   resource is omitted instead of throwing.
 * - `SpecificSubstate` — resolve a specific substate by ID (same as `resolveInputs` but
 *   deferred until `resolveWantInputs` is called). When `required` is `false` and no explicit
 *   `version` is supplied, a not-found substate is omitted instead of throwing.
 */
export type WantInput =
  | {
      type: "VaultForResource";
      componentAddress: ComponentAddress;
      resourceAddress: ResourceAddress;
      required?: boolean;
    }
  | {
      type: "SpecificSubstate";
      substateId: SubstateId;
      version?: number | null;
      required?: boolean;
    };

/**
 * Resolves a list of `WantInput` descriptors by querying the indexer, returning
 * fully-versioned, deduplicated `SubstateRequirement` objects ready to attach to a transaction.
 *
 * Mirrors `TransactionInputResolver` from the Rust `ootle-rs` crate:
 * - `VaultForResource` fetches the owning component via `substatesGet`, extracts referenced
 *   vault IDs from its CBOR state via `iterVaultIdsInState`, batch-fetches those vaults via
 *   `fetchSubstates` (chunked to 20 per request), decodes each `SubstateValue`, and selects
 *   every vault whose `resource_container` holds `resourceAddress`.
 * - Referenced vaults missing from `fetchSubstates` (or decoding to a non-`Vault` substate)
 *   always raise `IndexerClientError`, even when `required` is `false`, so an inconsistent
 *   indexer view is never silently ignored.
 *
 * @throws {InvalidArgumentError} when an identifier is empty or duplicate resolved inputs carry
 *   conflicting versions.
 * @throws {IndexerClientError} when the indexer cannot serve a required substate, fails transport,
 *   or returns an unexpected/inconsistent substate view.
 * @throws {WalletError} when `VaultForResource` (`required !== false`) finds no matching vault for
 *   `resourceAddress` on `componentAddress`.
 */
export async function resolveWantInputs(client: IndexerClient, wants: WantInput[]): Promise<SubstateRequirement[]> {
  if (wants.length === 0) {
    return [];
  }

  // Validate inputs synchronously before issuing network calls.
  for (const want of wants) {
    if (want.type === "SpecificSubstate") {
      requireNonEmpty(want.substateId, "SpecificSubstate.substateId");
      if (want.version != null && (!Number.isInteger(want.version) || want.version < 0)) {
        throw new InvalidArgumentError(
          `resolveWantInputs: SpecificSubstate.version must be a non-negative integer, got ${want.version}`,
        );
      }
    } else {
      requireNonEmpty(want.componentAddress, "VaultForResource.componentAddress");
      requireNonEmpty(want.resourceAddress, "VaultForResource.resourceAddress");
    }
  }

  // Per-call cache keyed by componentAddress so concurrent VaultForResource wants on the same
  // component share a single substatesGet + fetchSubstates pass.
  const componentVaultsCache = new Map<string, Promise<ResolvedComponentVault[] | null>>();

  const loadComponentVaults = (componentAddress: string): Promise<ResolvedComponentVault[] | null> => {
    const cached = componentVaultsCache.get(componentAddress);
    if (cached !== undefined) {
      return cached;
    }
    const promise = (async (): Promise<ResolvedComponentVault[] | null> => {
      let response;
      try {
        response = await client.substatesGet(componentAddress, {
          version: null,
          local_search_only: false,
          include_proof: false,
        });
      } catch (error) {
        if (isNotFoundError(error)) {
          return null;
        }
        const message = error instanceof Error ? error.message : String(error);
        throw new IndexerClientError(
          `Failed to resolve component "${componentAddress}": ${message}. ` +
            `Check the indexer URL points at the same network as the substate.`,
          { cause: error },
        );
      }

      let decoded;
      try {
        decoded = upSubstateValue(response);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new IndexerClientError(`Failed to decode component "${componentAddress}": ${message}`, {
          cause: error,
        });
      }

      if (decoded === null || !isComponentSubstate(decoded)) {
        throw new IndexerClientError(`Expected a Component substate at "${componentAddress}"`);
      }

      const vaultIds = Array.from(iterVaultIdsInState(decoded.Component.body.state));
      if (vaultIds.length === 0) {
        return [];
      }

      const fetchedSubstates: Record<string, EncodedSubstate | undefined> = {};
      for (let i = 0; i < vaultIds.length; i += MAX_SUBSTATES_PER_FETCH) {
        const batch = vaultIds.slice(i, i + MAX_SUBSTATES_PER_FETCH);
        try {
          const res = await client.fetchSubstates({
            requests: batch,
            cached_only: false,
            include_proofs: false,
          });
          Object.assign(fetchedSubstates, res.substates);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new IndexerClientError(`Failed to fetch vaults for component "${componentAddress}": ${message}`, {
            cause: error,
          });
        }
      }

      // Every vault ID referenced by the component's state MUST exist and decode to a Vault;
      // a missing entry indicates an inconsistent indexer view and must fail resolution.
      const vaults: ResolvedComponentVault[] = [];
      for (const vaultId of vaultIds) {
        const encoded = fetchedSubstates[vaultId];
        if (!encoded) {
          throw new IndexerClientError(
            `Vault "${vaultId}" referenced by component "${componentAddress}" was not found by the indexer`,
          );
        }
        let decodedVault;
        try {
          decodedVault = decodeSubstateValue(encoded.value);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new IndexerClientError(`Failed to decode vault "${vaultId}": ${message}`, { cause: error });
        }
        if (!isVaultSubstate(decodedVault)) {
          throw new IndexerClientError(
            `Expected a Vault substate at "${vaultId}" referenced by component "${componentAddress}"`,
          );
        }
        let resourceAddr: string;
        try {
          resourceAddr = normalizeResourceAddress(vaultResourceAddress(decodedVault.Vault.resource_container));
        } catch (error) {
          if (error instanceof OotleError) {
            throw error;
          }
          throw new IndexerClientError(`Failed to inspect vault "${vaultId}" resource container`, { cause: error });
        }
        vaults.push({
          vaultId,
          version: encoded.version,
          resourceAddress: resourceAddr,
        });
      }
      return vaults;
    })();
    componentVaultsCache.set(componentAddress, promise);
    return promise;
  };

  const resolvedGroups = await Promise.all(
    wants.map(async (want): Promise<SubstateRequirement[]> => {
      if (want.type === "SpecificSubstate") {
        const substateId = want.substateId.trim();
        const required = want.required ?? true;
        if (want.version != null) {
          return [{ substate_id: substateId, version: want.version }];
        }
        try {
          const substate = await client.substatesGet(substateId, {
            version: null,
            local_search_only: false,
            include_proof: false,
          });
          return [{ substate_id: substateId, version: substate.version }];
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (isNotFoundError(error)) {
            if (!required) {
              return [];
            }
            throw new IndexerClientError(
              `Failed to find input "${substateId}": ${message}. ` +
                `Verify the substate id is correct (typo? wrong network?) or wait for the producing transaction to finalize.`,
              { cause: error },
            );
          }
          throw new IndexerClientError(
            `Failed to resolve input "${substateId}": ${message}. ` +
              `Check the indexer URL points at the same network as the substate.`,
            { cause: error },
          );
        }
      }

      const componentAddress = want.componentAddress.trim();
      const targetResource = normalizeResourceAddress(want.resourceAddress);
      const required = want.required ?? true;

      const vaults = await loadComponentVaults(componentAddress);
      if (vaults === null) {
        if (!required) {
          return [];
        }
        throw new IndexerClientError(
          `Failed to find component "${componentAddress}" while resolving vault for resource "${want.resourceAddress}". ` +
            `Verify the component address is correct (typo? wrong network?) or wait for the producing transaction to finalize.`,
        );
      }

      const matches: SubstateRequirement[] = [];
      for (const vault of vaults) {
        if (vault.resourceAddress === targetResource) {
          matches.push({ substate_id: vault.vaultId, version: vault.version });
        }
      }

      if (matches.length === 0) {
        if (!required) {
          return [];
        }
        throw new WalletError(
          `Could not find a vault for resource address: ${want.resourceAddress} in component ${componentAddress}`,
        );
      }

      return matches;
    }),
  );

  // Flatten and deduplicate by substate_id in first-seen order.
  const deduped: SubstateRequirement[] = [];
  const indexById = new Map<string, number>();
  for (const group of resolvedGroups) {
    for (const item of group) {
      const existingIdx = indexById.get(item.substate_id);
      if (existingIdx === undefined) {
        indexById.set(item.substate_id, deduped.length);
        deduped.push(item);
      } else {
        const existing = deduped[existingIdx];
        if (existing.version != null && item.version != null && existing.version !== item.version) {
          throw new InvalidArgumentError(
            `resolveWantInputs: conflicting versions for input "${item.substate_id}" (${existing.version} vs ${item.version})`,
          );
        }
        if (existing.version == null && item.version != null) {
          deduped[existingIdx] = { substate_id: existing.substate_id, version: item.version };
        }
      }
    }
  }

  return deduped;
}
