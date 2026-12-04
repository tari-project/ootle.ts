//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

// Tests for the SPEND path of the send-side stealth authorizer.
//
// Uses the deterministic fake crypto, a stubbed `Provider.getStealthUtxo` that
// returns owned UTXO substates (sealed via `sealFakeOutput`), and a WASM-backed test signer
// for the one-time spend-key authorizations (real `addTransactionSigner`/`publicKeyFromSecretKey`,
// mirroring `SecretKeyWallet.addStealthSignature` — kept local to avoid a reverse dependency
// on the `ootle-secret-key-wallet` package). The shared sign/seal pipeline in
// `../transaction` is mocked (as in `authorizer.revealed.test.ts`) so the authorizer's wiring
// is verified without hashing a tx whose fixture addresses aren't engine-parseable.

import type {
  IndexerGetSubstateResponse,
  OutputBody,
  SubstateRequirement,
  SubstateValue,
  TransactionSignature,
  UnsignedTransactionV1,
  Utxo,
} from "@tari-project/ootle-ts-bindings";
import {
  generateKeypair,
  addTransactionSigner,
  publicKeyFromSecretKey,
  stealthDhSecret as wasmStealthDhSecret,
} from "@tari-project/ootle-wasm";
import { describe, expect, it, vi } from "vitest";
import { Network } from "../network";
import type { Provider } from "../provider";
import type { Signer, SignerStealthCrypto } from "../signer";
import { TransactionBuilder } from "../builder";
import { encodeForTest } from "../test/encoded";
import { OotleWallet } from "../wallet";
import { InvalidArgumentError, SignerError, WalletError } from "../errors";
import { fromHexStr, toHexStr } from "../helpers/hex";
import { FakeStealthCrypto, sealFakeOutput } from "../test/fake-crypto";
import { createOutput, Mask } from "./primitives";
import { isStealthTransferInstruction, RAW_JSON_FRAGMENT } from "./instruction";
import { StealthTransfer, type StealthTransferSpec } from "./transfer";
import { WalletStealthAuthorizer, type AuthorizedTransfer } from "./authorizer";

// A fixed seal keypair so `generateSealKeypair` is deterministic and `signTransaction`
// receives the same keypair the one-time authorizations were hashed with. The WASM result's
// `public_key`/`secret_key` getters return a fresh copy per access, so snapshot the bytes
// once into stable arrays.
const SEAL_KP = generateKeypair();
const SEAL_PUBLIC_KEY = new Uint8Array(SEAL_KP.public_key);
const SEAL_SECRET_KEY = new Uint8Array(SEAL_KP.secret_key);

const signTransactionMock = vi.fn(
  async (_signers: Signer[], _tx: UnsignedTransactionV1, _seal?: unknown, _authorizers?: Uint8Array[]) => ({
    V1: {},
  }),
);
const sealTransactionMock = vi.fn(() => "SEALED_ENVELOPE");
vi.mock("../transaction", async () => {
  const actual = await vi.importActual<typeof import("../transaction")>("../transaction");
  return {
    serializeUnsignedTx: actual.serializeUnsignedTx,
    resolveMainSigner: actual.resolveMainSigner,
    canonicalAuthorizers: actual.canonicalAuthorizers,
    collectAuthorizers: actual.collectAuthorizers,
    resolveTransaction: vi.fn(async (_provider: Provider, tx: UnsignedTransactionV1) => tx),
    signResolvedTransaction: (
      signers: Signer[],
      tx: UnsignedTransactionV1,
      seal?: unknown,
      authorizers?: Uint8Array[],
    ) => signTransactionMock(signers, tx, seal, authorizers),
    sealTransaction: () => sealTransactionMock(),
    generateSealKeypair: () => ({ secret_key: SEAL_SECRET_KEY, public_key: SEAL_PUBLIC_KEY }),
  };
});

const RESOURCE = "resource_" + "a".repeat(64);
const ACCOUNT = "component_" + "b".repeat(64);
const DESTINATION = "account_dest_address";

const COMMITMENT_A = fromHexStr("11".repeat(32));
const COMMITMENT_B = fromHexStr("22".repeat(32));
const NONCE_A = toHexStr(generateKeypair().public_key);
const NONCE_B = toHexStr(generateKeypair().public_key);
// A canonical scalar: the one-time spend key is now derived from the view secret by real WASM.
const VIEW_SECRET = generateKeypair().secret_key;

/** A minimal valid transaction the test signer signs in place of the (unparseable) fixture tx. */
const STAND_IN_TX_JSON = JSON.stringify(TransactionBuilder.new(Network.LocalNet, 100).buildUnsignedTransaction());

const MASK_A = Mask.fromHex("44".repeat(32));
const MASK_B = Mask.fromHex("55".repeat(32));

