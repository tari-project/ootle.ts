//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

// The ONLY file in the stealth module that imports `@tari-project/ootle-wasm`.
// Everything else depends on the `StealthCryptoProvider` interface so tests can inject
// a fake. Keep it that way — do not import WASM elsewhere under `stealth/`.

import {
  createStealthOutputWitness,
  generateStealthOutputsStatement,
  buildStealthInputsStatement,
  generateStealthBalanceProofSignature,
  validateBalanceProofSignature as wasmValidateBalanceProofSignature,
  validateStealthTransfer,
  encryptedDataDhKdfAead,
  unblindOutput as wasmUnblindOutput,
  aggregateInputMasks as wasmAggregateInputMasks,
  stealthDhSecret as wasmStealthDhSecret,
  parseOotleAddress,
} from "@tari-project/ootle-wasm";
import type { StealthCryptoProvider } from "./crypto-provider";
import { InvalidArgumentError } from "../errors";
import { assertByteLength } from "../helpers/bytes";
import { Mask, SCALAR_LENGTH, type DecryptedData, type Output, type RevealedOutput } from "./primitives";
import {
  BalanceProofSignature,
  StealthInput,
  StealthInputsStatement,
  StealthOutputsStatement,
  StealthTransferStatement,
} from "./statements";
import { Network } from "../network";

