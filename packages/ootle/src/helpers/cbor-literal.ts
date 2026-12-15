//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

// The runtime's `InstructionArg::Literal` variant carries a hex string whose
// bytes are a `tari_bor::encode(value)` payload (CBOR via `ciborium`). The WASM
// signer + engine reject decimal-string Literals: `hashUnsignedTransaction`
// throws `"Odd number of digits"` for odd-length decimals and silently
// re-interprets even-length ones as hex. Every literal must therefore be
// CBOR-encoded by type before being placed in a `Literal`.

import type {
  AccessRule,
  ClaimedOutputTombstoneAddress,
  ComponentAddress,
  InstructionArg,
  NonFungibleAddress,
  NonFungibleId,
  PublishedTemplateAddress,
  RequireRule,
  ResourceAddress,
  RestrictedAccessRule,
  RistrettoPublicKeyBytes,
  RuleRequirement,
  UtxoAddress,
  ValidatorFeePoolAddress,
  VaultId,
} from "@tari-project/ootle-ts-bindings";
import { InvalidArgumentError } from "../errors";
import { assertByteLength } from "./bytes";
import { fromHexStr, toHexStr } from "./hex";

const U64_MASK = (1n << 64n) - 1n;
const I128_MIN = -(1n << 127n);
// RFC 8949 tags 2 and 3: unsigned and negative bignums, the forms `minicbor` uses outside the 64-bit CBOR integer range.
const BIGNUM_TAG_UNSIGNED = 2n;
const BIGNUM_TAG_NEGATIVE = 3n;
const OBJECT_KEY_LEN = 32;
const OBJECT_KEY_HEX_LEN = OBJECT_KEY_LEN * 2;
// A compressed Ristretto point is a bare 32-byte CBOR byte string (untagged).
const PUBLIC_KEY_LEN = 32;
// `PUBLIC_IDENTITY_RESOURCE_ADDRESS`: a transaction signer holds the badge of this resource
// whose id is the signer's public key.
const PUBLIC_IDENTITY_RESOURCE_ADDRESS = "resource_01" + "00".repeat(31);
const U16_MAX = (1n << 16n) - 1n;
// CBOR simple value `null`: how `minicbor` writes `Option::None`.
const CBOR_NULL = 0xf6;

// `tari_template_lib_types::substates::binary_tag` values (the bindings'
// `TariTypeTag` enum). Mirrored locally because the bindings package is CJS and
// its runtime enum value cannot be imported under Node ESM — only its types.
const TAG_COMPONENT_ADDRESS = 128;
const TAG_METADATA = 129;
const TAG_NON_FUNGIBLE_ADDRESS = 130;
const TAG_RESOURCE_ADDRESS = 131;
const TAG_VAULT_ID = 132;
const TAG_CLAIMED_OUTPUT_TOMBSTONE_ADDRESS = 136;
// 137 (`PublishedTemplateAddress`) is engine-internal: a template's `TemplateAddress`
// parameter is an untagged `Hash32`, so `templateAddressLiteral` does not emit it.
const TAG_VALIDATOR_FEE_POOL = 138;
const TAG_UTXO = 141;

// CBOR major types (RFC 8949), pre-shifted into the high 3 bits of the head byte.
const MAJOR_UINT = 0x00;
const MAJOR_NINT = 0x20;
const MAJOR_BYTES = 0x40;
const MAJOR_TEXT = 0x60;
const MAJOR_ARRAY = 0x80;
const MAJOR_MAP = 0xa0;
const MAJOR_TAG = 0xc0;

/**
 * CBOR-encode a value into an `InstructionArg::Literal` by its JavaScript type:
 * `bigint` → `Amount`, `string` → CBOR text, `boolean` → CBOR bool,
 * `Uint8Array` → CBOR byte string. For tagged on-chain addresses use
 * {@link resourceAddressLiteral} / {@link componentAddressLiteral} instead — a
 * raw address string would be encoded as plain text, not a tagged object key.
 *
 * @throws {InvalidArgumentError} if `value` is not one of the supported types.
 */
export function literalArg(value: bigint | string | boolean | Uint8Array): InstructionArg {
  switch (typeof value) {
    case "bigint":
      return amountLiteral(value);
    case "string":
      return stringLiteral(value);
    case "boolean":
      return boolLiteral(value);
    default:
      if (value instanceof Uint8Array) {
        return bytesLiteral(value);
      }
      throw new InvalidArgumentError(`literalArg: cannot CBOR-encode value of type ${typeof value}`);
  }
}