/** Build a UTXO substate sealed to the fake AEAD key for (VIEW_SECRET, publicNonce). */
async function ownedUtxo(
  crypto: FakeStealthCrypto,
  publicNonceHex: string,
  value: bigint,
  mask: Mask,
): Promise<IndexerGetSubstateResponse> {
  const aeadKey = await crypto.deriveAeadKey(VIEW_SECRET, fromHexStr(publicNonceHex));
  const { encryptedData } = sealFakeOutput(value, mask, aeadKey);
  const body: OutputBody = {
    public_nonce: publicNonceHex,
    encrypted_data: toHexStr(encryptedData),
    minimum_value_promise: 0,
    viewable_balance: null,
  };
  const utxo: Utxo = {
    // The one-time spend key only needs to be a distinct 32-byte key here: the seal is mocked.
    output: { output: body, auth: { Key: publicNonceHex }, tag: 0 as never },
    is_frozen: false,
  };
  const substate: SubstateValue = { Utxo: utxo };
  return { version: 0, state: { up: { substate: encodeForTest(substate) } }, verified: true };
}

/**
 * A WASM-backed account + stealth signer (mirrors `SecretKeyWallet`). `addStealthSignature`
 * derives the one-time spend key via real WASM `stealthDhSecret` (the production
 * `SecretKeyWallet` routes this through `ctx.crypto`; this test double calls WASM directly
 * since it can — the fake crypto's `stealthDhSecret` returns a non-canonical scalar WASM
 * rejects) then signs a minimal stand-in transaction with real WASM `addTransactionSigner` —
 * exercising the real one-time-key + sr25519 path without needing the fixture tx (whose
 * addresses are not engine-parseable) to hash. `publicNonce` is a real Ristretto point (from `generateKeypair`).
 */
class TestSigner implements Signer {
  public lastSealPublicKey: Uint8Array | null = null;

  private constructor(
    private readonly secretKey: Uint8Array,
    private readonly publicKey: Uint8Array,
    private readonly network: Network,
    private readonly viewSecret?: Uint8Array,
  ) {}

  public static generate(viewSecret?: Uint8Array): TestSigner {
    const kp = generateKeypair();
    return new TestSigner(kp.secret_key, kp.public_key, Network.LocalNet, viewSecret);
  }

  public async getAddress(): Promise<string> {
    return toHexStr(this.publicKey);
  }
  public async getPublicKey(): Promise<Uint8Array> {
    return this.publicKey;
  }
  public async getViewSecret(): Promise<Uint8Array> {
    if (this.viewSecret === undefined) {
      throw new Error("no view secret on this test signer");
    }
    return this.viewSecret;
  }
  public async signTransaction(
    _unsignedTx: UnsignedTransactionV1,
    _sealPublicKey: Uint8Array,
  ): Promise<TransactionSignature[]> {
    return [
      {
        public_key: toHexStr(this.publicKey),
        signature: "00".repeat(64),
      },
    ];
  }
  public async addStealthSignature(
    _unsignedJson: string,
    publicNonce: Uint8Array,
    sealPublicKey: Uint8Array,
    ctx: { crypto: SignerStealthCrypto; viewSecret: Uint8Array; authorizers: Uint8Array[] },
  ): Promise<TransactionSignature> {
    this.lastSealPublicKey = sealPublicKey;
    const oneTimeSpendKey = wasmStealthDhSecret(this.network, this.secretKey, ctx.viewSecret, publicNonce);
    const oneTimeSpendPublicKey = publicKeyFromSecretKey(oneTimeSpendKey);
    const signedJson = addTransactionSigner(STAND_IN_TX_JSON, oneTimeSpendKey, sealPublicKey, oneTimeSpendPublicKey);
    const [signature] = (JSON.parse(signedJson) as { signatures: TransactionSignature[] }).signatures;
    expect(signature.public_key).toBe(toHexStr(oneTimeSpendPublicKey));
    return signature;
  }
}

function stubProvider(overrides: Partial<Provider> = {}): Provider {
  const base: Provider = {
    network: () => Network.LocalNet,
    getCurrentEpoch: vi.fn(async () => 90),
    resolveInputs: vi.fn(async (inputs: SubstateRequirement[]) =>
      inputs.map((i) => ({ ...i, version: i.version ?? 0 })),
    ),
    // Default to a vault-less Component so prepare()'s vault walker doesn't NPE on the
    // revealed-source path.
    getSubstate: vi.fn(async () => ({
      address: "",
      version: 0,
      state: { up: { substate: encodeForTest({ Component: { body: { state: {} } } }) } },
      created_by_transaction: "",
    })),
    getStealthUtxo: vi.fn(),
    fetchSubstates: vi.fn(),
    getTemplateDefinition: vi.fn(),
    submitTransaction: vi.fn(),
    getTransactionResult: vi.fn(),
    listRecentTransactions: vi.fn(),
  } as unknown as Provider;
  return { ...base, ...overrides };
}

