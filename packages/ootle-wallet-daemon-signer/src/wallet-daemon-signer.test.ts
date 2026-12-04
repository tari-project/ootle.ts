//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

// Unit tests for `WalletDaemonSigner`. Stubs `WalletDaemonClient.usingFetchTransport`
// via `vi.spyOn` (the same pattern `indexer-provider.test.ts` uses for the indexer
// transport). Every test installs its own per-case stub in the `it` body so the
// behaviour the case wants is local — `beforeEach` is intentionally avoided here.

import type { UnsignedTransactionV1 } from "@tari-project/ootle-ts-bindings";
import { WalletDaemonClient } from "@tari-project/wallet_jrpc_client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InvalidArgumentError,
  Network,
  SignerError,
  StealthInputsStatement,
  StealthOutputsStatement,
  StealthTransferStatement,
  statementAsWire,
  stealthTransferInstruction,
} from "@tari-project/ootle";
import { WalletDaemonSigner } from "./wallet-daemon-signer";

interface StubDaemonClient {
  setToken: ReturnType<typeof vi.fn>;
  setReauthenticationEnabled: ReturnType<typeof vi.fn>;
  accountsGetDefault: ReturnType<typeof vi.fn>;
  sendRequest: ReturnType<typeof vi.fn>;
  authGetMethod: ReturnType<typeof vi.fn>;
  authRequest: ReturnType<typeof vi.fn>;
}

function defaultStubDaemonClient(overrides: Partial<StubDaemonClient> = {}): StubDaemonClient {
  return {
    setToken: vi.fn(),
    setReauthenticationEnabled: vi.fn(),
    accountsGetDefault: vi.fn(),
    sendRequest: vi.fn(),
    authGetMethod: vi.fn().mockResolvedValue({ method: "none" }),
    authRequest: vi.fn().mockResolvedValue("auto-token"),
    ...overrides,
  };
}

function installClient(client: StubDaemonClient): void {
  vi.spyOn(WalletDaemonClient, "usingFetchTransport").mockReturnValue(client as unknown as WalletDaemonClient);
}

/**
 * A canned `accountsGetDefault` response with the minimum fields
 * `fetchAccountInfo` reads. The public_key is a 64-char hex (32 bytes).
 */
const OWNER_PUBLIC_KEY_HEX = "ab".repeat(32);
const ACCOUNT_ADDRESS = "component_account_aaaa";

function accountsGetDefaultResponse() {
  return {
    account: { owner_public_key: OWNER_PUBLIC_KEY_HEX },
    address: ACCOUNT_ADDRESS,
  };
}

