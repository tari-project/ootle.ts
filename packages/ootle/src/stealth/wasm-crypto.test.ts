//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

// WASM-backed round-trip tests for the crypto seam. The vitest harness inlines
// `@tari-project/ootle-wasm`, so these exercise the actual 0.38 crypto, not a fake.
// Pure-logic / fake-provider tests live in ../test/fake-crypto.test.ts (no WASM needed).

import { describe, expect, it } from "vitest";
import { generateOotleSecretKey, ootlePublicKeyFromSecretKey, generateOotleAddress } from "@tari-project/ootle-wasm";
import { InvalidArgumentError } from "../errors";
import { fromHexStr, toHexStr } from "../helpers/hex";
import { Network } from "../network";
import { WasmStealthCrypto } from "./wasm-crypto";
import { signBalanceProof, statementJsonFor } from "./balance-proof";
import { Mask, SCALAR_LENGTH, createOutput, type Output } from "./primitives";
import { StealthInputsStatement, StealthOutputsStatement, StealthTransferStatement } from "./statements";

const RESOURCE_ADDRESS = "resource_0000000000000000000000000000000000000000000000000000000000000000";

/** A throwaway recipient: secret key + the Ootle address derived from it. */
function makeRecipient(): { viewSecret: Uint8Array; ownerSecret: Uint8Array; address: string } {
  const secrets = generateOotleSecretKey();
  const pub = ootlePublicKeyFromSecretKey(secrets.owner_key, secrets.view_key);
  const address = generateOotleAddress(pub.owner_key, pub.view_key, Network.LocalNet);
  return { viewSecret: secrets.view_key, ownerSecret: secrets.owner_key, address };
}

/** A single 1000 µTari output to a fresh recipient. */
function makeOutput(address: string, amount = 1000n): Output {
  return createOutput({ destination: address, amount, resourceAddress: RESOURCE_ADDRESS });
}

describe("WasmStealthCrypto.generateOutputsStatement", () => {
  it("round-trips a single output to a non-empty statement + 32-byte mask", async () => {
    const crypto = new WasmStealthCrypto(Network.LocalNet);
    const { address } = makeRecipient();

    const { statement, outputMask } = await crypto.generateOutputsStatement([makeOutput(address)], null);

    expect(outputMask.toBytes().length).toBe(SCALAR_LENGTH);
    expect(statement.statementJson.length).toBeGreaterThan(0);
    // The carried wire JSON is parseable.
    expect(() => statement.parsed()).not.toThrow();
    const parsed = statement.parsed() as { outputs: unknown[] };
    expect(Array.isArray(parsed.outputs)).toBe(true);
    expect(parsed.outputs.length).toBe(1);
  });
});

describe("WasmStealthCrypto.aggregateInputMasks", () => {
  it("is deterministic and 32 bytes for a 2-mask aggregate", async () => {
    const crypto = new WasmStealthCrypto();
    const a = Mask.fromBytes(new Uint8Array(SCALAR_LENGTH).fill(3));
    const b = Mask.fromBytes(new Uint8Array(SCALAR_LENGTH).fill(7));

    const agg1 = await crypto.aggregateInputMasks([a, b]);
    const agg2 = await crypto.aggregateInputMasks([a, b]);

    expect(agg1.toBytes().length).toBe(SCALAR_LENGTH);
    expect(agg1.toHex()).toBe(agg2.toHex());
    // A non-trivial aggregate of two non-zero masks must not be all-zero.
    expect(agg1.toHex()).not.toBe(Mask.zero().toHex());
  });
});

describe("WasmStealthCrypto balance proof + validateTransfer (no stealth input)", () => {
  it("signs, validates the signature, and validateTransfer does not throw", async () => {
    const crypto = new WasmStealthCrypto(Network.LocalNet);
    const { address } = makeRecipient();
    const amount = 1000n;

    // All confidential output of `amount`, balanced by an equal *revealed* input amount
    // and a zero input mask (the no-stealth-input / revealed-only send path).
    const { statement: outputsStatement, outputMask } = await crypto.generateOutputsStatement(
      [makeOutput(address, amount)],
      null,
    );
    const inputsStatement = await crypto.buildInputsStatement([], amount);

    const proof = await signBalanceProof(crypto, Mask.zero(), outputMask, inputsStatement, outputsStatement);
    expect(proof.publicNonce.length).toBe(SCALAR_LENGTH);
    expect(proof.signature.length).toBe(SCALAR_LENGTH);

    const inputsJson = statementJsonFor(inputsStatement);
    const outputsJson = statementJsonFor(outputsStatement);
    expect(await crypto.validateBalanceProofSignature(proof, inputsJson, outputsJson)).toBe(true);

    const transfer = new StealthTransferStatement(inputsStatement, outputsStatement, proof);
    await expect(crypto.validateTransfer(transfer)).resolves.toBeUndefined();
  });
});

