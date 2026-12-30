# Changelog

All notable changes to `@tari-project/ootle` are documented here.

## 0.24.0

### Changed

- Targets Tari Ootle 0.58.0 (`ootle-ts-bindings` 1.66.3, `ootle-wasm` 0.58.0, `ootle-wasm-bor` 0.58.0).
  `indexer-client` (1.14) and `wallet_jrpc_client` (1.29) are unchanged. No API changes.
- `sealTransaction` (via `ootle-wasm`) refuses to seal a transaction carrying an authorization signature that
  does not verify, and the WASM signing functions refuse an all-zero secret key. Signing the same transaction
  again with a key replaces that key's earlier signature instead of adding a second one.
- A stealth UTXO whose `auth` has a condition tree (`Script` or `KeyAndScript`) does not count toward an
  account's balance, even when unspent, because another party may be able to spend it. Code that totals
  owned stealth UTXOs itself should skip them.

## 0.23.0

### Changed

- Targets Tari Ootle 0.57.0 (`ootle-ts-bindings` 1.66.2, `ootle-wasm` 0.57.0, `ootle-wasm-bor` 0.57.0).
  `indexer-client` (1.14) and `wallet_jrpc_client` (1.29) are unchanged. No API changes.
- The WASM stealth statement functions accept revealed amounts up to `2^128 - 1` (was `2^64 - 1`), and the
  engine commits revealed amounts at full `Amount` width, so stealth transfers can reveal amounts above u64.
- Picks up upstream binding fixes: CBOR tag decoding for `ConfidentialOutput` and `BucketId`, the 64-byte
  destination tag limit in the `OotleAddress` codec, and `SubstateNotFound`/`Abort` in reject reasons.

## 0.22.0

### BREAKING — `Provider.getSubstate` throws `SubstateNotFoundError` for a missing substate

`Provider.getSubstate` now documents what it does when the substate is missing: it throws the new
`SubstateNotFoundError`, which carries `substateId` and `version`, with the provider's own error as `cause`.
This also applies when the version asked for has been spent. Any other failure is thrown as before.
Implementations of `Provider` must throw it, and callers can test for it with `instanceof` instead of
reading the message or HTTP status.

`getVaultIdsForAccount` returns `[]` only on `SubstateNotFoundError`. It re-throws every other error,
including a plain error whose message says "not found".

### Changed

- `TransactionBuilder.buildUnsignedTransaction()` throws `InvalidArgumentError` when `min_epoch` exceeds
  `max_epoch`; it never threw before. The window is checked only there and in `withUnsignedTransaction`, so
  `withMinEpoch` and `withMaxEpoch` may be called in either order. Code that inspects a half-built
  transaction with an inverted window must read `max_epoch` through the new getter instead.
- `saveVar("")`, `allocateAddress(type, "")` and `parseWorkspaceStringKey` with an empty variable name
  (`""`, `".0"`) throw `InvalidArgumentError`. Before, an empty name was accepted when written and read.
- `commitmentOf` returns `null` unless the id has exactly three segments, `utxo_{resourceHex}_{commitmentHex}`,
  with a non-empty hex resource segment.
- `WalletStealthAuthorizer.fromSpec` builds its default `WasmStealthCrypto` for the transaction's network.
- `createOutput`, `StealthTransfer` and `generateOutputsStatement` throw `InvalidArgumentError` for a stealth
  output whose `amount` is not positive, whose `minimumValuePromise` is outside `[0, amount]`, or whose
  `resourceViewKey` is not 32 bytes. `StealthTransfer` also rejects an output for a different resource.
- `microTariString` throws for an amount above u128, as `amountLiteral` already did.

### Added

- `TransactionBuilder.maxEpoch` returns the `max_epoch` set so far, without the window check.
- `OotleWallet.getViewSecret()` and `OotleWallet.addStealthSignature()` delegate to the default signer, and
  throw `SignerError` when it does not support them.

### Fixed

- `watchTransaction` throws `TransactionRejectedError` for a `Rejected` result instead of polling until it
  times out. `classifyOutcome` maps it to `{ outcome: "Reject" }`.
