//   Copyright 2026 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

// The indexer serves engine values in their CBOR encoding, as base64 strings. These wrap the
// `@tari-project/ootle-wasm-bor` decoders, which turn one into its JSON in the shape of the
// binding type of the same name, and raise a typed error when the bytes do not decode.

import type {
  Event,
  ExecuteResult,
  Resource,
  SubstateValue,
  TransactionReceipt,
  Utxo,
} from "@tari-project/ootle-ts-bindings";
import {
  decodeEvent as wasmDecodeEvent,
  decodeExecuteResult as wasmDecodeExecuteResult,
  decodeResource as wasmDecodeResource,
  decodeSubstateValue as wasmDecodeSubstateValue,
  decodeTransactionReceipt as wasmDecodeTransactionReceipt,
  decodeUtxo as wasmDecodeUtxo,
} from "@tari-project/ootle-wasm-bor";
import { CryptoBridgeError } from "../errors";

const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

/**
 * Parses engine JSON while preserving bare integers outside IEEE-754 safe-integer bounds
 * (`|n| > 2^53 - 1`, such as large `u64` fee breakdown or `minimum_value_promise` values)
 * as exact `bigint`s rather than rounding them to `number`. Safe integers stay `number`.
 */
function parseLosslessJson<T>(json: string): T {
  if (!/\d{16}/.test(json)) {
    return JSON.parse(json) as T;
  }

  let sentinelPrefix = "__ootleBigInt:";
  while (json.includes(sentinelPrefix)) {
    sentinelPrefix = `_${sentinelPrefix}`;
  }

  let out = "";
  let cursor = 0;
  let i = 0;
  let replacedAny = false;

  while (i < json.length) {
    const ch = json.charCodeAt(i);
    if (ch === 0x22 /* " */) {
      i += 1;
      while (i < json.length) {
        const strCh = json.charCodeAt(i);
        if (strCh === 0x5c /* \ */) {
          i += 2;
        } else if (strCh === 0x22 /* " */) {
          i += 1;
          break;
        } else {
          i += 1;
        }
      }
      continue;
    }

    if (ch === 0x2d /* - */ || isAsciiDigit(ch)) {
      const start = i;
      if (ch === 0x2d) i += 1;
      const digitsStart = i;
      while (i < json.length && isAsciiDigit(json.charCodeAt(i))) {
        i += 1;
      }
      const digitsLen = i - digitsStart;
      const next = i < json.length ? json.charCodeAt(i) : 0;
      const isFloat = next === 0x2e /* . */ || next === 0x65 /* e */ || next === 0x45; /* E */
      if (isFloat) {
        i += 1;
        while (i < json.length) {
          const fc = json.charCodeAt(i);
          if (isAsciiDigit(fc) || fc === 0x2b || fc === 0x2d || fc === 0x65 || fc === 0x45 || fc === 0x2e) {
            i += 1;
          } else {
            break;
          }
        }
        continue;
      }
      if (digitsLen >= 16) {
        const token = json.slice(start, i);
        const value = BigInt(token);
        if (value > MAX_SAFE_BIGINT || value < MIN_SAFE_BIGINT) {
          out += `${json.slice(cursor, start)}"${sentinelPrefix}${token}"`;
          cursor = i;
          replacedAny = true;
        }
      }
      continue;
    }

    i += 1;
  }

  if (!replacedAny) {
    return JSON.parse(json) as T;
  }
  out += json.slice(cursor);
  return JSON.parse(out, (_key, value: unknown) =>
    typeof value === "string" && value.startsWith(sentinelPrefix) ? BigInt(value.slice(sentinelPrefix.length)) : value,
  ) as T;
}

function decodeWith<T>(name: string, decode: (encoded: string) => string, encoded: string): T {
  let json: string;
  try {
    json = decode(encoded);
  } catch (cause) {
    throw new CryptoBridgeError(`${name}: value is not a valid CBOR encoding: ${String(cause)}`, {
      cause,
      context: name,
    });
  }
  return parseLosslessJson<T>(json);
}

/** Decodes a base64 CBOR `SubstateValue`, as in `SubstateState.up.substate` and `EncodedSubstate.value`. */
export function decodeSubstateValue(encoded: string): SubstateValue {
  return decodeWith("decodeSubstateValue", wasmDecodeSubstateValue, encoded);
}

/** Decodes a base64 CBOR `ExecuteResult`, as in a finalized transaction's `execution_result`. */
export function decodeExecuteResult(encoded: string): ExecuteResult {
  return decodeWith("decodeExecuteResult", wasmDecodeExecuteResult, encoded);
}

/** Decodes a base64 CBOR `TransactionReceipt`, as served by `/transaction-receipts`. */
export function decodeTransactionReceipt(encoded: string): TransactionReceipt {
  return decodeWith("decodeTransactionReceipt", wasmDecodeTransactionReceipt, encoded);
}

/** Decodes a base64 CBOR `Event`, as served by the transaction event query and stream. */
export function decodeEvent(encoded: string): Event {
  return decodeWith("decodeEvent", wasmDecodeEvent, encoded);
}

/** Decodes a base64 CBOR `Resource`, as served by `/resources/{address}`. */
export function decodeResource(encoded: string): Resource {
  return decodeWith("decodeResource", wasmDecodeResource, encoded);
}

/** Decodes a base64 CBOR `Utxo`, as served by `/utxos`. */
export function decodeUtxo(encoded: string): Utxo {
  return decodeWith("decodeUtxo", wasmDecodeUtxo, encoded);
}