describe("WasmStealthCrypto receive round-trip (deriveAeadKey + unblindOutput)", () => {
  it("recovers value + 32-byte mask, and throws on a wrong AEAD key", async () => {
    const crypto = new WasmStealthCrypto(Network.LocalNet);
    const recipient = makeRecipient();
    const amount = 1234n;

    const { statement } = await crypto.generateOutputsStatement([makeOutput(recipient.address, amount)], null);
    // Pull the on-wire output (commitment, sender nonce, ciphertext) from the statement.
    const parsed = statement.parsed() as {
      outputs: { output: { commitment: string; sender_public_nonce: string; encrypted_data: string } }[];
    };
    const out = parsed.outputs[0].output;
    const commitment = fromHexStr(out.commitment);
    const senderNonce = fromHexStr(out.sender_public_nonce);
    const encryptedData = fromHexStr(out.encrypted_data);

    // Receiver derives the AEAD key from (viewSecret, sender_public_nonce).
    const aeadKey = await crypto.deriveAeadKey(recipient.viewSecret, senderNonce);
    const decrypted = await crypto.unblindOutput(commitment, encryptedData, aeadKey, false);

    expect(decrypted.value).toBe(amount);
    expect(decrypted.mask.toBytes().length).toBe(SCALAR_LENGTH);

    // A wrong AEAD key must throw — the "not owned" signal the receive helper relies on.
    const wrongKey = new Uint8Array(SCALAR_LENGTH).fill(9);
    await expect(crypto.unblindOutput(commitment, encryptedData, wrongKey, false)).rejects.toThrow();
  });
});

describe("WasmStealthCrypto.stealthDhSecret", () => {
  it("is deterministic and 32 bytes", async () => {
    const crypto = new WasmStealthCrypto(Network.LocalNet);
    const recipient = makeRecipient();
    const { statement } = await crypto.generateOutputsStatement([makeOutput(recipient.address)], null);
    const parsed = statement.parsed() as { outputs: { output: { sender_public_nonce: string } }[] };
    const nonce = fromHexStr(parsed.outputs[0].output.sender_public_nonce);

    const s1 = await crypto.stealthDhSecret(Network.LocalNet, recipient.ownerSecret, recipient.viewSecret, nonce);
    const s2 = await crypto.stealthDhSecret(Network.LocalNet, recipient.ownerSecret, recipient.viewSecret, nonce);

    expect(s1.length).toBe(SCALAR_LENGTH);
    expect(Array.from(s1)).toEqual(Array.from(s2));
  });
});

describe("statementJsonFor", () => {
  it("returns the WASM-produced inputs JSON byte-exact", async () => {
    const crypto = new WasmStealthCrypto();
    const inputsStatement = await crypto.buildInputsStatement([], 500n);
    expect(statementJsonFor(inputsStatement)).toBe(inputsStatement.statementJson);
  });

  it("refuses to re-derive a confidential inputs statement that lacks WASM bytes", () => {
    // A non-empty inputs statement with no cached WASM string must not be re-derived
    // structurally (silent signature mismatch). Construct one directly to assert the guard.
    const fakeCommitment = new Uint8Array(SCALAR_LENGTH).fill(1);
    const statement = new StealthInputsStatement(
      [{ commitment: fakeCommitment, toJSON: () => ({ commitment: "" }) } as never],
      0n,
    );
    expect(() => statementJsonFor(statement)).toThrow(/buildInputsStatement/);
  });

  it("returns the outputs statement JSON byte-exact", () => {
    const wire = '{"outputs":[],"revealed_output_amount":"0"}';
    const outputs = StealthOutputsStatement.fromJSON(wire);
    expect(statementJsonFor(outputs)).toBe(wire);
  });
});