- `watchTransaction` keeps polling on a `Finalized` result whose `final_decision` is `null`, instead of
  throwing `TransactionRejectedError`.
- `OotleError` subclasses keep their class name in `error.name` after bundling.
- Signers no longer share public key buffers with callers: `ExternalKeySigner` copies the key it is given,
  and `getPublicKey()` on it, `EphemeralKeySigner`, `SecretKeyWallet` and `WalletDaemonSigner` returns a
  copy. `SecretKeyWallet` also copies its secret keys and checks the length of `addStealthSignature` inputs.
- `WalletDaemonSigner` shares one account-info request between concurrent `getAddress()` /
  `getPublicKey()` calls.
- WebAuthn registration encodes a non-ASCII app name as UTF-8, and malformed base64 challenges or
  credential IDs throw `SignerError`.

## 0.21.0

### Added

- `CborBuilder` builds struct, enum, list and map arguments for templates: `CborBuilder.struct().field(index, value)`,
  `CborBuilder.variant(index).field(index, value)`, `CborBuilder.array(items)` and
  `CborBuilder.map().entry(key, value)`, which writes entries in a fixed order. Fields are set by their
  `#[n(i)]` index, builders nest, and `finish()` on the outermost returns the argument. `cborLiteral(value)`
  encodes one value by its JavaScript type.
- `AccessRuleBuilder` builds an `AccessRule` from `requirement.*` conditions with `anyOf`, `allOf`, `mOfN`, `and`
  and `or`. `build()` returns the rule object and `toLiteral()` the encoded argument; a builder can be passed
  straight to a `CborBuilder` field.

## 0.20.1

### Added

- `accessRuleLiteral` CBOR-encodes an `AccessRule` for a template argument, and `publicKeyAccessRule`
  builds the rule satisfied by a signer key (the Rust `rule!(public_key(pk))`).
- `listLiteral` joins already-encoded literals into one CBOR array, the shape of a Rust `Vec`, tuple or
  struct, and `noneLiteral` is `Option::None`. Together they encode a struct argument field by field.

### Fixed

- `generateOutputsStatement` now builds a balanced statement. It sets the inputs statement's revealed
  amount to the sum of the stealth outputs plus the revealed output (it was `0`, so the balance proof
  failed validation), and validates the statement with `crypto.validateTransfer` before returning it.
  It now throws if that validation fails.

## 0.20.0

### Changed

- Targets Tari Ootle 0.56.0 (`ootle-ts-bindings` 1.66.1, `ootle-wasm` 0.56.0, `ootle-wasm-bor` 0.56.0),
  which picks up upstream hardening and decoding fixes (bounded sequence deserialization, CBOR tag
  decoding for `NonFungibleAddress`/`Utxo`/`ValidatorNodeFeePool`, stealth output validation).
  `indexer-client` (1.14) and `wallet_jrpc_client` (1.29) are unchanged. No API changes.

## 0.19.1

### Fixed

- `@tari-project/ootle` loads in Node again. 0.19.0 failed on import with "does not provide an export
  named 'transactionBody'" (or `ERR_MODULE_NOT_FOUND`), because it re-exported `transactionBody` and
  `transactionSchemaVersion` from `@tari-project/ootle-ts-bindings`, which Node cannot load as an ES
  module. Both helpers are now defined in this package, with the same signatures. Bundled (browser)
  builds were not affected.

## 0.19.0

### BREAKING — Tari Ootle 0.55 (transaction schema V2)

Targets Tari Ootle 0.55.0 (`ootle-ts-bindings` 1.66, `ootle-wasm` 0.55.0, `ootle-wasm-bor` 0.55.0,
`indexer-client` 1.14, `wallet_jrpc_client` 1.29). Signed transactions are now schema V2: every
authorization commits to the whole authorizer set (the public key of every authorizer), and the
mempool rejects authorizations that are not in ascending key order.

- `Signer.signTransaction(tx, sealPublicKey, authorizers)` takes the full authorizer set, and
  `Signer.addStealthSignature`'s `ctx` carries it as `authorizers`. Custom signers must pass it
  to the WASM functions (`encodeAuthorizerSet(authorizers)`).