/**
 * CBOR-encode an `Amount` (u128) the way the runtime's `minicbor` codec does:
 * a plain CBOR unsigned integer while the value fits the CBOR integer range
 * (`0..=u64::MAX`), and an RFC 8949 tag-2 unsigned bignum (minimal-length
 * big-endian byte string) above it.
 *
 * Wire-breaking against the pre-0.39 `[lo_u64, hi_u64]` digit-array form —
 * templates built against an older `tari_template_lib` cannot decode this.
 *
 * @throws {InvalidArgumentError} if `value` is negative or overflows u128.
 */
export function amountLiteral(value: bigint): InstructionArg {
  if (value < 0n) {
    throw new InvalidArgumentError(`amountLiteral: amount must be non-negative, got ${value}`);
  }
  if (value >> 128n !== 0n) {
    throw new InvalidArgumentError(`amountLiteral: amount overflows u128: ${value}`);
  }
  const out: number[] = [];
  if (value <= U64_MASK) {
    appendHead(out, MAJOR_UINT, value);
  } else {
    appendBignum(out, BIGNUM_TAG_UNSIGNED, value);
  }
  return literal(out);
}

/**
 * CBOR-encode any integer in `i128::MIN..=u128::MAX` the way `minicbor` encodes `i128`/`u128`:
 * plain CBOR major type 0/1 inside the 64-bit CBOR integer range (`-2^64..=2^64-1`), RFC 8949
 * tag-2 unsigned bignum above `2^64-1`, and RFC 8949 tag-3 negative bignum below `-2^64`.
 *
 * @throws {InvalidArgumentError} if `value < i128::MIN` or `value > u128::MAX`.
 */
export function signedBigintLiteral(value: bigint): InstructionArg {
  if (value >= 0n) {
    return amountLiteral(value);
  }
  if (value < I128_MIN) {
    throw new InvalidArgumentError(`cborLiteral: integer underflows i128: ${value}`);
  }
  const encoded = -1n - value;
  if (encoded <= U64_MASK) {
    return intLiteral(value);
  }
  const out: number[] = [];
  appendBignum(out, BIGNUM_TAG_NEGATIVE, encoded);
  return literal(out);
}

/**
 * Append an RFC 8949 bignum: `Tag(2 | 3, bytes(<minimal big-endian>))`.
 * `minicbor` emits the shortest byte string that represents the magnitude, so
 * `u64::MAX + 1` (or `-2^64 - 1`) is nine bytes, not a zero-padded sixteen.
 */
function appendBignum(out: number[], tag: bigint, magnitude: bigint): void {
  const bytes: number[] = [];
  let rest = magnitude;
  while (rest > 0n) {
    bytes.unshift(Number(rest & 0xffn));
    rest >>= 8n;
  }
  appendHead(out, MAJOR_TAG, tag);
  appendHead(out, MAJOR_BYTES, BigInt(bytes.length));
  appendBytes(out, bytes);
}

/**
 * CBOR-encode a plain integer (Rust `u8`…`u128` / `i8`…`i128`) as a bare CBOR
 * integer. Distinct from {@link amountLiteral} only above the CBOR integer
 * range, where an `Amount` becomes a tag-2 bignum and this throws instead.
 *
 * @throws {InvalidArgumentError} if the magnitude exceeds the 64-bit CBOR
 *   integer range (128-bit bignum encoding is not supported).
 */
export function intLiteral(value: bigint): InstructionArg {
  const out: number[] = [];
  if (value >= 0n) {
    if (value > U64_MASK) {
      throw new InvalidArgumentError(`intLiteral: value exceeds the 64-bit CBOR integer range: ${value}`);
    }
    appendHead(out, MAJOR_UINT, value);
  } else {
    const encoded = -1n - value;
    if (encoded > U64_MASK) {
      throw new InvalidArgumentError(`intLiteral: value exceeds the 64-bit CBOR integer range: ${value}`);
    }
    appendHead(out, MAJOR_NINT, encoded);
  }
  return literal(out);
}

/** CBOR-encode a `String` as a CBOR text string. */
export function stringLiteral(value: string): InstructionArg {
  const out: number[] = [];
  appendText(out, value);
  return literal(out);
}