describe("WasmStealthCrypto viewable-balance transfers & input guards", () => {
  it("validates a viewable-balance transfer using the carried resourceViewKey and rejects a wrong view key", async () => {
    const crypto = new WasmStealthCrypto(Network.LocalNet);
    const { address } = makeRecipient();
    const viewSecrets = generateOotleSecretKey();
    const resourceViewKey = ootlePublicKeyFromSecretKey(viewSecrets.owner_key, viewSecrets.view_key).view_key;
    const amount = 2_500n;

    const output = createOutput({
      destination: address,
      amount,
      resourceAddress: RESOURCE_ADDRESS,
      resourceViewKey,
    });
    const { statement: outputsStatement, outputMask } = await crypto.generateOutputsStatement([output], null);
    expect(outputsStatement.resourceViewKey).toEqual(resourceViewKey);

    // Mutating the returned resourceViewKey copy must not affect the statement's stored key.
    const copy = outputsStatement.resourceViewKey;
    expect(copy).toBeDefined();
    copy?.fill(0);
    expect(outputsStatement.resourceViewKey).toEqual(resourceViewKey);

    const inputsStatement = await crypto.buildInputsStatement([], amount);
    const proof = await signBalanceProof(crypto, Mask.zero(), outputMask, inputsStatement, outputsStatement);
    const transfer = new StealthTransferStatement(inputsStatement, outputsStatement, proof);

    // The key carried on `outputsStatement.resourceViewKey` is used for validation.
    await expect(crypto.validateTransfer(transfer)).resolves.toBeUndefined();

    // The same outputs carrying no view key, or a different 32-byte view key, must fail
    // ElGamal proof verification.
    const otherSecrets = generateOotleSecretKey();
    const wrongViewKey = ootlePublicKeyFromSecretKey(otherSecrets.owner_key, otherSecrets.view_key).view_key;
    const withoutKey = new StealthTransferStatement(
      inputsStatement,
      StealthOutputsStatement.fromJSON(outputsStatement.statementJson),
      proof,
    );
    const withWrongKey = new StealthTransferStatement(
      inputsStatement,
      StealthOutputsStatement.fromJSON(outputsStatement.statementJson, wrongViewKey),
      proof,
    );
    await expect(crypto.validateTransfer(withoutKey)).rejects.toThrow();
    await expect(crypto.validateTransfer(withWrongKey)).rejects.toThrow();

    // The structural toJSON/fromJSON round-trip preserves the view key, so a persisted
    // and reloaded viewable-balance statement still validates.
    const json = transfer.toJSON();
    expect(json.resource_view_key).toBeDefined();
    const reloaded = StealthTransferStatement.fromJSON(JSON.parse(JSON.stringify(json)) as typeof json);
    expect(reloaded.outputsStatement.resourceViewKey).toEqual(resourceViewKey);
    expect(reloaded.toCompactJson()).toBe(transfer.toCompactJson());
    await expect(crypto.validateTransfer(reloaded)).resolves.toBeUndefined();
  });

  it("rejects mixed or mismatched resourceViewKey across outputs in generateOutputsStatement", async () => {
    const crypto = new WasmStealthCrypto(Network.LocalNet);
    const { address } = makeRecipient();
    const s1 = generateOotleSecretKey();
    const s2 = generateOotleSecretKey();
    const vk1 = ootlePublicKeyFromSecretKey(s1.owner_key, s1.view_key).view_key;
    const vk2 = ootlePublicKeyFromSecretKey(s2.owner_key, s2.view_key).view_key;

    const withVk1 = createOutput({
      destination: address,
      amount: 500n,
      resourceAddress: RESOURCE_ADDRESS,
      resourceViewKey: vk1,
    });
    const withoutVk = makeOutput(address, 500n);
    const withVk2 = createOutput({
      destination: address,
      amount: 500n,
      resourceAddress: RESOURCE_ADDRESS,
      resourceViewKey: vk2,
    });

    await expect(crypto.generateOutputsStatement([withVk1, withoutVk], null)).rejects.toThrow(InvalidArgumentError);
    await expect(crypto.generateOutputsStatement([withVk1, withVk2], null)).rejects.toThrow(InvalidArgumentError);
  });

  it("rejects destination addresses from a different network than WasmStealthCrypto", async () => {
    const crypto = new WasmStealthCrypto(Network.LocalNet);
    const secrets = generateOotleSecretKey();
    const pub = ootlePublicKeyFromSecretKey(secrets.owner_key, secrets.view_key);
    const esmeraldaAddress = generateOotleAddress(pub.owner_key, pub.view_key, Network.Esmeralda);

    await expect(crypto.generateOutputsStatement([makeOutput(esmeraldaAddress)], null)).rejects.toThrow(
      InvalidArgumentError,
    );
  });

  it("rejects non-positive revealedOutput.amount in generateOutputsStatement", async () => {
    const crypto = new WasmStealthCrypto(Network.LocalNet);
    const { address } = makeRecipient();
    const receiver = new Uint8Array(SCALAR_LENGTH).fill(1);

    await expect(crypto.generateOutputsStatement([makeOutput(address)], { amount: 0n, receiver })).rejects.toThrow(
      InvalidArgumentError,
    );
    await expect(crypto.generateOutputsStatement([makeOutput(address)], { amount: -5n, receiver })).rejects.toThrow(
      InvalidArgumentError,
    );
  });
});