function walletWith(...signers: { addr: string; signer: TestSigner }[]): OotleWallet {
  const wallet = new OotleWallet();
  for (const { addr, signer } of signers) {
    wallet.registerKeyProvider(addr, signer);
  }
  if (signers.length > 0) {
    wallet.setDefaultSigner(signers[0].addr);
  }
  return wallet;
}

/** Build a two-stealth-input spec (with a revealed source as the fee/default signer). */
async function buildTwoInputSpec(crypto: FakeStealthCrypto, provider: Provider): Promise<StealthTransferSpec> {
  return new StealthTransfer(provider, RESOURCE, crypto)
    .spendRevealedInput(ACCOUNT, 100n)
    .spendStealthInput(ACCOUNT, COMMITMENT_A)
    .spendStealthInput(ACCOUNT, COMMITMENT_B)
    .toStealthOutput(createOutput({ destination: DESTINATION, amount: 1000n, resourceAddress: RESOURCE }))
    .prepare();
}

describe("WalletStealthAuthorizer.prepare (stealth inputs)", () => {
  it("fetches both UTXOs, unblinds each, aggregates masks, signs the proof, validates, patches", async () => {
    const crypto = new FakeStealthCrypto();
    const utxoA = await ownedUtxo(crypto, NONCE_A, 600n, MASK_A);
    const utxoB = await ownedUtxo(crypto, NONCE_B, 400n, MASK_B);
    const getStealthUtxo = vi.fn(async (_res: string, commitment: Uint8Array) =>
      toHexStr(commitment) === toHexStr(COMMITMENT_A) ? utxoA : utxoB,
    );
    const provider = stubProvider({ getStealthUtxo });
    const spec = await buildTwoInputSpec(crypto, provider);
    expect(spec.statement.balanceProof).toBeUndefined();

    const signer = TestSigner.generate(VIEW_SECRET);
    const wallet = walletWith({ addr: ACCOUNT, signer });

    const aggSpy = vi.spyOn(crypto, "aggregateInputMasks");
    const bpSpy = vi.spyOn(crypto, "generateBalanceProofSignature");
    const validateSpy = vi.spyOn(crypto, "validateTransfer");

    const authorizer = WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto, viewSecret: VIEW_SECRET });
    const tx = await authorizer.prepare(provider);

    // Both UTXOs were fetched.
    expect(getStealthUtxo).toHaveBeenCalledTimes(2);

    // The two recovered masks were aggregated (in insertion order A, B).
    expect(aggSpy).toHaveBeenCalledTimes(1);
    const [masks] = aggSpy.mock.calls[0];
    expect(masks.map((m) => m.toHex())).toEqual([MASK_A.toHex(), MASK_B.toHex()]);

    // The balance proof was signed with the AGGREGATED input mask (not Mask.zero()).
    expect(bpSpy).toHaveBeenCalledTimes(1);
    const [inputMask] = bpSpy.mock.calls[0];
    const expectedAgg = await crypto.aggregateInputMasks([MASK_A, MASK_B]);
    expect(inputMask.toHex()).toBe(expectedAgg.toHex());
    expect(inputMask.toHex()).not.toBe("00".repeat(32));

    // validateTransfer ran and the statement was patched with the balance proof.
    expect(validateSpy).toHaveBeenCalledTimes(1);
    const hydrated = tx.getSpec();
    expect(hydrated.statement.balanceProof).toBeDefined();
    const stealth = hydrated.unsignedTx.instructions.find(isStealthTransferInstruction);
    if (stealth === undefined) throw new Error("expected a StealthTransfer instruction");
    // The patched statement is carried as the byte-exact compact JSON fragment.
    const wire = stealth.StealthTransfer.statement as unknown as { [RAW_JSON_FRAGMENT]: string };
    expect(wire[RAW_JSON_FRAGMENT]).toBe(hydrated.statement.toCompactJson());
    expect(wire[RAW_JSON_FRAGMENT]).toContain("balance_proof");
  });

  it("falls back to the wallet's default signer view secret when none is passed explicitly", async () => {
    const crypto = new FakeStealthCrypto();
    const utxoA = await ownedUtxo(crypto, NONCE_A, 600n, MASK_A);
    const getStealthUtxo = vi.fn(async () => utxoA);
    const provider = stubProvider({ getStealthUtxo });

    const spec = await new StealthTransfer(provider, RESOURCE, crypto)
      .spendStealthInput(ACCOUNT, COMMITMENT_A)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 600n, resourceAddress: RESOURCE }))
      .prepare();

    const signer = TestSigner.generate(VIEW_SECRET); // holds the view secret
    const wallet = walletWith({ addr: ACCOUNT, signer });

    // No explicit viewSecret — the authorizer must use signer.getViewSecret().
    const authorizer = WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto });
    const tx = await authorizer.prepare(provider);
    expect(tx.getSpec().statement.balanceProof).toBeDefined();
  });

  it("throws a clear error when stealth inputs exist but no view secret is available", async () => {
    const crypto = new FakeStealthCrypto();
    const utxoA = await ownedUtxo(crypto, NONCE_A, 600n, MASK_A);
    const provider = stubProvider({ getStealthUtxo: vi.fn(async () => utxoA) });

    const spec = await new StealthTransfer(provider, RESOURCE, crypto)
      .spendStealthInput(ACCOUNT, COMMITMENT_A)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 600n, resourceAddress: RESOURCE }))
      .prepare();

    const signer = TestSigner.generate(); // NO view secret
    const wallet = walletWith({ addr: ACCOUNT, signer });

    const authorizer = WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto });
    await expect(authorizer.prepare(provider)).rejects.toThrow(/view secret|SecretKeyWallet|viewSecret/);
  });

  it("surfaces the actionable WalletError (with the signer error as cause) when the default signer's getViewSecret rejects", async () => {
    const crypto = new FakeStealthCrypto();
    const utxoA = await ownedUtxo(crypto, NONCE_A, 600n, MASK_A);
    const provider = stubProvider({ getStealthUtxo: vi.fn(async () => utxoA) });

    const spec = await new StealthTransfer(provider, RESOURCE, crypto)
      .spendStealthInput(ACCOUNT, COMMITMENT_A)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 600n, resourceAddress: RESOURCE }))
      .prepare();

    // A daemon-like default signer that DEFINES getViewSecret but always rejects (so the
    // presence-based feature-detect passes but the call fails).
    const daemonError = new SignerError("WalletDaemonSigner cannot export a view secret");
    const daemonSigner: Signer = {
      getAddress: async () => ACCOUNT,
      getPublicKey: async () => new Uint8Array(32),
      signTransaction: async (_tx: UnsignedTransactionV1, _sealPk: Uint8Array) => [],
      getViewSecret: async () => {
        throw daemonError;
      },
    };
    const wallet = new OotleWallet();
    wallet.registerKeyProvider(ACCOUNT, daemonSigner);
    wallet.setDefaultSigner(ACCOUNT);

    const authorizer = WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto });
    await expect(authorizer.prepare(provider)).rejects.toMatchObject({
      name: "WalletError",
      message: expect.stringContaining("viewSecret"),
      cause: daemonError,
    });
  });

  it("passes an already-actionable WalletError from getViewSecret through unchanged", async () => {
    const crypto = new FakeStealthCrypto();
    const provider = stubProvider({
      getStealthUtxo: vi.fn(async () => await ownedUtxo(crypto, NONCE_A, 600n, MASK_A)),
    });
    const spec = await new StealthTransfer(provider, RESOURCE, crypto)
      .spendStealthInput(ACCOUNT, COMMITMENT_A)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 600n, resourceAddress: RESOURCE }))
      .prepare();

    // A signer (e.g. a SecretKeyWallet created without a view key) whose getViewSecret throws
    // an already-actionable WalletError — it must reach the caller as-is, not re-wrapped.
    const viewKeyError = new WalletError("View-only key not set on this wallet");
    const signer: Signer = {
      getAddress: async () => ACCOUNT,
      getPublicKey: async () => new Uint8Array(32),
      signTransaction: async (_tx: UnsignedTransactionV1, _sealPk: Uint8Array) => [],
      getViewSecret: async () => {
        throw viewKeyError;
      },
    };
    const wallet = new OotleWallet();
    wallet.registerKeyProvider(ACCOUNT, signer);
    wallet.setDefaultSigner(ACCOUNT);

    const authorizer = WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto });
    await expect(authorizer.prepare(provider)).rejects.toBe(viewKeyError);
  });

  it("resolves stealth inputs in spec.inputs order even when later fetches complete first", async () => {
    const crypto = new FakeStealthCrypto();
    const utxoA = await ownedUtxo(crypto, NONCE_A, 600n, MASK_A);
    const utxoB = await ownedUtxo(crypto, NONCE_B, 400n, MASK_B);
    // Delay the FIRST input's fetch so the second resolves first — Promise.all must still
    // yield results (and thus masks) in spec.inputs order (A before B).
    const getStealthUtxo = vi.fn(async (_res: string, commitment: Uint8Array) => {
      if (toHexStr(commitment) === toHexStr(COMMITMENT_A)) {
        await new Promise((r) => setTimeout(r, 20));
        return utxoA;
      }
      return utxoB;
    });
    const provider = stubProvider({ getStealthUtxo });
    const spec = await buildTwoInputSpec(crypto, provider);

    const wallet = walletWith({ addr: ACCOUNT, signer: TestSigner.generate(VIEW_SECRET) });
    const aggSpy = vi.spyOn(crypto, "aggregateInputMasks");

    const authorizer = WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto, viewSecret: VIEW_SECRET });
    await authorizer.prepare(provider);

    const [masks] = aggSpy.mock.calls[0];
    expect(masks.map((m) => m.toHex())).toEqual([MASK_A.toHex(), MASK_B.toHex()]);
  });

  it("reports the FIRST failing input in spec.inputs order, even when a later input fails sooner", async () => {
    const crypto = new FakeStealthCrypto();
    // input[1] (COMMITMENT_B): sealed to a FOREIGN view secret, so unblinding throws an AEAD
    // failure — and it returns immediately. input[0] (COMMITMENT_A): a slow "not found". The
    // reported error must be input[0]'s "not found", not input[1]'s faster decrypt failure.
    const foreignAead = await crypto.deriveAeadKey(fromHexStr("99".repeat(32)), fromHexStr(NONCE_B));
    const { encryptedData } = sealFakeOutput(400n, MASK_B, foreignAead);
    const foreignUtxoB: IndexerGetSubstateResponse = {
      version: 0,
      state: {
        up: {
          substate: encodeForTest({
            Utxo: {
              output: {
                output: {
                  public_nonce: NONCE_B,
                  encrypted_data: toHexStr(encryptedData),
                  minimum_value_promise: 0,
                  viewable_balance: null,
                },
                auth: {} as never,
                tag: 0 as never,
              },
              is_frozen: false,
            },
          }),
        },
      },
      verified: true,
    };
    const getStealthUtxo = vi.fn(async (_res: string, commitment: Uint8Array) => {
      if (toHexStr(commitment) === toHexStr(COMMITMENT_A)) {
        await new Promise((r) => setTimeout(r, 30)); // input[0] fails LAST by wall-clock
        return null; // "not found"
      }
      return foreignUtxoB; // input[1] fails FIRST by wall-clock (decrypt)
    });
    const provider = stubProvider({ getStealthUtxo });
    const spec = await buildTwoInputSpec(crypto, provider);

    const wallet = walletWith({ addr: ACCOUNT, signer: TestSigner.generate(VIEW_SECRET) });
    const authorizer = WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto, viewSecret: VIEW_SECRET });

    const err = await authorizer.prepare(provider).then(
      () => {
        throw new Error("expected prepare() to reject");
      },
      (e: Error) => e,
    );
    // input[0]'s message (COMMITMENT_A = "11"…), not input[1]'s decrypt failure.
    expect(err.message).toMatch(/not found/);
    expect(err.message).toContain(toHexStr(COMMITMENT_A));
    expect(err.message).not.toMatch(/decrypt/);
  });

  it("throws when a stealth input UTXO is not found", async () => {
    const crypto = new FakeStealthCrypto();
    const provider = stubProvider({ getStealthUtxo: vi.fn(async () => null) });

    const spec = await new StealthTransfer(provider, RESOURCE, crypto)
      .spendStealthInput(ACCOUNT, COMMITMENT_A)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 600n, resourceAddress: RESOURCE }))
      .prepare();

    const wallet = walletWith({ addr: ACCOUNT, signer: TestSigner.generate(VIEW_SECRET) });
    const authorizer = WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto, viewSecret: VIEW_SECRET });
    await expect(authorizer.prepare(provider)).rejects.toThrow(/not found/);
  });
});