/** CBOR-encode a `Vec<u8>` as a CBOR byte string. */
export function bytesLiteral(value: Uint8Array): InstructionArg {
  const out: number[] = [];
  appendHead(out, MAJOR_BYTES, BigInt(value.length));
  appendBytes(out, value);
  return literal(out);
}

/** CBOR-encode a `bool` as a CBOR boolean primitive. */
export function boolLiteral(value: boolean): InstructionArg {
  return { Literal: value ? "f5" : "f4" };
}

/**
 * CBOR-encode a `ResourceAddress` as `Tag(131, bytes(32))`. Accepts either the
 * `resource_<hex>` form or the bare 64-hex-char tail.
 *
 * @throws {InvalidArgumentError} if the address body is not 32 bytes (64 hex chars).
 */
export function resourceAddressLiteral(address: ResourceAddress): InstructionArg {
  return objectKeyLiteral(TAG_RESOURCE_ADDRESS, address, "resource_");
}

/**
 * CBOR-encode a `ComponentAddress` as `Tag(128, bytes(32))`. Accepts either the
 * `component_<hex>` form or the bare 64-hex-char tail.
 *
 * @throws {InvalidArgumentError} if the address body is not 32 bytes (64 hex chars).
 */
export function componentAddressLiteral(address: ComponentAddress): InstructionArg {
  return objectKeyLiteral(TAG_COMPONENT_ADDRESS, address, "component_");
}

/**
 * CBOR-encode a `Metadata` map as `Tag(129, Map<text, text>)`. Keys are emitted
 * sorted to match the runtime's `BTreeMap` ordering.
 */
export function metadataLiteral(entries: Record<string, string> | Map<string, string>): InstructionArg {
  const map = entries instanceof Map ? entries : new Map(Object.entries(entries));
  // Sort by UTF-8 byte (= code-point) order to match Rust `BTreeMap<String>`, which the
  // runtime hashes. UTF-16 code-unit order (the default JS string comparison) diverges for
  // astral keys (U+10000+ vs U+E000–U+FFFF), which would reorder the map and change the hash.
  const enc = new TextEncoder();
  const sorted = [...map.entries()].sort(([a], [b]) => compareBytes(enc.encode(a), enc.encode(b)));
  const out: number[] = [];
  appendHead(out, MAJOR_TAG, BigInt(TAG_METADATA));
  appendHead(out, MAJOR_MAP, BigInt(sorted.length));
  for (const [key, value] of sorted) {
    appendText(out, key);
    appendText(out, value);
  }
  return literal(out);
}

/**
 * CBOR-encode a `VaultId` as `Tag(132, bytes(32))`. Accepts either the
 * `vault_<hex>` form or the bare 64-hex-char tail.
 *
 * @throws {InvalidArgumentError} if the address body is not 32 bytes (64 hex chars).
 */
export function vaultIdLiteral(address: VaultId): InstructionArg {
  return objectKeyLiteral(TAG_VAULT_ID, address, "vault_");
}

/**
 * CBOR-encode a template address as an untagged `bytes(32)`, the encoding of a
 * template's `TemplateAddress` (`Hash32`) parameter. Accepts either the
 * `template_<hex>` form or the bare 64-hex-char tail.
 *
 * @throws {InvalidArgumentError} if the address body is not 32 bytes (64 hex chars).
 */
export function templateAddressLiteral(address: PublishedTemplateAddress): InstructionArg {
  return bytesLiteral(objectKeyBytes(address, "template_"));
}

/**
 * CBOR-encode a `ClaimedOutputTombstoneAddress` as `Tag(136, bytes(32))`.
 * Accepts either the `tombstone_<hex>` form or the bare 64-hex-char tail.
 *
 * @throws {InvalidArgumentError} if the address body is not 32 bytes (64 hex chars).
 */
export function claimedOutputTombstoneAddressLiteral(address: ClaimedOutputTombstoneAddress): InstructionArg {
  return objectKeyLiteral(TAG_CLAIMED_OUTPUT_TOMBSTONE_ADDRESS, address, "tombstone_");
}

/**
 * CBOR-encode a `ValidatorFeePoolAddress` as `Tag(138, bytes(32))`. Accepts
 * either the `vnfp_<hex>` form or the bare 64-hex-char tail.
 *
 * @throws {InvalidArgumentError} if the address body is not 32 bytes (64 hex chars).
 */