- New optional `Signer.getAuthorizerPublicKeys()` for a signer that authorizes with keys other than
  `getPublicKey()`.
- `signTransaction(signers, tx)` collects the set from every signer before any of them signs, and
  seals the signatures in ascending key order. It throws `SignerError` when the signatures are not
  exactly one per authorizer key.
- `OotleWallet.authorizeTransaction` takes the authorizer set; `authorizeTransactionAll` defaults it
  to every registered provider's key.
- `signTransaction` now returns a `{ V2: ... }` transaction. Read it with `transactionBody` (now
  re-exported, with `transactionSchemaVersion`) instead of `.V1`.
- Stealth: the authorizer reads each input's one-time spend public key from the UTXO's spend
  authorization (`ParsedUtxo.auth`). An external co-signer of a stealth transfer must be declared
  with `AuthorizedTransfer.addAuthorizer(publicKey)` before signing; `getAuthorizerPublicKeys()`
  returns the set it signs over.
- `WalletDaemonSigner.signTransaction` forwards the set as `authorizers`.

### Added

- New exports `canonicalAuthorizers`, `encodeAuthorizerSet` and `collectAuthorizers`.
- `TransactionBuilder.setComponentAccessRules` and `setComponentOwnerRule` for the new
  `SetComponentAccessRules` / `SetComponentOwnerRule` instructions (0.55).

## 0.18.0

### Added

- `estimatedFee(receipt)` returns the fee to submit a dry-run transaction at: the dry run's charge
  plus `FEE_ESTIMATE_ALLOWANCE` (12 µTari), matching the engine's `FeeReceipt::required_fees` and the
  Rust, Go and wallet-daemon clients. Submitting at the raw charge leaves no margin for the metering
  drift a different fee causes, and an underpaid transaction is rejected outright.
- `feesCharged(receipt)` returns the raw charge (the sum of the cost breakdown).

## 0.17.0

### Changed

- Targets Tari Ootle 0.53.5 (`ootle-wasm` 0.53.5, `ootle-wasm-bor` 0.53.5), which picks up upstream
  CBOR decoding fixes (max decode depth, enum/type deserialization). No API changes.

## 0.16.0

### Changed

- Targets Tari Ootle 0.53.3 (`ootle-wasm` 0.53.3, `ootle-wasm-bor` 0.53.3), whose `FeeBreakdown`
  decoding keeps rows in wire order instead of rejecting receipts with out-of-order fee sources.

## 0.15.0

### BREAKING — Tari Ootle 0.53

Targets Tari Ootle 0.53.0 (`ootle-ts-bindings` 1.65, `ootle-wasm` 0.53.0, `ootle-wasm-bor` 0.53.0).
A pre-0.53 SDK cannot decode definitions of templates built with `tari_template_lib` 0.40.

- `TransactionBuilder.claimBurn(claim)` drops its `outputData` argument; `ClaimBurnOutputData` is
  gone from the bindings (0.52).
- Template definition `Type` gains `WellKnown` (`WellKnownType`) for `tari_template_lib` types such as
  `Bucket` and `Amount` (0.53).

## 0.14.0

### BREAKING — Tari Ootle 0.50 (protocol V1)

Targets Tari Ootle 0.50.0 (`ootle-ts-bindings` 1.63, `ootle-wasm` 0.50.0, `ootle-wasm-bor` 0.50.0).

- Template definitions are now `TemplateDef.V2` (`TemplateDefV2`). Each function carries a `kind`
  (`"Function"`, `{ Method: "Ref" | "RefMut" }` or `{ Migration: { from } }`) in place of `is_mut` /
  `is_migration`.
- `AbortReason` gains `InputLoadTooLarge`.

## 0.13.0

### Added

- `ExternalKeySigner`: a `Signer` for a key held outside JavaScript (an HSM, an MPC vault, a hardware
  wallet). The caller's `sign(hash)` returns a 64-byte sr25519 signature, which the SDK verifies with
  `attachTransactionSignature` before using it; a bad signature, or an error from `sign`
  itself, throws `SignerError`.

## 0.12.0

### BREAKING — Tari Ootle 0.49 (testnet reset)