/** Compare two optional 32-byte buffers for byte equality. */
function sameOptionalBytes(a: Uint8Array | undefined, b: Uint8Array | undefined): boolean {
  if (a === undefined && b === undefined) {
    return true;
  }
  if (a === undefined || b === undefined || a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

/**
 * Concatenate `n` 32-byte scalars into one `32·n` buffer (the WASM convention for
 * mask/commitment lists). Validates each entry is exactly 32 bytes.
 */
function concatScalars(scalars: Uint8Array[], what: string): Uint8Array {
  const out = new Uint8Array(scalars.length * SCALAR_LENGTH);
  for (let i = 0; i < scalars.length; i++) {
    const s = scalars[i];
    assertByteLength(s, SCALAR_LENGTH, `${what}[${i}]`);
    out.set(s, i * SCALAR_LENGTH);
  }
  return out;
}

/**
 * The covenant claims the balance proof binds. This SDK never spends a covenant-gated
 * (script-path) input, so every envelope it builds carries `covenant_claims: []` — see
 * `StealthTransferStatement.toCompactJson` — and the signature must bind that same empty list.
 */
const NO_COVENANT_CLAIMS = "[]";

/**
 * The real `StealthCryptoProvider`, backed by `@tari-project/ootle-wasm@0.42.0`.
 *
 * Marshals between the step-02 domain types (`Mask`, `Output`, statements) and the raw
 * WASM ABI (snake_case result fields, positional args, raw `Uint8Array`s/`bigint`s).
 * Async signatures wrap synchronous WASM calls — see {@link StealthCryptoProvider}.
 */
export class WasmStealthCrypto implements StealthCryptoProvider {
  /**
   * The network byte fed to the WASM output-witness and DH calls. Defaults to
   * {@link Network.LocalNet}; pass the target network for non-local transfers.
   */
  private readonly network: Network;

  public constructor(network: Network = Network.LocalNet) {
    this.network = network;
  }

  public async generateOutputsStatement(
    specs: Output[],
    revealedOutput: RevealedOutput | null,
  ): Promise<{ statement: StealthOutputsStatement; outputMask: Mask }> {
    // All outputs in a single statement target the same resource and must agree on
    // `resourceViewKey` (either all omitted, or all carrying the same 32-byte view key).
    let resourceViewKey: Uint8Array | undefined;
    if (specs.length > 0) {
      const firstKey = specs[0].resourceViewKey;
      if (firstKey !== undefined) {
        assertByteLength(firstKey, SCALAR_LENGTH, "Output.resourceViewKey");
        resourceViewKey = new Uint8Array(firstKey);
      }
      for (let i = 1; i < specs.length; i++) {
        const nextKey = specs[i].resourceViewKey;
        if (nextKey !== undefined) {
          assertByteLength(nextKey, SCALAR_LENGTH, "Output.resourceViewKey");
        }
        if (!sameOptionalBytes(resourceViewKey, nextKey)) {
          throw new InvalidArgumentError(
            "WasmStealthCrypto.generateOutputsStatement: all outputs in a statement must share the same resourceViewKey",
          );
        }
      }
    }

    // One witness JSON string per output (incl. change). Collect the raw strings and
    // wrap them into a JSON array by **string concatenation** — never JSON.parse +
    // re-stringify: the witness carries u64 amounts that can exceed 2^53 and would be
    // silently corrupted by a round-trip through JS numbers.
    const witnesses = specs.map((spec) => this.outputWitness(spec));
    const witnessesJson = `[${witnesses.join(",")}]`;

    // The WASM encodes "no revealed output" as a zero amount, for which it ignores the receiver.
    let revealedAmount = 0n;
    let revealedReceiver: Uint8Array = new Uint8Array(SCALAR_LENGTH);
    if (revealedOutput !== null) {
      if (revealedOutput.amount <= 0n) {
        throw new InvalidArgumentError(
          `revealed output amount must be positive (got ${revealedOutput.amount.toString()}); pass null for no revealed output`,
        );
      }
      assertByteLength(revealedOutput.receiver, SCALAR_LENGTH, "revealed output receiver");
      revealedAmount = revealedOutput.amount;
      revealedReceiver = revealedOutput.receiver;
    }
    const result = generateStealthOutputsStatement(witnessesJson, revealedAmount, revealedReceiver);
    try {
      const aggregatedOutputMask = result.aggregated_output_mask;
      assertByteLength(aggregatedOutputMask, SCALAR_LENGTH, "StealthOutputsResult.aggregated_output_mask");

      return {
        statement: StealthOutputsStatement.fromJSON(result.statement_json, resourceViewKey),
        outputMask: Mask.fromBytes(aggregatedOutputMask),
      };
    } finally {
      result.free();
    }
  }

  /** Build a single output witness JSON via WASM, mapping an {@link Output} spec. */
  private outputWitness(spec: Output): string {
    // The destination is an Ootle account address; recover its account + view public
    // keys for the witness.
    const parsed = parseOotleAddress(spec.destination);
    try {
      if (parsed.network !== this.network) {
        throw new InvalidArgumentError(
          `destination address network (0x${parsed.network.toString(16)}) does not match WasmStealthCrypto network (0x${this.network.toString(16)})`,
        );
      }

      // `payTo` defaults (in `createOutput`) to `{ StealthPublicKey: {} }`; the WASM takes
      // `pay_to_json = null` for that default one-time stealth spend key. Only serialise a
      // non-default spend condition.
      const payToJson = isDefaultPayTo(spec.payTo) ? null : JSON.stringify(spec.payTo);
      const memoJson = spec.memo !== undefined ? JSON.stringify(spec.memo) : null;
      // `resourceViewKey` is passed through verbatim; a non-null value makes
      // `generateStealthOutputsStatement` emit the ElGamal viewable-balance proof.
      const resourceViewKey = spec.resourceViewKey ?? null;

      return createStealthOutputWitness(
        this.network,
        parsed.owner_key,
        parsed.view_key,
        spec.amount,
        spec.resourceAddress,
        resourceViewKey,
        memoJson,
        payToJson,
        spec.minimumValuePromise,
      );
    } finally {
      parsed.free();
    }
  }

  public async buildInputsStatement(inputs: StealthInput[], revealedAmount: bigint): Promise<StealthInputsStatement> {
    // Concat the inputs' 32-byte commitments (empty buffer for a revealed-only spend).
    const commitmentsConcat = concatScalars(
      inputs.map((i) => i.commitment),
      "input commitment",
    );
    const statementJson = buildStealthInputsStatement(commitmentsConcat, revealedAmount);
    return new StealthInputsStatement(inputs, revealedAmount, statementJson);
  }

  public async generateBalanceProofSignature(
    inputMask: Mask,
    outputMask: Mask,
    inputsStatementJson: string,
    outputsStatementJson: string,
  ): Promise<BalanceProofSignature> {
    const result = generateStealthBalanceProofSignature(
      inputMask.toBytes(),
      outputMask.toBytes(),
      inputsStatementJson,
      outputsStatementJson,
      NO_COVENANT_CLAIMS,
    );
    try {
      // Validate at the wrapper boundary — silent truncation produces invalid on-chain
      // signatures. The BalanceProofSignature constructor also enforces these.
      const publicNonce = result.public_nonce;
      const signature = result.signature;
      assertByteLength(publicNonce, SCALAR_LENGTH, "balance proof public_nonce");
      assertByteLength(signature, SCALAR_LENGTH, "balance proof signature");
      return new BalanceProofSignature(publicNonce, signature);
    } finally {
      result.free();
    }
  }

  public async validateBalanceProofSignature(
    proof: BalanceProofSignature,
    inputsStatementJson: string,
    outputsStatementJson: string,
  ): Promise<boolean> {
    return wasmValidateBalanceProofSignature(
      proof.publicNonce,
      proof.signature,
      inputsStatementJson,
      outputsStatementJson,
      NO_COVENANT_CLAIMS,
    );
  }

  public async deriveAeadKey(privateKey: Uint8Array, publicKey: Uint8Array): Promise<Uint8Array> {
    assertByteLength(privateKey, SCALAR_LENGTH, "deriveAeadKey privateKey");
    assertByteLength(publicKey, SCALAR_LENGTH, "deriveAeadKey publicKey");
    const key = encryptedDataDhKdfAead(privateKey, publicKey);
    assertByteLength(key, SCALAR_LENGTH, "derived AEAD key");
    return key;
  }

  public async unblindOutput(
    commitment: Uint8Array,
    encryptedData: Uint8Array,
    aeadKey: Uint8Array,
    skipMemo: boolean,
  ): Promise<DecryptedData> {
    assertByteLength(commitment, SCALAR_LENGTH, "unblindOutput commitment");
    assertByteLength(aeadKey, SCALAR_LENGTH, "unblindOutput aeadKey");
    // Throws on AEAD failure / commitment mismatch ("not owned") — let it propagate.
    const result = wasmUnblindOutput(commitment, encryptedData, aeadKey, skipMemo);
    try {
      return {
        mask: Mask.fromBytes(result.mask),
        value: result.value,
        memo: result.memo_json ?? undefined,
      };
    } finally {
      result.free();
    }
  }

  public async aggregateInputMasks(masks: Mask[]): Promise<Mask> {
    const concat = concatScalars(
      masks.map((m) => m.toBytes()),
      "input mask",
    );
    const aggregated = wasmAggregateInputMasks(concat);
    return Mask.fromBytes(aggregated);
  }

  public async stealthDhSecret(
    networkByte: number,
    ownerSecret: Uint8Array,
    viewSecret: Uint8Array,
    publicNonce: Uint8Array,
  ): Promise<Uint8Array> {
    assertByteLength(ownerSecret, SCALAR_LENGTH, "stealthDhSecret ownerSecret");
    assertByteLength(viewSecret, SCALAR_LENGTH, "stealthDhSecret viewSecret");
    assertByteLength(publicNonce, SCALAR_LENGTH, "stealthDhSecret publicNonce");
    const secret = wasmStealthDhSecret(networkByte, ownerSecret, viewSecret, publicNonce);
    assertByteLength(secret, SCALAR_LENGTH, "stealth DH secret");
    return secret;
  }

  public async validateTransfer(statement: StealthTransferStatement): Promise<void> {
    // Use `toCompactJson()` — the byte-exact signed wire form that embeds the WASM
    // statement fragments verbatim. NEVER `toJSON()` here (structural-only, lossy on
    // u64 amounts). When a resource view key was used to generate viewable-balance
    // proofs on the outputs, forward it to the WASM validator so
    // `validate_stealth_transfer` verifies the ElGamal proof instead of rejecting with
    // "ViewableBalanceProof provided for a resource that is not viewable". The key's
    // length is enforced by the `StealthOutputsStatement` constructor.
    validateStealthTransfer(statement.toCompactJson(), statement.outputsStatement.resourceViewKey ?? null);
  }
}

/** Whether a `payTo` spend condition is the default `{ StealthPublicKey: {} }`. */
function isDefaultPayTo(payTo: object): boolean {
  const keys = Object.keys(payTo);
  if (keys.length !== 1 || keys[0] !== "StealthPublicKey") {
    return false;
  }
  const inner = (payTo as Record<string, unknown>).StealthPublicKey;
  return typeof inner === "object" && inner !== null && Object.keys(inner).length === 0;
}