export function validatorFeePoolAddressLiteral(address: ValidatorFeePoolAddress): InstructionArg {
  return objectKeyLiteral(TAG_VALIDATOR_FEE_POOL, address, "vnfp_");
}

/**
 * CBOR-encode a `RistrettoPublicKeyBytes` as a 32-byte CBOR byte string. A
 * compressed Ristretto point is *not* a tagged value — it is a bare byte string,
 * the same shape {@link bytesLiteral} produces. Accepts a 64-hex-char string or
 * a 32-byte `Uint8Array`; this wrapper exists so the public-key intent and the
 * length check are explicit at the call site.
 *
 * @throws {InvalidArgumentError} if the key is not exactly 32 bytes.
 */
export function publicKeyLiteral(value: RistrettoPublicKeyBytes | Uint8Array): InstructionArg {
  const bytes = typeof value === "string" ? fromHexStr(value) : value;
  assertByteLength(bytes, PUBLIC_KEY_LEN, "publicKeyLiteral");
  return bytesLiteral(bytes);
}

/**
 * CBOR-encode a `NonFungibleAddress` as `Tag(130, [ResourceAddress, NonFungibleId])`.
 * The inner pair is minicbor's struct-as-array layout; the `NonFungibleId` enum
 * is its two-element `[variant_index, [field]]` form.
 *
 * @throws {InvalidArgumentError} if the resource address or id payload is malformed.
 */
export function nonFungibleAddressLiteral(address: NonFungibleAddress): InstructionArg {
  const out: number[] = [];
  appendNonFungibleAddress(out, address);
  return literal(out);
}

/**
 * CBOR-encode a `UtxoAddress` as `Tag(141, [ResourceAddress, UtxoId])`, where the
 * `UtxoId` is the 32-byte commitment byte string.
 *
 * @throws {InvalidArgumentError} if the resource address or id is not 32 bytes.
 */
export function utxoAddressLiteral(address: UtxoAddress): InstructionArg {
  if (!isObject(address)) {
    throw new InvalidArgumentError(`utxoAddressLiteral: expected UtxoAddress object, got ${JSON.stringify(address)}`);
  }
  const out: number[] = [];
  appendHead(out, MAJOR_TAG, BigInt(TAG_UTXO));
  appendHead(out, MAJOR_ARRAY, 2n);
  appendObjectKey(out, TAG_RESOURCE_ADDRESS, address.resource_address, "resource_");
  const id = objectKeyBytes(address.id, "utxo_");
  appendHead(out, MAJOR_BYTES, BigInt(OBJECT_KEY_LEN));
  appendBytes(out, id);
  return literal(out);
}

/**
 * The requirement met by a transaction signed with `publicKey`: holding the public identity
 * badge whose id is that key.
 *
 * @throws {InvalidArgumentError} if the key is not exactly 32 bytes.
 */
export function publicKeyRequirement(publicKey: RistrettoPublicKeyBytes | Uint8Array): RuleRequirement {
  const bytes = typeof publicKey === "string" ? fromHexStr(publicKey) : publicKey;
  assertByteLength(bytes, PUBLIC_KEY_LEN, "publicKey");
  return {
    NonFungibleAddress: { resource_address: PUBLIC_IDENTITY_RESOURCE_ADDRESS, id: { U256: toHexStr(bytes) } },
  };
}

/**
 * The `AccessRule` satisfied by a transaction signed with `publicKey`: the Rust
 * `rule!(public_key(pk))`. Use it wherever an `AccessRule` is expected, e.g.
 * {@link accessRuleLiteral} or `TransactionBuilder.setComponentAccessRules`.
 *
 * @throws {InvalidArgumentError} if the key is not exactly 32 bytes.
 */
export function publicKeyAccessRule(publicKey: RistrettoPublicKeyBytes | Uint8Array): AccessRule {
  return { Restricted: { Require: { Require: publicKeyRequirement(publicKey) } } };
}

/**
 * CBOR-encode an `AccessRule` for a template argument, taking the same JSON shape
 * the bindings and the indexer use. Each enum level is minicbor's
 * `[variant_index, [fields]]` form.
 *
 * A rule the engine refuses to store is rejected here, before the transaction is
 * signed: an empty `AnyOf`/`AllOf`, and an `MOfN` whose count is zero, exceeds its
 * requirements, or lists a requirement twice. One case is left to the engine: a
 * `CallerComponent`/`DirectCallerTemplate` requirement listed beside the badge it
 * stands for.
 *
 * @throws {InvalidArgumentError} if the rule holds an unrecognised variant, a
 *   malformed address, an `MOfN` count outside `u16`, or is one the engine rejects.
 */