describe("WasmStealthCrypto destination-tagged Ootle addresses", () => {
  function makeTaggedRecipient(tagBytes: Uint8Array): {
    viewSecret: Uint8Array;
    ownerSecret: Uint8Array;
    taggedAddress: string;
  } {
    const secrets = generateOotleSecretKey();
    const pub = ootlePublicKeyFromSecretKey(secrets.owner_key, secrets.view_key);
    const taggedAddress = generateOotleAddress(pub.owner_key, pub.view_key, Network.LocalNet, tagBytes);
    return { viewSecret: secrets.view_key, ownerSecret: secrets.owner_key, taggedAddress };
  }

  async function decryptFirstOutputMemo(
    crypto: WasmStealthCrypto,
    statement: StealthOutputsStatement,
    viewSecret: Uint8Array,
  ): Promise<string | undefined> {
    const parsed = statement.parsed() as {
      outputs: { output: { commitment: string; sender_public_nonce: string; encrypted_data: string } }[];
    };
    const out = parsed.outputs[0].output;
    const aeadKey = await crypto.deriveAeadKey(viewSecret, fromHexStr(out.sender_public_nonce));
    const decrypted = await crypto.unblindOutput(
      fromHexStr(out.commitment),
      fromHexStr(out.encrypted_data),
      aeadKey,
      false,
    );
    return decrypted.memo;
  }

  it("embeds the destination address's destination_tag as Memo::DestinationTagAndBytes when memo is omitted", async () => {
    const crypto = new WasmStealthCrypto(Network.LocalNet);
    const tag = new TextEncoder().encode("bridge-ref-001");
    const recipient = makeTaggedRecipient(tag);
    const amount = 5_000n;

    const { statement: outputsStatement, outputMask } = await crypto.generateOutputsStatement(
      [createOutput({ destination: recipient.taggedAddress, amount, resourceAddress: RESOURCE_ADDRESS })],
      null,
    );
    const inputsStatement = await crypto.buildInputsStatement([], amount);
    const proof = await signBalanceProof(crypto, Mask.zero(), outputMask, inputsStatement, outputsStatement);
    await expect(
      crypto.validateTransfer(new StealthTransferStatement(inputsStatement, outputsStatement, proof)),
    ).resolves.toBeUndefined();

    const memoJson = await decryptFirstOutputMemo(crypto, outputsStatement, recipient.viewSecret);
    expect(memoJson).toBeDefined();
    const parsedMemo = JSON.parse(memoJson as string) as { DestinationTagAndBytes: string };
    const expectedPayload = new Uint8Array([tag.length, ...tag]);
    expect(parsedMemo).toEqual({ DestinationTagAndBytes: toHexStr(expectedPayload) });
  });

  it("combines destination_tag with Message or Bytes memos and preserves matching explicit DestinationTagAndBytes", async () => {
    const crypto = new WasmStealthCrypto(Network.LocalNet);
    const tag = new TextEncoder().encode("acct-42");
    const recipient = makeTaggedRecipient(tag);

    // 1. Combined with { Message }
    const msg = "invoice #99";
    const msgBytes = new TextEncoder().encode(msg);
    const { statement: msgStmt } = await crypto.generateOutputsStatement(
      [
        createOutput({
          destination: recipient.taggedAddress,
          amount: 1_000n,
          resourceAddress: RESOURCE_ADDRESS,
          memo: { Message: msg },
        }),
      ],
      null,
    );
    const decryptedMsgMemo = JSON.parse(
      (await decryptFirstOutputMemo(crypto, msgStmt, recipient.viewSecret)) as string,
    ) as { DestinationTagAndBytes: string };
    expect(decryptedMsgMemo).toEqual({
      DestinationTagAndBytes: toHexStr(new Uint8Array([tag.length, ...tag, ...msgBytes])),
    });

    // 2. Combined with { Bytes }
    const rawExtra = Uint8Array.from([0xde, 0xad, 0xbe, 0xef]);
    const { statement: bytesStmt } = await crypto.generateOutputsStatement(
      [
        createOutput({
          destination: recipient.taggedAddress,
          amount: 1_000n,
          resourceAddress: RESOURCE_ADDRESS,
          memo: { Bytes: toHexStr(rawExtra) },
        }),
      ],
      null,
    );
    const decryptedBytesMemo = JSON.parse(
      (await decryptFirstOutputMemo(crypto, bytesStmt, recipient.viewSecret)) as string,
    ) as { DestinationTagAndBytes: string };
    expect(decryptedBytesMemo).toEqual({
      DestinationTagAndBytes: toHexStr(new Uint8Array([tag.length, ...tag, ...rawExtra])),
    });

    // 3. Matching explicit { DestinationTagAndBytes } passes through without double-prefixing
    const explicitBody = new Uint8Array([tag.length, ...tag, 0xca, 0xfe]);
    const { statement: explicitStmt } = await crypto.generateOutputsStatement(
      [
        createOutput({
          destination: recipient.taggedAddress,
          amount: 1_000n,
          resourceAddress: RESOURCE_ADDRESS,
          memo: { DestinationTagAndBytes: toHexStr(explicitBody) },
        }),
      ],
      null,
    );
    const decryptedExplicitMemo = JSON.parse(
      (await decryptFirstOutputMemo(crypto, explicitStmt, recipient.viewSecret)) as string,
    ) as { DestinationTagAndBytes: string };
    expect(decryptedExplicitMemo).toEqual({ DestinationTagAndBytes: toHexStr(explicitBody) });
  });

  it("rejects incompatible memo variants, mismatched explicit tags, and oversized combined payloads", async () => {
    const crypto = new WasmStealthCrypto(Network.LocalNet);
    const tag = new TextEncoder().encode("tag-64-check");
    const recipient = makeTaggedRecipient(tag);

    // Incompatible U256 memo would drop destination_tag
    await expect(
      crypto.generateOutputsStatement(
        [
          createOutput({
            destination: recipient.taggedAddress,
            amount: 1_000n,
            resourceAddress: RESOURCE_ADDRESS,
            memo: { U256: "11".repeat(32) },
          }),
        ],
        null,
      ),
    ).rejects.toThrow(InvalidArgumentError);

    // Explicit DestinationTagAndBytes carrying a different tag than the destination address
    const otherTag = new TextEncoder().encode("wrong-tag");
    const wrongExplicit = new Uint8Array([otherTag.length, ...otherTag]);
    await expect(
      crypto.generateOutputsStatement(
        [
          createOutput({
            destination: recipient.taggedAddress,
            amount: 1_000n,
            resourceAddress: RESOURCE_ADDRESS,
            memo: { DestinationTagAndBytes: toHexStr(wrongExplicit) },
          }),
        ],
        null,
      ),
    ).rejects.toThrow(/does not match/);

    // Combined tag + message exceeding 252 bytes (253 max body - 1 length-prefix byte)
    const maxFittingMsg = "x".repeat(252 - tag.length);
    await expect(
      crypto.generateOutputsStatement(
        [
          createOutput({
            destination: recipient.taggedAddress,
            amount: 1_000n,
            resourceAddress: RESOURCE_ADDRESS,
            memo: { Message: maxFittingMsg },
          }),
        ],
        null,
      ),
    ).resolves.toBeDefined();

    await expect(
      crypto.generateOutputsStatement(
        [
          createOutput({
            destination: recipient.taggedAddress,
            amount: 1_000n,
            resourceAddress: RESOURCE_ADDRESS,
            memo: { Message: maxFittingMsg + "y" },
          }),
        ],
        null,
      ),
    ).rejects.toThrow(/exceeds the 252-byte encrypted memo limit/);
  });
});
