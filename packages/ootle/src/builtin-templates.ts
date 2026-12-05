//   Copyright 2024 The Tari Project
//   SPDX-License-Identifier: BSD-3-Clause

import type {
  ComponentAddress,
  ResourceAddress,
  PublishedTemplateAddress,
  InputDeclaration,
  SubstateRequirement,
} from "@tari-project/ootle-ts-bindings";
import { TransactionBuilder } from "./builder";
import type { UnsignedTransactionV1 } from "@tari-project/ootle-ts-bindings";
import { microTariLiteral } from "./helpers/amount";
import { resourceAddressLiteral } from "./helpers/cbor-literal";
import { InvalidArgumentError } from "./errors";
import type { Network } from "./network";

function assertPositiveAmount(amount: bigint, context: string): void {
  if (amount <= 0n) {
    throw new InvalidArgumentError(`${context} must be positive, got ${amount}`);
  }
}

/**
 * Fluent builder for common account component invocations.
 * Mirrors `AccountInvokeBuilder` from the Rust ootle-rs crate.
 *
 * @example
 * ```ts
 * const tx = new AccountInvokeBuilder(network, maxEpoch)
 *   .feeTransactionPayFromComponent(accountAddress, 1000n)
 *   .publicTransfer(accountAddress, resourceAddress, 500n, recipientAddress)
 *   .build();
 * ```
 */
export class AccountInvokeBuilder {
  private builder: TransactionBuilder;
  private nextBucketIndex = 0;

  constructor(network: Network | number, maxEpoch: number) {
    this.builder = TransactionBuilder.new(network, maxEpoch);
  }

  private nextBucketName(): string {
    const name = `__account_transfer_${this.nextBucketIndex}`;
    this.nextBucketIndex += 1;
    return name;
  }

  /**
   * Declares the transaction's substate inputs (e.g. the source account and its
   * vaults) so the indexer resolves their versions before submission.
   */
  public withInputs(inputs: Array<SubstateRequirement | InputDeclaration>): this {
    this.builder.withInputs(inputs);
    return this;
  }

  /**
   * Adds a fee instruction paying from the account's default vault.
   */
  public feeTransactionPayFromComponent(componentAddress: ComponentAddress, maxFee: bigint): this {
    assertPositiveAmount(maxFee, "AccountInvokeBuilder.feeTransactionPayFromComponent: maxFee");
    this.builder.feeTransactionPayFromComponent(componentAddress, maxFee);
    return this;
  }

  /**
   * Transfers `amount` of `resource` from `sourceAccount` to `destinationAddress`.
   * Mirrors `AccountInvokeBuilder::public_transfer` from ootle-rs.
   */
  public publicTransfer(
    sourceAccount: ComponentAddress,
    resourceAddress: ResourceAddress,
    amount: bigint,
    destinationAddress: string,
  ): this {
    assertPositiveAmount(amount, "AccountInvokeBuilder.publicTransfer: amount");
    const bucket = this.nextBucketName();
    this.builder
      .callMethod({ componentAddress: sourceAccount, methodName: "withdraw" }, [
        resourceAddressLiteral(resourceAddress),
        microTariLiteral(amount),
      ])
      .saveVar(bucket)
      .callMethod({ componentAddress: destinationAddress, methodName: "deposit" }, [{ Workspace: bucket }]);
    return this;
  }

  /**
   * Publishes a compiled template WASM blob (standard-base64 encoded).
   * Mirrors `AccountInvokeBuilder::publish_template` from ootle-rs.
   *
   * `sourceAccount` is the fee payer; declare it via {@link feeTransactionPayFromComponent}
   * and {@link withInputs}. Pass `workspaceBucket` to capture the new template address
   * for a follow-up instruction.
   */
  public publishTemplate(
    _sourceAccount: ComponentAddress,
    templateBinaryBase64: string,
    workspaceBucket?: string,
  ): this {
    this.builder.publishTemplate(templateBinaryBase64);
    if (workspaceBucket) {
      this.builder.saveVar(workspaceBucket);
    }
    return this;
  }

  public build(): UnsignedTransactionV1 {
    return this.builder.buildUnsignedTransaction();
  }
}

/**
 * Fluent builder for common faucet component invocations.
 * Mirrors `FaucetInvokeBuilder` from the Rust ootle-rs crate.
 *
 * @example
 * ```ts
 * const tx = new FaucetInvokeBuilder(network, maxEpoch, faucetAddress)
 *   .feeTransactionPayFromComponent(accountAddress, 1000n)
 *   .takeFaucetFunds(accountAddress, 10_000n)
 *   .build();
 * ```
 */
export class FaucetInvokeBuilder {
  private builder: TransactionBuilder;
  private readonly faucetAddress: ComponentAddress;
  private nextBucketIndex = 0;

  constructor(network: Network | number, maxEpoch: number, faucetAddress: ComponentAddress) {
    this.builder = TransactionBuilder.new(network, maxEpoch);
    this.faucetAddress = faucetAddress;
  }

  private nextBucketName(): string {
    const name = `__faucet_bucket_${this.nextBucketIndex}`;
    this.nextBucketIndex += 1;
    return name;
  }

  /**
   * Declares the transaction's substate inputs (e.g. the faucet component, faucet vault,
   * and destination account) so the indexer resolves their versions before submission.
   */
  public withInputs(inputs: Array<SubstateRequirement | InputDeclaration>): this {
    this.builder.withInputs(inputs);
    return this;
  }

  public feeTransactionPayFromComponent(componentAddress: ComponentAddress, maxFee: bigint): this {
    assertPositiveAmount(maxFee, "FaucetInvokeBuilder.feeTransactionPayFromComponent: maxFee");
    this.builder.feeTransactionPayFromComponent(componentAddress, maxFee);
    return this;
  }

  /**
   * Takes `amount` of funds from the faucet and deposits them into `destinationAccount`.
   * Mirrors `FaucetInvokeBuilder::take_faucet_funds` from ootle-rs.
   */
  public takeFaucetFunds(destinationAccount: ComponentAddress, amount: bigint): this {
    assertPositiveAmount(amount, "FaucetInvokeBuilder.takeFaucetFunds: amount");
    const bucket = this.nextBucketName();
    this.builder
      .callMethod({ componentAddress: this.faucetAddress, methodName: "take_free_coins" }, [microTariLiteral(amount)])
      .saveVar(bucket)
      .callMethod({ componentAddress: destinationAccount, methodName: "deposit" }, [{ Workspace: bucket }]);
    return this;
  }

  /**
   * Takes the maximum available funds from the faucet into `destinationAccount`.
   * Mirrors `FaucetInvokeBuilder::take_max_faucet_funds` from ootle-rs.
   */
  public takeMaxFaucetFunds(destinationAccount: ComponentAddress): this {
    const bucket = this.nextBucketName();
    this.builder
      .callMethod({ componentAddress: this.faucetAddress, methodName: "take_max_free_coins" }, [])
      .saveVar(bucket)
      .callMethod({ componentAddress: destinationAccount, methodName: "deposit" }, [{ Workspace: bucket }]);
    return this;
  }

  /**
   * Publishes a template from the faucet component address.
   * Mirrors `FaucetInvokeBuilder::publish_template` from ootle-rs.
   */
  public publishTemplate(templateAddress: PublishedTemplateAddress, workspaceBucket?: string): this {
    const bucket = workspaceBucket ?? "template";
    this.builder.callFunction({ templateAddress, functionName: "new" }, []).saveVar(bucket);
    return this;
  }

  public build(): UnsignedTransactionV1 {
    return this.builder.buildUnsignedTransaction();
  }
}
