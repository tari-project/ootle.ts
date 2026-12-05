//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

// Provider-agnostic parsing of a UTXO substate into the pieces the receive path
// needs: the 32-byte commitment (taken from the substate id) and the on-chain
// `OutputBody` (with the sender `public_nonce` + `encrypted_data`).
//
// Parsing lives in the stealth module — not in `ootle-indexer` — so it stays
// reusable from any `Provider` (e.g. a future browser provider) and never reaches
// into a concrete client. Binding types come straight from `@tari-project/ootle-ts-bindings`.

import type {
  IndexerGetSubstateResponse,
  OutputBody,
  SpendAuthorization,
  SubstateValue,
  Utxo,
} from "@tari-project/ootle-ts-bindings";
import { InvalidArgumentError } from "../errors";
import { assertByteLength } from "../helpers/bytes";
import { fromHexStr, toHexStr } from "../helpers/hex";
import { upSubstateValue } from "../helpers/substate";
import { SCALAR_LENGTH } from "./primitives";

/** Substate-id prefix for a stealth/confidential UTXO (`utxo_{resourceHex}_{commitmentHex}`). */
const UTXO_ID_PREFIX = "utxo";

/** Number of hex characters in a 32-byte commitment or resource object key. */
const COMMITMENT_HEX_LENGTH = SCALAR_LENGTH * 2;

/**
 * Compose a stealth UTXO substate id from a resource address and a 32-byte commitment.
 *
 * The id format is `utxo_{resourceHex}_{commitmentHex}`, where `resourceHex` is the
 * resource address with its `resource_` prefix stripped (a bare hex string is accepted
 * verbatim). This is the inverse of {@link commitmentOf} and matches the id the
 * `IndexerProvider.getStealthUtxo` fetch composes, so the spend builder can register a
 * stealth input as a tx input **without** reaching into the concrete indexer client.
 *
 * @param resourceAddress - The resource address (`resource_<hex>`) or a bare 64-char hex string.
 * @param commitment - The output's 32-byte Pedersen commitment.
 * @returns The canonical lowercase `utxo_{resourceHex}_{commitmentHex}` substate id.
 * @throws {InvalidArgumentError} if `resourceAddress` is not a 32-byte resource key or `commitment` is not 32 bytes.
 */
export function stealthUtxoSubstateId(resourceAddress: string, commitment: Uint8Array): string {
  assertByteLength(commitment, SCALAR_LENGTH, "stealthUtxoSubstateId commitment");
  if (!resourceAddress.startsWith("resource_") && resourceAddress.includes("_")) {
    throw new InvalidArgumentError(
      `stealthUtxoSubstateId: expected a "resource_" prefix or bare 64-char hex resource key, got "${resourceAddress}"`,
    );
  }
  const resourceHex = resourceAddress.startsWith("resource_")
    ? resourceAddress.slice("resource_".length)
    : resourceAddress;
  if (resourceHex.length !== COMMITMENT_HEX_LENGTH || !isHex(resourceHex)) {
    throw new InvalidArgumentError(
      `stealthUtxoSubstateId: resourceAddress must be 32 bytes (${COMMITMENT_HEX_LENGTH} hex chars), got ${resourceHex.length}`,
    );
  }
  return `${UTXO_ID_PREFIX}_${resourceHex.toLowerCase()}_${toHexStr(commitment)}`;
}

/** True if `value` is a `{ Utxo: Utxo }` arm of the {@link SubstateValue} union. */
function isUtxoSubstate(value: SubstateValue): value is { Utxo: Utxo } {
  return typeof value === "object" && value !== null && "Utxo" in value;
}

/** True if `s` is a non-empty string of `[0-9a-fA-F]`. */
function isHex(s: string): boolean {
  return s.length > 0 && /^[0-9a-fA-F]+$/.test(s);
}

/**
 * Extract the 32-byte commitment from a UTXO substate id.
 *
 * A UTXO id has exactly three `_`-separated segments, `utxo_{resourceHex}_{commitmentHex}`,
 * and the commitment is the third. Returns `null` if the id is not a UTXO id (wrong
 * prefix, e.g. a component/vault id), does not have exactly three segments, has an empty
 * or non-hex resource segment, or has a commitment segment that is not exactly 32 bytes
 * of hex.
 *
 * The commitment is **never** in the output body — always derive it from the id.
 *
 * @param substateId - The full substate id string.
 * @returns The 32-byte commitment, or `null` if `substateId` is not a valid UTXO id.
 */
export function commitmentOf(substateId: string): Uint8Array | null {
  const parts = substateId.split("_");
  // Expect exactly `utxo`, a hex resource segment, and the 32-byte commitment segment.
  if (parts.length !== 3 || parts[0] !== UTXO_ID_PREFIX) {
    return null;
  }
  const [, resourceHex, commitmentHex] = parts;
  if (resourceHex.length !== COMMITMENT_HEX_LENGTH || !isHex(resourceHex)) {
    return null;
  }
  if (commitmentHex.length !== COMMITMENT_HEX_LENGTH || !isHex(commitmentHex)) {
    return null;
  }
  return fromHexStr(commitmentHex);
}

/** A parsed, spendable UTXO: its commitment (from the id) plus the on-chain output body. */
export interface ParsedUtxo {
  /** 32-byte Pedersen commitment, derived from the substate id via {@link commitmentOf}. */
  commitment: Uint8Array;
  /** The on-chain output body (`public_nonce`, `encrypted_data`, ...). */
  body: OutputBody;
  /** How the output is spent: a one-time spend key, a script, or both. */
  auth: SpendAuthorization;
}

/**
 * Parse a fetched substate into a {@link ParsedUtxo}, or `null` when it is not a
 * live, spendable stealth UTXO.
 *
 * Returns `null` when:
 * - the substate is not the `Utxo` arm of {@link SubstateValue} (e.g. a component/vault),
 * - the UTXO has been spent (`output === null`),
 * - the UTXO is frozen (`is_frozen === true`),
 * - or the substate id does not yield a valid 32-byte commitment.
 *
 * @param substate - The fetched substate response.
 * @param substateId - The substate id the response was fetched by (source of the commitment).
 */
export function parseSubstateUtxo(substate: IndexerGetSubstateResponse, substateId: string): ParsedUtxo | null {
  const value = upSubstateValue(substate);
  if (value === null || !isUtxoSubstate(value)) {
    return null;
  }
  const utxo = value.Utxo;
  // Spent (output cleared) or frozen UTXOs are not spendable.
  if (utxo.output === null || utxo.is_frozen) {
    return null;
  }
  const commitment = commitmentOf(substateId);
  if (commitment === null) {
    return null;
  }
  return { commitment, body: utxo.output.output, auth: utxo.output.auth };
}