export function accessRuleLiteral(rule: AccessRule): InstructionArg {
  const out: number[] = [];
  appendAccessRule(out, rule);
  return literal(out);
}

/**
 * CBOR-encode a list of already-encoded values as one array. This is the shape of
 * a Rust `Vec<T>`, a tuple, and a struct: `minicbor` writes a struct as the array
 * of its fields in `#[n(i)]` order.
 *
 * For a struct, pass {@link noneLiteral} for an unset `Option` field and for any
 * index the struct skips, and leave trailing unset fields out, as the Rust encoder
 * does.
 *
 * @throws {InvalidArgumentError} if an item is not a `Literal` (a workspace or blob
 *   reference cannot be nested inside a value).
 */
export function listLiteral(items: InstructionArg[]): InstructionArg {
  const out: number[] = [];
  appendHead(out, MAJOR_ARRAY, BigInt(items.length));
  items.forEach((item, i) => {
    if (!("Literal" in item)) {
      throw new InvalidArgumentError(`listLiteral: item ${i} is not a Literal: ${JSON.stringify(item)}`);
    }
    appendBytes(out, fromHexStr(item.Literal));
  });
  return literal(out);
}

/**
 * CBOR-encode already-encoded key/value pairs as one map, in the order given. A Rust
 * `BTreeMap` is written in key order: `CborBuilder.map()` sorts the entries for you.
 *
 * @throws {InvalidArgumentError} if a key or value is not a `Literal`.
 */
export function mapLiteral(entries: [key: InstructionArg, value: InstructionArg][]): InstructionArg {
  const out: number[] = [];
  appendHead(out, MAJOR_MAP, BigInt(entries.length));
  entries.forEach((entry, i) => {
    for (const item of entry) {
      if (!("Literal" in item)) {
        throw new InvalidArgumentError(`mapLiteral: entry ${i} holds a non-Literal: ${JSON.stringify(item)}`);
      }
      appendBytes(out, fromHexStr(item.Literal));
    }
  });
  return literal(out);
}

/** CBOR `null`: a Rust `Option::None`. `Some(value)` is the value's own literal, unwrapped. */
export function noneLiteral(): InstructionArg {
  return literal([CBOR_NULL]);
}

/** Append the `[variant_index, [fields]]` head of a minicbor enum with `fields` fields. */
function appendVariant(out: number[], index: number, fields: number): void {
  appendHead(out, MAJOR_ARRAY, 2n);
  appendHead(out, MAJOR_UINT, BigInt(index));
  appendHead(out, MAJOR_ARRAY, BigInt(fields));
}

