//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import type {
  GetSubstatesResponse,
  GetTemplateDefinitionResponse,
  IndexerGetSubstateResponse,
  IndexerGetTransactionResultResponse,
  IndexerSubmitTransactionResponse,
  ListRecentTransactionsRequest,
  ListRecentTransactionsResponse,
  SubstateId,
  InputDeclaration,
  TransactionEnvelope,
} from "@tari-project/ootle-ts-bindings";
import type { Provider } from "@tari-project/ootle";
import {
  IndexerClientError,
  InvalidArgumentError,
  Network,
  SubstateNotFoundError,
  stealthUtxoSubstateId,
} from "@tari-project/ootle";
import { IndexerClient } from "@tari-project/indexer-client";
import { isNotFoundError } from "./not-found";
import { PendingTransaction, TransactionWatcher } from "./tx-watcher";

const MAX_SUBSTATES_PER_FETCH = 20;

export interface IndexerProviderOptions {
  /** Base URL of the indexer REST API, e.g. "http://localhost:18300" */
  url: string;
  network: Network;
  /** Default timeout for `watchTransaction`, in milliseconds. Defaults to 60000ms. */
  defaultTransactionTimeoutMs?: number;
}

export class IndexerProvider implements Provider {
  private readonly client: IndexerClient;
  private readonly _network: Network;
  private readonly _url: string;
  private _watcher: TransactionWatcher | null = null;
  readonly defaultTransactionTimeoutMs: number;

  private constructor(client: IndexerClient, network: Network, url: string, defaultTransactionTimeoutMs: number) {
    this.client = client;
    this._network = network;
    this._url = url;
    this.defaultTransactionTimeoutMs = defaultTransactionTimeoutMs;
  }