describe("AuthorizedTransfer.createAuthorizations", () => {
  it("returns one TransactionAuthorization per stealth input via addStealthSignature", async () => {
    const crypto = new FakeStealthCrypto();
    const utxoA = await ownedUtxo(crypto, NONCE_A, 600n, MASK_A);
    const utxoB = await ownedUtxo(crypto, NONCE_B, 400n, MASK_B);
    const getStealthUtxo = vi.fn(async (_res: string, commitment: Uint8Array) =>
      toHexStr(commitment) === toHexStr(COMMITMENT_A) ? utxoA : utxoB,
    );
    const provider = stubProvider({ getStealthUtxo });
    const spec = await buildTwoInputSpec(crypto, provider);

    const signer = TestSigner.generate(VIEW_SECRET);
    const wallet = walletWith({ addr: ACCOUNT, signer });

    const authorizer = WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto, viewSecret: VIEW_SECRET });
    const tx = await authorizer.prepare(provider);
    const auths = await tx.createAuthorizations();

    expect(auths).toHaveLength(2);
    expect(auths.every((a) => a.signerAddress === ACCOUNT)).toBe(true);
    expect(auths.every((a) => a.signatures.length === 1)).toBe(true);
    // The signer was handed the transfer's shared seal public key and the UTXO nonces.
    expect(toHexStr(signer.lastSealPublicKey ?? new Uint8Array())).toBe(toHexStr(tx.getSealPublicKey()));
    expect(toHexStr(signer.lastSealPublicKey ?? new Uint8Array())).toBe(toHexStr(SEAL_PUBLIC_KEY));
    // The signatures carry one-time spend public keys, not zeros.
    expect(auths[0].signatures[0].public_key).toMatch(/^[0-9a-f]{64}$/);
  });

  it("memoizes: repeated calls return the SAME authorizations (no fresh-nonce re-signing)", async () => {
    const crypto = new FakeStealthCrypto();
    const utxoA = await ownedUtxo(crypto, NONCE_A, 600n, MASK_A);
    const utxoB = await ownedUtxo(crypto, NONCE_B, 400n, MASK_B);
    const getStealthUtxo = vi.fn(async (_res: string, commitment: Uint8Array) =>
      toHexStr(commitment) === toHexStr(COMMITMENT_A) ? utxoA : utxoB,
    );
    const provider = stubProvider({ getStealthUtxo });
    const spec = await buildTwoInputSpec(crypto, provider);

    const signer = TestSigner.generate(VIEW_SECRET);
    const wallet = walletWith({ addr: ACCOUNT, signer });

    const authorizer = WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto, viewSecret: VIEW_SECRET });
    const tx = await authorizer.prepare(provider);

    const first = await tx.createAuthorizations();
    const second = await tx.createAuthorizations();

    // Same array instance (memoized) — never recomputed with a divergent random nonce.
    expect(second).toBe(first);
    // And byte-identical signatures (would differ if re-signed with a fresh nonce).
    expect(second[0].signatures[0].signature).toBe(first[0].signatures[0].signature);
    expect(second[1].signatures[0].signature).toBe(first[1].signatures[0].signature);
  });

  it("returns [] for a revealed-only spec", async () => {
    const crypto = new FakeStealthCrypto();
    const provider = stubProvider();
    const spec = await new StealthTransfer(provider, RESOURCE, crypto)
      .spendRevealedInput(ACCOUNT, 1000n)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 1000n, resourceAddress: RESOURCE }))
      .prepare();

    const wallet = walletWith({ addr: ACCOUNT, signer: TestSigner.generate(VIEW_SECRET) });
    const authorizer = WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto });
    const tx = await authorizer.prepare(provider);
    await expect(tx.createAuthorizations()).resolves.toEqual([]);
  });

  it("throws guidance when the owner's signer cannot produce stealth signatures", async () => {
    const crypto = new FakeStealthCrypto();
    const utxoA = await ownedUtxo(crypto, NONCE_A, 600n, MASK_A);
    const provider = stubProvider({ getStealthUtxo: vi.fn(async () => utxoA) });
    const spec = await new StealthTransfer(provider, RESOURCE, crypto)
      .spendStealthInput(ACCOUNT, COMMITMENT_A)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 600n, resourceAddress: RESOURCE }))
      .prepare();

    // A signer WITHOUT addStealthSignature (and no view secret needs — pass viewSecret).
    const plainSigner: Signer = {
      getAddress: async () => ACCOUNT,
      getPublicKey: async () => new Uint8Array(32),
      signTransaction: async (_tx: UnsignedTransactionV1, _sealPk: Uint8Array) => [],
    };
    const wallet = new OotleWallet();
    wallet.registerKeyProvider(ACCOUNT, plainSigner);
    wallet.setDefaultSigner(ACCOUNT);

    const authorizer = WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto, viewSecret: VIEW_SECRET });
    const tx = await authorizer.prepare(provider);
    await expect(tx.createAuthorizations()).rejects.toThrow(/SecretKeyWallet|addStealthSignature|one-time/);
  });
});