// Variant indices below match the `#[n(i)]` attributes of the Rust enums in
// `tari_template_lib_types::access_rules`.
function appendAccessRule(out: number[], rule: AccessRule): void {
  if (rule === "AllowAll") {
    appendVariant(out, 0, 0);
  } else if (rule === "DenyAll") {
    appendVariant(out, 1, 0);
  } else if (hasSingleKey(rule) && "Restricted" in rule) {
    appendVariant(out, 2, 1);
    appendRestrictedAccessRule(out, rule.Restricted);
  } else {
    throw new InvalidArgumentError(`accessRuleLiteral: unrecognised AccessRule: ${JSON.stringify(rule)}`);
  }
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasSingleKey(value: unknown): value is object {
  return isObject(value) && Object.keys(value).length === 1;
}

/** The engine's `InvalidAccessRule::EmptyAnyOf`/`EmptyAllOf`. */
function assertNotEmpty(items: unknown[], kind: string): void {
  if (!Array.isArray(items) || items.length === 0) {
    throw new InvalidArgumentError(`accessRuleLiteral: ${kind} must list at least one rule`);
  }
}

function appendRestrictedAccessRule(out: number[], rule: RestrictedAccessRule): void {
  if (!hasSingleKey(rule)) {
    throw new InvalidArgumentError(`accessRuleLiteral: unrecognised RestrictedAccessRule: ${JSON.stringify(rule)}`);
  }
  if ("Require" in rule) {
    appendVariant(out, 0, 1);
    appendRequireRule(out, rule.Require);
  } else if ("AnyOf" in rule || "AllOf" in rule) {
    const rules = "AnyOf" in rule ? rule.AnyOf : rule.AllOf;
    assertNotEmpty(rules, "AnyOf" in rule ? "AnyOf" : "AllOf");
    appendVariant(out, "AnyOf" in rule ? 1 : 2, 1);
    appendHead(out, MAJOR_ARRAY, BigInt(rules.length));
    rules.forEach((inner) => appendRestrictedAccessRule(out, inner));
  } else {
    throw new InvalidArgumentError(`accessRuleLiteral: unrecognised RestrictedAccessRule: ${JSON.stringify(rule)}`);
  }
}

function appendRequireRule(out: number[], rule: RequireRule): void {
  if (!hasSingleKey(rule)) {
    throw new InvalidArgumentError(`accessRuleLiteral: unrecognised RequireRule: ${JSON.stringify(rule)}`);
  }
  if ("Require" in rule) {
    appendVariant(out, 0, 1);
    appendRuleRequirement(out, rule.Require);
  } else if ("AnyOf" in rule || "AllOf" in rule) {
    const requirements = "AnyOf" in rule ? rule.AnyOf : rule.AllOf;
    assertNotEmpty(requirements, "AnyOf" in rule ? "AnyOf" : "AllOf");
    appendVariant(out, "AnyOf" in rule ? 1 : 2, 1);
    appendRuleRequirements(out, requirements);
  } else if ("MOfN" in rule) {
    if (!Array.isArray(rule.MOfN) || rule.MOfN.length !== 2) {
      throw new InvalidArgumentError(`accessRuleLiteral: MOfN must be [count, requirements]: ${JSON.stringify(rule)}`);
    }
    const [m, requirements] = rule.MOfN;
    appendVariant(out, 3, 2);
    appendUint(out, m, "accessRuleLiteral: MOfN count", U16_MAX);
    // The engine's `InvalidAccessRule::ThresholdOutOfRange`.
    if (!Array.isArray(requirements) || m === 0 || m > requirements.length) {
      throw new InvalidArgumentError(
        `accessRuleLiteral: MOfN count ${m} must be between 1 and its ${requirements?.length ?? 0} requirement(s)`,
      );
    }
    appendRuleRequirements(out, requirements, true);
  } else {
    throw new InvalidArgumentError(`accessRuleLiteral: unrecognised RequireRule: ${JSON.stringify(rule)}`);
  }
}

function appendRuleRequirements(out: number[], requirements: RuleRequirement[], distinct = false): void {
  appendHead(out, MAJOR_ARRAY, BigInt(requirements.length));
  // Two requirements are the same when they encode to the same bytes.
  const seen = new Set<string>();
  for (const requirement of requirements) {
    const encoded: number[] = [];
    appendRuleRequirement(encoded, requirement);
    const key = toHexStr(Uint8Array.from(encoded));
    // The engine's `InvalidAccessRule::DuplicateRequirement`.
    if (distinct && seen.has(key)) {
      throw new InvalidArgumentError(
        `accessRuleLiteral: MOfN lists a requirement more than once: ${JSON.stringify(requirement)}`,
      );
    }
    seen.add(key);
    appendBytes(out, encoded);
  }
}

function appendRuleRequirement(out: number[], requirement: RuleRequirement): void {
  if (!hasSingleKey(requirement)) {
    throw new InvalidArgumentError(`accessRuleLiteral: unrecognised RuleRequirement: ${JSON.stringify(requirement)}`);
  }
  if ("Resource" in requirement) {
    appendVariant(out, 0, 1);
    appendObjectKey(out, TAG_RESOURCE_ADDRESS, requirement.Resource, "resource_");
  } else if ("NonFungibleAddress" in requirement) {
    appendVariant(out, 1, 1);
    appendNonFungibleAddress(out, requirement.NonFungibleAddress);
  } else if ("ScopedToComponent" in requirement) {
    appendVariant(out, 2, 1);
    appendObjectKey(out, TAG_COMPONENT_ADDRESS, requirement.ScopedToComponent, "component_");
  } else if ("ScopedToTemplate" in requirement) {
    appendVariant(out, 3, 1);
    appendTemplateAddress(out, requirement.ScopedToTemplate);
  } else if ("CallerComponent" in requirement) {
    appendVariant(out, 4, 1);
    appendObjectKey(out, TAG_COMPONENT_ADDRESS, requirement.CallerComponent, "component_");
  } else if ("DirectCallerTemplate" in requirement) {
    appendVariant(out, 5, 1);
    appendTemplateAddress(out, requirement.DirectCallerTemplate);
  } else {
    throw new InvalidArgumentError(`accessRuleLiteral: unrecognised RuleRequirement: ${JSON.stringify(requirement)}`);
  }
}

/** Append a `TemplateAddress`: an untagged 32-byte `Hash32` (see {@link templateAddressLiteral}). */
function appendTemplateAddress(out: number[], address: string): void {
  appendHead(out, MAJOR_BYTES, BigInt(OBJECT_KEY_LEN));
  appendBytes(out, objectKeyBytes(address, "template_"));
}

function appendNonFungibleAddress(out: number[], address: NonFungibleAddress): void {
  if (!isObject(address)) {
    throw new InvalidArgumentError(
      `nonFungibleAddressLiteral: expected NonFungibleAddress object, got ${JSON.stringify(address)}`,
    );
  }
  appendHead(out, MAJOR_TAG, BigInt(TAG_NON_FUNGIBLE_ADDRESS));
  appendHead(out, MAJOR_ARRAY, 2n);
  appendObjectKey(out, TAG_RESOURCE_ADDRESS, address.resource_address, "resource_");
  appendNonFungibleId(out, address.id);
}

function objectKeyLiteral(tag: number, address: string, prefix: string): InstructionArg {
  const out: number[] = [];
  appendObjectKey(out, tag, address, prefix);
  return literal(out);
}

/** Append `Tag(tag, bytes(32))` for a bech32-style 32-byte `ObjectKey` address. */
function appendObjectKey(out: number[], tag: number, address: string, prefix: string): void {
  const bytes = objectKeyBytes(address, prefix);
  appendHead(out, MAJOR_TAG, BigInt(tag));
  appendHead(out, MAJOR_BYTES, BigInt(OBJECT_KEY_LEN));
  appendBytes(out, bytes);
}

/** Strip an optional address prefix and decode the 32-byte `ObjectKey` body. */
function objectKeyBytes(address: string, prefix: string): Uint8Array {
  if (typeof address !== "string") {
    throw new InvalidArgumentError(`expected "${prefix}" address string, got ${JSON.stringify(address)}`);
  }
  if (!address.startsWith(prefix)) {
    const underscoreIdx = address.indexOf("_");
    if (underscoreIdx !== -1) {
      const actualPrefix = address.slice(0, underscoreIdx + 1);
      throw new InvalidArgumentError(`expected "${prefix}" address prefix, got "${actualPrefix}" in "${address}"`);
    }
  }
  const hex = address.startsWith(prefix) ? address.slice(prefix.length) : address;
  if (hex.length !== OBJECT_KEY_HEX_LEN) {
    throw new InvalidArgumentError(
      `${prefix}address must be 32 bytes (${OBJECT_KEY_HEX_LEN} hex chars), got ${hex.length}`,
    );
  }
  return fromHexStr(hex);
}

/**
 * Append a `NonFungibleId` in minicbor's default enum form: a two-element array
 * `[variant_index, [field]]` (the field itself wrapped in a single-element
 * struct-as-array). Variant indices match the Rust `enum NonFungibleId`:
 * `U256` = 0, `String` = 1, `Uint32` = 2, `Uint64` = 3.
 */
function appendNonFungibleId(out: number[], id: NonFungibleId): void {
  if (!hasSingleKey(id)) {
    throw new InvalidArgumentError(
      `nonFungibleAddressLiteral: unrecognised NonFungibleId variant: ${JSON.stringify(id)}`,
    );
  }
  appendHead(out, MAJOR_ARRAY, 2n);
  if ("U256" in id) {
    appendHead(out, MAJOR_UINT, 0n);
    appendHead(out, MAJOR_ARRAY, 1n);
    const bytes = fromHexStr(id.U256);
    assertByteLength(bytes, OBJECT_KEY_LEN, "NonFungibleId.U256");
    appendHead(out, MAJOR_BYTES, BigInt(OBJECT_KEY_LEN));
    appendBytes(out, bytes);
  } else if ("String" in id) {
    appendHead(out, MAJOR_UINT, 1n);
    appendHead(out, MAJOR_ARRAY, 1n);
    appendText(out, id.String);
  } else if ("Uint32" in id) {
    appendHead(out, MAJOR_UINT, 2n);
    appendHead(out, MAJOR_ARRAY, 1n);
    appendUint(out, id.Uint32, "NonFungibleId.Uint32", (1n << 32n) - 1n);
  } else if ("Uint64" in id) {
    appendHead(out, MAJOR_UINT, 3n);
    appendHead(out, MAJOR_ARRAY, 1n);
    appendUint(out, id.Uint64, "NonFungibleId.Uint64", U64_MASK);
  } else {
    throw new InvalidArgumentError(
      `nonFungibleAddressLiteral: unrecognised NonFungibleId variant: ${JSON.stringify(id)}`,
    );
  }
}

function appendUint(out: number[], value: number, name: string, max: bigint): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new InvalidArgumentError(`${name} must be a non-negative integer, got ${value}`);
  }
  // The MAX_SAFE_INTEGER guard only applies to widths whose maximum exceeds 2^53 (Uint64):
  // the binding types the id as a JS number, so a value above MAX_SAFE_INTEGER has already
  // lost precision and a U256/String id is the right fix. For a narrower width (Uint32, max
  // 2^32-1) the accurate bound is the per-width maximum below — checking MAX_SAFE_INTEGER
  // first would wrongly tell a caller with an out-of-range Uint32 to use a U256/String id.
  if (max > BigInt(Number.MAX_SAFE_INTEGER) && value > Number.MAX_SAFE_INTEGER) {
    throw new InvalidArgumentError(
      `${name} value ${value} exceeds Number.MAX_SAFE_INTEGER (2^53-1) and cannot be encoded ` +
        `without precision loss — the binding types this id as a JS number. Use a U256/String id for large values.`,
    );
  }
  const n = BigInt(value);
  if (n > max) {
    throw new InvalidArgumentError(`${name} value ${value} exceeds its maximum of ${max}`);
  }
  appendHead(out, MAJOR_UINT, n);
}