describe("WalletDaemonSigner.new", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("constructs without calling the daemon, calls setToken, and does not start authentication", () => {
    const client = defaultStubDaemonClient();
    installClient(client);

    const signer = WalletDaemonSigner.new({ url: "http://localhost:18103", authToken: "prebaked-token" });

    expect(signer).toBeInstanceOf(WalletDaemonSigner);
    expect(client.setToken).toHaveBeenCalledWith("prebaked-token");
    expect(client.authGetMethod).not.toHaveBeenCalled();
    expect(client.accountsGetDefault).not.toHaveBeenCalled();
  });

  it("normalizes bare daemon origin URLs (and surrounding whitespace) to /json_rpc while preserving explicit paths", () => {
    const client = defaultStubDaemonClient();
    const spy = vi
      .spyOn(WalletDaemonClient, "usingFetchTransport")
      .mockReturnValue(client as unknown as WalletDaemonClient);

    WalletDaemonSigner.new({ url: "  http://localhost:18103  ", authToken: "t" });
    WalletDaemonSigner.new({ url: "http://localhost:18103/", authToken: "t" });
    WalletDaemonSigner.new({ url: "http://127.0.0.1:5100/json_rpc", authToken: "t" });
    WalletDaemonSigner.new({ url: "http://127.0.0.1:5100/json-rpc", authToken: "t" });
    WalletDaemonSigner.new({ url: "/json_rpc", authToken: "t" });

    expect(spy.mock.calls.map((c) => c[0])).toEqual([
      "http://localhost:18103/json_rpc",
      "http://localhost:18103/json_rpc",
      "http://127.0.0.1:5100/json_rpc",
      "http://127.0.0.1:5100/json-rpc",
      "/json_rpc",
    ]);
  });

  it("rejects empty, whitespace-only, or non-HTTP(S) URLs and empty authToken with InvalidArgumentError", () => {
    installClient(defaultStubDaemonClient());

    expect(() => WalletDaemonSigner.new({ url: "   ", authToken: "t" })).toThrow(InvalidArgumentError);
    expect(() => WalletDaemonSigner.new({ url: "ftp://localhost:18103", authToken: "t" })).toThrow(
      InvalidArgumentError,
    );
    expect(() => WalletDaemonSigner.new({ url: "http://localhost:18103", authToken: "   " })).toThrow(
      InvalidArgumentError,
    );
  });

  it("disables reauthentication before setting an API key (tw_) so WalletDaemonClient emits no warning", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const signer = WalletDaemonSigner.new({ url: "http://localhost:18103", authToken: "tw_live_agent_key" });

    expect(signer).toBeInstanceOf(WalletDaemonSigner);
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe("WalletDaemonSigner.connect", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("skips authenticate when an authToken is supplied; calls setToken + fetchAccountInfo only", async () => {
    const client = defaultStubDaemonClient({
      accountsGetDefault: vi.fn().mockResolvedValue(accountsGetDefaultResponse()),
    });
    installClient(client);

    const signer = await WalletDaemonSigner.connect({ url: "http://localhost:18103", authToken: "user-token" });

    expect(client.setToken).toHaveBeenCalledWith("user-token");
    expect(client.authGetMethod).not.toHaveBeenCalled();
    expect(client.setReauthenticationEnabled).toHaveBeenCalledWith(true);
    expect(client.accountsGetDefault).toHaveBeenCalledTimes(1);
    expect(await signer.getAddress()).toBe(ACCOUNT_ADDRESS);
  });

  it("authenticates and threads the resulting token through setToken when no authToken is supplied", async () => {
    const client = defaultStubDaemonClient({
      accountsGetDefault: vi.fn().mockResolvedValue(accountsGetDefaultResponse()),
      authGetMethod: vi.fn().mockResolvedValue({ method: "none" }),
      authRequest: vi.fn().mockResolvedValue("freshly-issued-token"),
    });
    installClient(client);

    await WalletDaemonSigner.connect({ url: "http://localhost:18103" });

    expect(client.authGetMethod).toHaveBeenCalledTimes(1);
    expect(client.authRequest).toHaveBeenCalledTimes(1);
    expect(client.setToken).toHaveBeenCalledWith("freshly-issued-token");
    expect(client.setReauthenticationEnabled).toHaveBeenCalledWith(true);
    expect(client.accountsGetDefault).toHaveBeenCalledTimes(1);
  });

  it("keeps reauthentication disabled in connect() when an API key (tw_) is supplied and rejects blank authToken", async () => {
    const client = defaultStubDaemonClient({
      accountsGetDefault: vi.fn().mockResolvedValue(accountsGetDefaultResponse()),
    });
    installClient(client);

    await expect(WalletDaemonSigner.connect({ url: "http://localhost:18103", authToken: "" })).rejects.toThrow(
      InvalidArgumentError,
    );
    await expect(WalletDaemonSigner.connect({ url: "http://localhost:18103", authToken: "   " })).rejects.toThrow(
      InvalidArgumentError,
    );
    expect(client.authGetMethod).not.toHaveBeenCalled();

    await WalletDaemonSigner.connect({ url: "http://localhost:18103", authToken: "tw_agent_key" });
    expect(client.setReauthenticationEnabled).toHaveBeenLastCalledWith(false);
    expect(client.setReauthenticationEnabled).not.toHaveBeenCalledWith(true);
  });
});

describe("WalletDaemonSigner.signTransaction", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  // The JRPC client encodes the JSON itself; we assert on the raw object passed,
  // not its JSON string form. (This site never hashes or BORs the transaction
  // client-side, so it does not flow through any serialiser.)
  it("forwards the unsigned tx, seal public key and authorizer set (hex) via sendRequest('transactions.sign')", async () => {
    const stubSignature = {
      public_key: "00".repeat(32),
      signature: { public_nonce: "11".repeat(32), signature: "22".repeat(32) },
    };
    const client = defaultStubDaemonClient({
      sendRequest: vi.fn().mockResolvedValue({ signatures: [stubSignature] }),
    });
    installClient(client);
    const signer = WalletDaemonSigner.new({ url: "http://localhost:18103", authToken: "t" });

    const unsignedTx = {
      /* shape doesn't matter — daemon-side */
    } as unknown as UnsignedTransactionV1;
    const sealPublicKey = new Uint8Array(32).fill(0xaa);
    // Out of order on purpose: the signer forwards the set in canonical (ascending) order.
    const authorizers = [new Uint8Array(32).fill(0xcc), new Uint8Array(32).fill(0xbb)];
    const sigs = await signer.signTransaction(unsignedTx, sealPublicKey, authorizers);

    expect(sigs).toEqual([stubSignature]);
    expect(client.sendRequest).toHaveBeenCalledTimes(1);
    expect(client.sendRequest).toHaveBeenCalledWith("transactions.sign", {
      transaction: unsignedTx,
      seal_public_key: "aa".repeat(32),
      authorizers: ["bb".repeat(32), "cc".repeat(32)],
    });
  });

  it("rejects a non-32-byte seal public key without calling the daemon", async () => {
    const client = defaultStubDaemonClient({ sendRequest: vi.fn() });
    installClient(client);
    const signer = WalletDaemonSigner.new({ url: "http://localhost:18103", authToken: "t" });
    const unsignedTx = {} as unknown as UnsignedTransactionV1;

    await expect(signer.signTransaction(unsignedTx, new Uint8Array(31), [])).rejects.toThrow(/32 bytes/);
    expect(client.sendRequest).not.toHaveBeenCalled();
  });

  // The JRPC client's fetch transport stringifies bigints itself, so the signer forwards
  // a 64-bit nonce above Number.MAX_SAFE_INTEGER unchanged.
  it("forwards a bigint nonce to sendRequest unchanged", async () => {
    const client = defaultStubDaemonClient({
      sendRequest: vi.fn().mockResolvedValue({ signatures: [] }),
    });
    installClient(client);
    const signer = WalletDaemonSigner.new({ url: "http://localhost:18103", authToken: "t" });

    const largeNonce = BigInt(Number.MAX_SAFE_INTEGER) + 42n;
    const unsignedTx = { nonce: largeNonce } as unknown as UnsignedTransactionV1;
    await signer.signTransaction(unsignedTx, new Uint8Array(32).fill(0xbb), []);

    const params = client.sendRequest.mock.calls[0][1] as { transaction: { nonce: unknown } };
    expect(params.transaction).toBe(unsignedTx);
    expect(params.transaction.nonce).toBe(largeNonce);
  });

  it("unwraps StealthTransfer raw-JSON statement fragments losslessly (preserving > 2^53 u64s as bigint) for transactions.sign", async () => {
    const stubSignature = {
      public_key: "00".repeat(32),
      signature: "11".repeat(64),
    };
    const client = defaultStubDaemonClient({
      sendRequest: vi.fn().mockResolvedValue({ signatures: [stubSignature] }),
    });
    installClient(client);
    const signer = WalletDaemonSigner.new({ url: "http://localhost:18103", authToken: "t" });

    const bigU64 = 9_007_199_254_740_993n;
    const inputsStmt = new StealthInputsStatement([], bigU64, `{"inputs":[],"revealed_amount":${bigU64.toString()}}`);
    const outputsStmt = StealthOutputsStatement.fromJSON(
      `{"outputs":[{"output":{"minimum_value_promise":${bigU64.toString()},"note":"keep 9007199254740993 as text"}}],"revealed_output_amount":0}`,
    );
    const stmt = new StealthTransferStatement(inputsStmt, outputsStmt);
    const stealthIx = stealthTransferInstruction(
      { resourceAddress: "resource_" + "a".repeat(64), revealedInputBucket: null, statement: stmt },
      () => ({ id: 0, offset: null }),
    );
    const unsignedTx: UnsignedTransactionV1 = {
      network: Network.LocalNet,
      fee_instructions: [],
      instructions: [stealthIx],
      inputs: [],
      min_epoch: null,
      max_epoch: 100,
      is_seal_signer_authorized: true,
      dry_run: false,
      main_signer: "None",
      blobs: [],
      nonce: 1,
    } as unknown as UnsignedTransactionV1;
    // Sanity check: the raw carrier key is present on the input instruction.
    expect(JSON.stringify(statementAsWire(stmt))).toContain("__ootleRawJson");

    await signer.signTransaction(unsignedTx, new Uint8Array(32).fill(0xbb), []);

    const sentTx = (client.sendRequest.mock.calls[0][1] as { transaction: UnsignedTransactionV1 }).transaction;
    const sentJson = JSON.stringify(sentTx, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    expect(sentJson).not.toContain("__ootleRawJson");
    expect(sentJson).toContain(`"minimum_value_promise":"${bigU64.toString()}"`);
    expect(sentJson).toContain(`"note":"keep 9007199254740993 as text"`);
  });

  it("wraps daemon RPC errors and malformed signatures responses in SignerError", async () => {
    const rpcErr = new Error("RPC Error -32601: Method not found");
    const client = defaultStubDaemonClient({
      sendRequest: vi.fn().mockRejectedValueOnce(rpcErr).mockResolvedValueOnce({ signatures: null }),
    });
    installClient(client);
    const signer = WalletDaemonSigner.new({ url: "http://localhost:18103", authToken: "t" });
    const unsignedTx = {} as unknown as UnsignedTransactionV1;
    const sealPk = new Uint8Array(32).fill(0xaa);

    const err1 = await signer.signTransaction(unsignedTx, sealPk, []).catch((e: unknown) => e);
    expect(err1).toBeInstanceOf(SignerError);
    expect((err1 as SignerError).cause).toBe(rpcErr);

    await expect(signer.signTransaction(unsignedTx, sealPk, [])).rejects.toThrow(SignerError);
  });
});

describe("WalletDaemonSigner.fetchAccountInfo", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("populates the cached public key and address from accountsGetDefault", async () => {
    const client = defaultStubDaemonClient({
      accountsGetDefault: vi.fn().mockResolvedValue(accountsGetDefaultResponse()),
    });
    installClient(client);
    const signer = WalletDaemonSigner.new({ url: "http://localhost:18103", authToken: "t" });

    await signer.fetchAccountInfo();
    const pub = await signer.getPublicKey();

    expect(await signer.getAddress()).toBe(ACCOUNT_ADDRESS);
    expect(pub).toBeInstanceOf(Uint8Array);
    expect(pub.length).toBe(32);
  });

  it("returns a defensive copy from getPublicKey and deduplicates concurrent account-info fetches", async () => {
    const client = defaultStubDaemonClient({
      accountsGetDefault: vi.fn().mockResolvedValue(accountsGetDefaultResponse()),
    });
    installClient(client);
    const signer = WalletDaemonSigner.new({ url: "http://localhost:18103", authToken: "t" });

    const [addr, pub1] = await Promise.all([signer.getAddress(), signer.getPublicKey()]);
    expect(addr).toBe(ACCOUNT_ADDRESS);
    expect(client.accountsGetDefault).toHaveBeenCalledTimes(1);

    pub1.fill(0);
    const pub2 = await signer.getPublicKey();
    expect(pub2[0]).toBe(0xab);
  });

  it("throws SignerError when the daemon response is missing owner_public_key", async () => {
    const client = defaultStubDaemonClient({
      accountsGetDefault: vi.fn().mockResolvedValue({ account: {}, address: ACCOUNT_ADDRESS }),
    });
    installClient(client);
    const signer = WalletDaemonSigner.new({ url: "http://localhost:18103", authToken: "t" });

    await expect(signer.fetchAccountInfo()).rejects.toThrow(SignerError);
    await expect(signer.fetchAccountInfo()).rejects.toThrow(/missing public_key or address/);
  });

  it("does not cache a failure when accountsGetDefault throws synchronously", async () => {
    const client = defaultStubDaemonClient({
      accountsGetDefault: vi
        .fn()
        .mockImplementationOnce(() => {
          throw new Error("boom");
        })
        .mockResolvedValue(accountsGetDefaultResponse()),
    });
    installClient(client);
    const signer = WalletDaemonSigner.new({ url: "http://localhost:18103", authToken: "t" });

    await expect(signer.fetchAccountInfo()).rejects.toThrow(/boom/);
    expect(await signer.getAddress()).toBe(ACCOUNT_ADDRESS);
    expect(client.accountsGetDefault).toHaveBeenCalledTimes(2);
  });
});

describe("WalletDaemonSigner.getViewSecret", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects with SignerError carrying the canonical daemon-stealth-unsupported message", async () => {
    installClient(defaultStubDaemonClient());
    const signer = WalletDaemonSigner.new({ url: "http://localhost:18103", authToken: "t" });

    await expect(signer.getViewSecret()).rejects.toThrow(SignerError);
    await expect(signer.getViewSecret()).rejects.toThrow(/cannot export a view secret/);
  });
});