describe("AuthorizedTransfer end-to-end (no network)", () => {
  it("prepare → createAuthorizations → addSignature → seal yields a sealed envelope, sharing one seal keypair", async () => {
    signTransactionMock.mockClear();
    sealTransactionMock.mockClear();

    const crypto = new FakeStealthCrypto();
    const utxoA = await ownedUtxo(crypto, NONCE_A, 600n, MASK_A);
    const utxoB = await ownedUtxo(crypto, NONCE_B, 400n, MASK_B);
    const getStealthUtxo = vi.fn(async (_res: string, commitment: Uint8Array) =>
      toHexStr(commitment) === toHexStr(COMMITMENT_A) ? utxoA : utxoB,
    );
    const provider = stubProvider({ getStealthUtxo });
    const spec = await buildTwoInputSpec(crypto, provider);

    const signer = TestSigner.generate(VIEW_SECRET);
    const wallet = walletWith({ addr: ACCOUNT, signer });

    const authorizer = WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto, viewSecret: VIEW_SECRET });
    const tx = await authorizer.prepare(provider);
    const auths = await tx.createAuthorizations();
    expect(auths).toHaveLength(2);

    const envelope = await tx.seal();
    expect(envelope).toBe("SEALED_ENVELOPE");
    expect(signTransactionMock).toHaveBeenCalledTimes(1);
    expect(sealTransactionMock).toHaveBeenCalledTimes(1);

    // signTransaction was called with the SHARED seal keypair (so the seal-signature hash
    // matches the one-time authorizations' hash).
    const [signers, , seal] = signTransactionMock.mock.calls[0];
    expect(toHexStr((seal as { public_key: Uint8Array }).public_key)).toBe(toHexStr(SEAL_PUBLIC_KEY));
    // The account-key signer (the wallet) is present, plus a static signer carrying the
    // one-time authorizations.
    expect(signers).toContain(wallet);
    expect(signers.length).toBe(2);
    const staticSigner = signers.find((s) => s !== wallet);
    if (staticSigner === undefined) throw new Error("expected a static signer carrying the one-time authorizations");
    const staticSigs = await staticSigner.signTransaction(spec.unsignedTx, SEAL_PUBLIC_KEY, []);
    // EXACTLY one one-time signature per stealth input (2 inputs → 2), even though
    // createAuthorizations() was explicitly called before seal() — proving the memoized
    // cache prevents the seal from double-counting them (FINDING #3). No extra addSignature
    // here, so the count is purely the two one-time auths.
    expect(staticSigs).toHaveLength(2);
    // The sealed one-time signatures are byte-identical to the ones createAuthorizations()
    // returned to the caller — not re-signed with a fresh random nonce.
    const sealedNonces = staticSigs.map((s) => s.signature).sort();
    const authNonces = auths
      .flatMap((a) => a.signatures)
      .map((s) => s.signature)
      .sort();
    expect(sealedNonces).toEqual(authNonces);
  });

  it("seal() includes exactly one one-time signature per input WITHOUT a prior createAuthorizations() call", async () => {
    signTransactionMock.mockClear();
    sealTransactionMock.mockClear();

    const crypto = new FakeStealthCrypto();
    const utxoA = await ownedUtxo(crypto, NONCE_A, 600n, MASK_A);
    const utxoB = await ownedUtxo(crypto, NONCE_B, 400n, MASK_B);
    const getStealthUtxo = vi.fn(async (_res: string, commitment: Uint8Array) =>
      toHexStr(commitment) === toHexStr(COMMITMENT_A) ? utxoA : utxoB,
    );
    const provider = stubProvider({ getStealthUtxo });
    const spec = await buildTwoInputSpec(crypto, provider);

    const signer = TestSigner.generate(VIEW_SECRET);
    const wallet = walletWith({ addr: ACCOUNT, signer });

    const authorizer = WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto, viewSecret: VIEW_SECRET });
    const tx = await authorizer.prepare(provider);

    // seal() WITHOUT a prior createAuthorizations() call — the seal must still pick up the
    // one-time authorizations exactly once each.
    await tx.seal();

    const [signers] = signTransactionMock.mock.calls[0];
    const staticSigner = signers.find((s) => s !== wallet);
    if (staticSigner === undefined) throw new Error("expected a static signer carrying the one-time authorizations");
    const staticSigs = await staticSigner.signTransaction(spec.unsignedTx, SEAL_PUBLIC_KEY, []);
    expect(staticSigs).toHaveLength(2);
  });
});