function appendText(out: number[], value: string): void {
  const utf8 = new TextEncoder().encode(value);
  appendHead(out, MAJOR_TEXT, BigInt(utf8.length));
  appendBytes(out, utf8);
}

/**
 * Append a byte sequence to the accumulator without the `push(...spread)`
 * argument-count limit, which overflows the stack at ~100k+ elements.
 *
 * Pre-grows `out` to its final length in one step so large appends don't pay
 * for repeated dynamic resizing under the hood, then fills by index.
 */
function appendBytes(out: number[], bytes: ArrayLike<number>): void {
  const base = out.length;
  out.length = base + bytes.length;
  for (let i = 0; i < bytes.length; i++) {
    out[base + i] = bytes[i];
  }
}

/** Lexicographically compare two byte arrays (shorter-is-less on a common prefix). */
export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) {
      return a[i] < b[i] ? -1 : 1;
    }
  }
  return a.length - b.length;
}

/** Append a CBOR head: the `major`-typed initial byte plus minimal-length argument `n`. */
function appendHead(out: number[], major: number, n: bigint): void {
  if (n < 24n) {
    out.push(major | Number(n));
  } else if (n < 1n << 8n) {
    out.push(major | 24, Number(n));
  } else if (n < 1n << 16n) {
    out.push(major | 25, Number((n >> 8n) & 0xffn), Number(n & 0xffn));
  } else if (n < 1n << 32n) {
    out.push(
      major | 26,
      Number((n >> 24n) & 0xffn),
      Number((n >> 16n) & 0xffn),
      Number((n >> 8n) & 0xffn),
      Number(n & 0xffn),
    );
  } else {
    out.push(
      major | 27,
      Number((n >> 56n) & 0xffn),
      Number((n >> 48n) & 0xffn),
      Number((n >> 40n) & 0xffn),
      Number((n >> 32n) & 0xffn),
      Number((n >> 24n) & 0xffn),
      Number((n >> 16n) & 0xffn),
      Number((n >> 8n) & 0xffn),
      Number(n & 0xffn),
    );
  }
}

function literal(bytes: number[]): InstructionArg {
  return { Literal: toHexStr(Uint8Array.from(bytes)) };
}