Targets Tari Ootle 0.49.1 (`ootle-ts-bindings` 1.62, `ootle-wasm` 0.49.1, `indexer-client` 1.13,
`wallet_jrpc_client` 1.28). Transactions from earlier SDKs are not accepted by a 0.49 network, nor the
reverse.

- **sr25519 signatures.** `TransactionSignature.signature` is a 64-byte sr25519 signature (hex), not a
  `{ public_nonce, signature }` Schnorr pair. `buildTransactionSignature(publicKey, signature)` takes the
  64 bytes.
- **Main signer.** `UnsignedTransactionV1.is_seal_signer_authorized` is replaced by `main_signer`.
  `TransactionBuilder` defaults it to `"None"` and gains `withMainSigner`. `signTransaction` replaces
  `"None"` with the first signer's key via the new `resolveMainSigner`, which is what the engine used to do.
  Every signature covers the main signer, so a co-signer must sign after it is settled.
- **The indexer serves values CBOR-encoded.** `upSubstateValue` decodes, and the new `decodeSubstateValue`,
  `decodeExecuteResult`, `decodeTransactionReceipt`, `decodeEvent`, `decodeResource` and `decodeUtxo`
  (backed by the new `@tari-project/ootle-wasm-bor` dependency) decode the rest, e.g. a
  `fetchSubstates` entry's `value` or a finalized result's `execution_result`. `classifyOutcome` decodes
  `execution_result` itself.
- **Stealth spend keys derive from the view key** (`c = H(network || v·R)`).
  `StealthCryptoProvider.stealthDhSecret` / `SignerStealthCrypto.stealthDhSecret` take the view secret, and
  `Signer.addStealthSignature` receives it as `ctx.viewSecret`.

### Added

- `TransactionBuilder.authorizeProof`, `dropProofAuthorization` and `withAuthorizedProof`: a proof now
  authorizes only inside a window the caller opens, and the window lends one hop.

### BREAKING — stealth API replaced

The placeholder stealth API has been **replaced** with a real, WASM-backed
confidential-transfer implementation. This is the single breaking change in the
stealth port and is acceptable at `0.1.0`: the previous stub API never produced a
valid on-chain transfer (it emitted a non-existent `deposit_stealth` `CallMethod`
with hand-stringified JSON), so no working code depended on it.

**Removed** (deleted stub interfaces/types — they had no functioning implementation):

- `StealthOutput`, `StealthOutputStatementFactory`, `InputDecryptor`, `StealthSigner`
- `OutputMaskProvider`, `DiffieHellmanKdfKeyProvider`, `WalletKeyProvider`
- the old `StealthTransfer` builder shape (`.from().to().build()`) and its
  `StealthTransferSpec` / `StealthTransferStatement` shapes

`OotleWallet.registerKeyProvider` / `getKeyProvider` now constrain providers to
`Signer` (the real requirement) instead of `WalletKeyProvider & Signer`. Stealth
capabilities are optional methods on `Signer` (`getViewSecret`, `addStealthSignature`).

**Added** (the new public stealth surface, exported from the package root):

- Builder + authorizer: `StealthTransfer`, `WalletStealthAuthorizer`,
  `patchStealthStatement`, `StealthTransferSpec`, `StealthTransferState`,
  `WalletStealthAuthorizerOptions`
- Crypto seam: `StealthCryptoProvider`, `WasmStealthCrypto`, `signBalanceProof`
- Domain types: `Mask`, `EncryptedData`, `createOutput`, `Output`, `OutputInit`,
  `DecryptedData`, `StealthInput`, `BalanceProofSignature`, `StealthInputsStatement`,
  `StealthOutputsStatement`, `StealthTransferStatement`, `compactJson`
- Receive / provider helpers: `decryptOwnedUtxo`, `decryptInputData`,
  `generateOutputsStatement`, `parseSubstateUtxo`, `commitmentOf`,
  `stealthUtxoSubstateId`, `ParsedUtxo`, `DecryptInputOptions`

The new send flow is **build → prepare → authorize/sign → seal + watch**; see the
[Stealth Transfers guide](../../docs/src/content/docs/advanced/stealth-transfers.md).