  /**
   * Creates an IndexerProvider and verifies connectivity by fetching the indexer identity.
   */
  public static async connect(options: IndexerProviderOptions): Promise<IndexerProvider> {
    if (options.url.trim() === "") {
      throw new InvalidArgumentError("IndexerProvider.connect: url must be a non-empty string");
    }
    const timeoutMs = options.defaultTransactionTimeoutMs ?? 60_000;
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new InvalidArgumentError(
        `IndexerProvider.connect: defaultTransactionTimeoutMs must be a positive finite number, got ${timeoutMs}`,
      );
    }
    const client = IndexerClient.usingFetchTransport(options.url);
    await client.identityGet();
    return new IndexerProvider(client, options.network, options.url, timeoutMs);
  }

  /** Exposes the underlying IndexerClient for advanced use (e.g. resolveWantInputs). */
  public getClient(): IndexerClient {
    return this.client;
  }

  /**
   * Returns a `PendingTransaction` that resolves via SSE when the network
   * finalises the transaction, falling back to REST polling on timeout.
   *
   * The `TransactionWatcher` SSE loop is created lazily on the first call
   * and reused for all subsequent calls on this provider instance.
   */
  public watchTransactionSSE(txId: string, timeoutMs?: number): PendingTransaction {
    if (!this._watcher) {
      this._watcher = new TransactionWatcher(this._url);
      this._watcher.start();
    }
    return this._watcher.watch(txId, this.client, timeoutMs ?? this.defaultTransactionTimeoutMs);
  }

  /**
   * Stops the SSE `TransactionWatcher` if one is running.
   * Call this when the provider is no longer needed to release the connection.
   */
  public stopWatcher(): void {
    this._watcher?.stop();
    this._watcher = null;
  }

  public network(): Network {
    return this._network;
  }

  public async getCurrentEpoch(): Promise<number> {
    const stats = await this.client.epochManagerStats();
    return stats.current_epoch;
  }

  public async getSubstate(substateId: string, version: number | null = null): Promise<IndexerGetSubstateResponse> {
    try {
      return await this.client.substatesGet(substateId, {
        version,
        local_search_only: false,
        include_proof: false,
      });
    } catch (error) {
      if (isNotFoundError(error)) {
        const at = version === null ? "" : ` at version ${version}`;
        throw new SubstateNotFoundError(`Substate "${substateId}"${at} not found`, {
          cause: error,
          substateId,
          version,
        });
      }
      throw error;
    }
  }

  public async getStealthUtxo(
    resourceAddress: string,
    commitment: Uint8Array,
  ): Promise<IndexerGetSubstateResponse | null> {
    const substateId = stealthUtxoSubstateId(resourceAddress, commitment);
    try {
      return await this.getSubstate(substateId);
    } catch (error) {
      // A missing UTXO (spent / never created) is a normal "not found" outcome,
      // surfaced as `null` rather than a throw.
      if (error instanceof SubstateNotFoundError) return null;
      throw error;
    }
  }

  public async fetchSubstates(requests: SubstateId[]): Promise<GetSubstatesResponse> {
    if (requests.length === 0) {
      return { substates: {}, proofs: {}, commit_proofs: {} };
    }

    const substates: GetSubstatesResponse["substates"] = {};
    const proofs: GetSubstatesResponse["proofs"] = {};
    const commitProofs: GetSubstatesResponse["commit_proofs"] = {};

    for (let i = 0; i < requests.length; i += MAX_SUBSTATES_PER_FETCH) {
      const batch = requests.slice(i, i + MAX_SUBSTATES_PER_FETCH);
      const res = await this.client.fetchSubstates({ requests: batch, cached_only: false, include_proofs: false });
      Object.assign(substates, res.substates);
      Object.assign(proofs, res.proofs);
      Object.assign(commitProofs, res.commit_proofs);
    }

    return { substates, proofs, commit_proofs: commitProofs };
  }

  public async getTemplateDefinition(templateAddress: string): Promise<GetTemplateDefinitionResponse> {
    // The indexer REST route `/templates/{template_address}` parses `Hash32` (bare 64-char hex),
    // whereas `SubstateId::Template` displays with a `template_` prefix — accept both forms.
    const bareAddress = templateAddress.startsWith("template_")
      ? templateAddress.slice("template_".length)
      : templateAddress;
    // The external IndexerClient.templatesGet() is typed as returning TemplatesGetResponse
    // (wallet type), but the indexer REST endpoint actually returns GetTemplateDefinitionResponse.
    return this.client.templatesGet(bareAddress) as unknown as Promise<GetTemplateDefinitionResponse>;
  }

  public async submitTransaction(envelope: TransactionEnvelope): Promise<IndexerSubmitTransactionResponse> {
    // The external IndexerClient.submitTransaction() is typed as TransactionSubmitRequest
    // (wallet type with seal_signer, etc.), but the indexer REST endpoint accepts
    // IndexerSubmitTransactionRequest ({ transaction: TransactionEnvelope }).
    // Use the transport directly to send the correct request shape.
    return this.client
      .getTransport()
      .sendPost<IndexerSubmitTransactionResponse>("transactions", { transaction: envelope });
  }

  public async getTransactionResult(transactionId: string): Promise<IndexerGetTransactionResultResponse> {
    return this.client.getTransactionResult(transactionId);
  }

  public async resolveInputs(inputs: InputDeclaration[]): Promise<InputDeclaration[]> {
    return await Promise.all(
      inputs.map(async (req): Promise<InputDeclaration> => {
        if (req.version != null) {
          return req;
        }
        try {
          const substate = await this.client.substatesGet(req.substate_id, {
            version: null,
            local_search_only: false,
            include_proof: false,
          });
          return { ...req, version: substate.version };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (isNotFoundError(error)) {
            throw new IndexerClientError(
              `Failed to find input "${req.substate_id}": ${message}. ` +
                `Verify the substate id is correct (typo? wrong network?) or wait for the producing transaction to finalize.`,
              {
                cause: error,
                url: this._url,
              },
            );
          }
          throw new IndexerClientError(
            `Failed to resolve input "${req.substate_id}": ${message}. ` +
              `Check the indexer URL points at the same network as the substate.`,
            {
              cause: error,
              url: this._url,
            },
          );
        }
      }),
    );
  }

  public async listRecentTransactions(params: ListRecentTransactionsRequest): Promise<ListRecentTransactionsResponse> {
    return await this.client.listRecentTransactions(params);
  }
}