describe("AuthorizedTransfer authorizer set", () => {
  async function preparedTransfer(): Promise<{ tx: AuthorizedTransfer; accountKey: Uint8Array }> {
    const crypto = new FakeStealthCrypto();
    const utxoA = await ownedUtxo(crypto, NONCE_A, 600n, MASK_A);
    const utxoB = await ownedUtxo(crypto, NONCE_B, 400n, MASK_B);
    const getStealthUtxo = vi.fn(async (_res: string, commitment: Uint8Array) =>
      toHexStr(commitment) === toHexStr(COMMITMENT_A) ? utxoA : utxoB,
    );
    const provider = stubProvider({ getStealthUtxo });
    const spec = await buildTwoInputSpec(crypto, provider);
    const signer = TestSigner.generate(VIEW_SECRET);
    const wallet = walletWith({ addr: ACCOUNT, signer });
    const tx = await WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto, viewSecret: VIEW_SECRET }).prepare(
      provider,
    );
    return { tx, accountKey: await signer.getPublicKey() };
  }

  it("holds the account key, each input's one-time key from its UTXO, and declared co-signers, in canonical order", async () => {
    const { tx, accountKey } = await preparedTransfer();
    const coSigner = generateKeypair().public_key;
    tx.addAuthorizer(coSigner);

    const keys = (await tx.getAuthorizerPublicKeys()).map(toHexStr);

    // `ownedUtxo` names each input's nonce as its one-time spend key.
    expect(keys).toEqual([toHexStr(accountKey), NONCE_A, NONCE_B, toHexStr(coSigner)].sort());
  });

  it("seals over that same set", async () => {
    signTransactionMock.mockClear();
    const { tx } = await preparedTransfer();
    await tx.seal();
    const [, , , authorizers] = signTransactionMock.mock.calls[0];
    expect(authorizers?.map(toHexStr)).toEqual((await tx.getAuthorizerPublicKeys()).map(toHexStr));
  });

  it("refuses a co-signer once the set is fixed", async () => {
    const { tx } = await preparedTransfer();
    await tx.createAuthorizations();
    expect(() => tx.addAuthorizer(generateKeypair().public_key)).toThrow(WalletError);
  });

  it("isolates getSealPublicKey, addAuthorizer, and getAuthorizerPublicKeys buffers and validates co-signer length", async () => {
    const { tx } = await preparedTransfer();
    expect(() => tx.addAuthorizer(new Uint8Array(31))).toThrow(InvalidArgumentError);

    const coSigner = new Uint8Array(generateKeypair().public_key);
    const expectedCoSignerHex = toHexStr(coSigner);
    tx.addAuthorizer(coSigner);
    // Zero caller input buffer before getAuthorizerPublicKeys() fixes the set.
    coSigner.fill(0);

    const expectedSealHex = toHexStr(tx.getSealPublicKey());
    tx.getSealPublicKey().fill(0);
    expect(toHexStr(tx.getSealPublicKey())).toBe(expectedSealHex);

    const firstSet = await tx.getAuthorizerPublicKeys();
    expect(firstSet.map(toHexStr)).toContain(expectedCoSignerHex);
    firstSet[0].fill(0xff);
    firstSet.pop();

    const secondSet = await tx.getAuthorizerPublicKeys();
    expect(secondSet.map(toHexStr)).toContain(expectedCoSignerHex);
    expect(secondSet.some((k) => toHexStr(k) === "ff".repeat(32))).toBe(false);
  });

  it("deduplicates concurrent createAuthorizations() + seal() onto a single one-time signing pass", async () => {
    signTransactionMock.mockClear();
    const crypto = new FakeStealthCrypto();
    const utxoA = await ownedUtxo(crypto, NONCE_A, 600n, MASK_A);
    const provider = stubProvider({ getStealthUtxo: vi.fn(async () => utxoA) });
    const spec = await new StealthTransfer(provider, RESOURCE, crypto)
      .spendStealthInput(ACCOUNT, COMMITMENT_A)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 600n, resourceAddress: RESOURCE }))
      .prepare();

    const signer = TestSigner.generate(VIEW_SECRET);
    const stealthSpy = vi.spyOn(signer, "addStealthSignature").mockImplementation(async (json, nonce, seal, ctx) => {
      await new Promise((r) => setTimeout(r, 15));
      return TestSigner.prototype.addStealthSignature.call(signer, json, nonce, seal, ctx);
    });
    const wallet = walletWith({ addr: ACCOUNT, signer });
    const tx = await WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto, viewSecret: VIEW_SECRET }).prepare(
      provider,
    );

    const [authsA, authsB] = await Promise.all([
      tx.createAuthorizations(),
      tx.seal().then(() => tx.createAuthorizations()),
    ]);
    expect(stealthSpy).toHaveBeenCalledTimes(1);
    expect(authsA).toBe(authsB);
  });

  it("isolates options.viewSecret from caller zeroing and rejects non-32-byte viewSecret with InvalidArgumentError", async () => {
    const crypto = new FakeStealthCrypto();
    const utxoA = await ownedUtxo(crypto, NONCE_A, 600n, MASK_A);
    const provider = stubProvider({ getStealthUtxo: vi.fn(async () => utxoA) });
    const spec = await new StealthTransfer(provider, RESOURCE, crypto)
      .spendStealthInput(ACCOUNT, COMMITMENT_A)
      .toStealthOutput(createOutput({ destination: DESTINATION, amount: 600n, resourceAddress: RESOURCE }))
      .prepare();

    const wallet = walletWith({ addr: ACCOUNT, signer: TestSigner.generate(VIEW_SECRET) });
    expect(() => WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto, viewSecret: new Uint8Array(31) })).toThrow(
      InvalidArgumentError,
    );

    const callerViewSecret = new Uint8Array(VIEW_SECRET);
    const authorizer = WalletStealthAuthorizer.fromSpec(wallet, spec, { crypto, viewSecret: callerViewSecret });
    callerViewSecret.fill(0);

    await expect(authorizer.prepare(provider)).resolves.toBeDefined();
  });
});
