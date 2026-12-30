import crypto from "node:crypto";
import { TransactionBuilder } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASES, type StellarNetwork } from "../config/networks";
import type { ActionKind, AutopilotRepository, Policy, WatchTarget } from "../db/types";
import type { AlertDispatcher } from "../notifications/dispatcher";
import { batchLedgerKeys } from "../policy/batcher";
import type { RpcPool } from "../rpc/pool";
import {
  buildExtendFootprintTx,
  buildRestoreFootprintTx,
  simulateAndAssembleTx,
} from "../tx/builder";
import { evaluateGuardrails, type GuardrailConfig } from "../tx/guardrails";
import type { Signer } from "../tx/types";
import { logger } from "../utils/logger";

export interface AutoSubmitSummary {
  batchesProcessed: number;
  submitted: number;
  confirmed: number;
  dryRun: number;
  blocked: number;
  failed: number;
}

export interface AutoSubmitterOptions {
  guardrails: GuardrailConfig;
  signer?: Signer;
  dispatcher?: AlertDispatcher;
  feeStroops?: string;
  confirmTimeoutMs?: number;
  confirmPollIntervalMs?: number;
}

/**
 * End-to-end auto-extension / auto-restoration pipeline:
 * candidates -> group by (network, policy) -> batch -> build unsigned XDR ->
 * evaluate guardrails -> sign -> RPC sendTransaction -> audit & spend ledger.
 */
export class AutoSubmitter {
  constructor(
    private readonly repo: AutopilotRepository,
    private readonly rpcPool: RpcPool,
    private readonly options: AutoSubmitterOptions,
  ) {}

  async processCandidates(extendIds: string[], restoreIds: string[]): Promise<AutoSubmitSummary> {
    const summary: AutoSubmitSummary = {
      batchesProcessed: 0,
      submitted: 0,
      confirmed: 0,
      dryRun: 0,
      blocked: 0,
      failed: 0,
    };

    const policiesById = new Map<string, Policy>();
    for (const p of await this.repo.listPolicies()) {
      policiesById.set(p.id, p);
    }

    const nextSeqByNetwork = new Map<StellarNetwork, bigint>();
    await this.handleKind("extend", extendIds, policiesById, nextSeqByNetwork, summary);
    await this.handleKind("restore", restoreIds, policiesById, nextSeqByNetwork, summary);
    return summary;
  }

  private async handleKind(
    kind: ActionKind,
    targetIds: string[],
    policiesById: Map<string, Policy>,
    nextSeqByNetwork: Map<StellarNetwork, bigint>,
    summary: AutoSubmitSummary,
  ): Promise<void> {
    if (targetIds.length === 0) return;

    const groups = new Map<string, WatchTarget[]>();
    for (const id of targetIds) {
      const target = await this.repo.getTarget(id);
      if (!target) continue;
      const groupKey = `${target.network}:${target.policyId ?? "none"}`;
      const list = groups.get(groupKey) ?? [];
      list.push(target);
      groups.set(groupKey, list);
    }

    for (const targets of groups.values()) {
      const first = targets[0];
      if (!first) continue;
      const network = first.network;
      const policy = first.policyId ? (policiesById.get(first.policyId) ?? null) : null;
      const maxBatchKeys = policy?.maxBatchKeys ?? 25;
      const extendToLedgers = policy?.targetTtlLedgers ?? 100_000;
      const batches = batchLedgerKeys(
        targets.map((t) => t.keyXdr),
        maxBatchKeys,
      );

      const targetIdByKey = new Map(targets.map((t) => [t.keyXdr, t.id]));

      for (const batch of batches) {
        summary.batchesProcessed += 1;
        const batchTargetIds = batch.keys
          .map((k) => targetIdByKey.get(k))
          .filter((id): id is string => Boolean(id));

        const allAllowlisted =
          kind === "extend"
            ? Boolean(policy?.autoExtendEnabled)
            : Boolean(policy?.autoRestoreEnabled);

        const spentTodayStroops = await this.repo.getDailySpendStroops(network);
        const estimatedFeeStroops = Number(this.options.feeStroops ?? 100);
        const decision = evaluateGuardrails(this.options.guardrails, {
          estimatedFeeStroops,
          spentTodayStroops,
          allTargetsAllowlisted: allAllowlisted,
        });

        if (!decision.allowed) {
          await this.repo.recordAction({
            network,
            kind,
            status: "guardrail_blocked",
            keyCount: batch.keys.length,
            targetIds: batchTargetIds,
            feeStroops: estimatedFeeStroops,
            reason: decision.reason,
          });
          summary.blocked += 1;
          await this.notifyBlocked(network, kind, batchTargetIds, decision.reason ?? "Blocked");
          continue;
        }

        if (!this.options.signer) {
          await this.repo.recordAction({
            network,
            kind,
            status: "guardrail_blocked",
            keyCount: batch.keys.length,
            targetIds: batchTargetIds,
            feeStroops: estimatedFeeStroops,
            reason: "No signer configured",
          });
          summary.blocked += 1;
          continue;
        }

        try {
          const sourcePublicKey = this.options.signer.getPublicKey();
          let currentSeq = nextSeqByNetwork.get(network);
          if (currentSeq === undefined) {
            const account = await this.rpcPool.execute(network, (server) =>
              server.getAccount(sourcePublicKey),
            );
            currentSeq = BigInt(account.sequenceNumber());
            nextSeqByNetwork.set(network, currentSeq);
          }

          const built =
            kind === "extend"
              ? buildExtendFootprintTx({
                  network,
                  sourcePublicKey,
                  sequence: currentSeq.toString(),
                  keyXdrs: batch.keys,
                  extendToLedgers,
                  feeStroops: this.options.feeStroops,
                })
              : buildRestoreFootprintTx({
                  network,
                  sourcePublicKey,
                  sequence: currentSeq.toString(),
                  keyXdrs: batch.keys,
                  feeStroops: this.options.feeStroops,
                });

          // Simulate to populate accurate Soroban resource footprint & fees before submission.
          const simulated = await simulateAndAssembleTx(this.rpcPool, network, built.txXdr);
          const simulatedFeeStroops = simulated.estimatedFeeStroops;

          const postSimDecision = evaluateGuardrails(this.options.guardrails, {
            estimatedFeeStroops: simulatedFeeStroops,
            spentTodayStroops,
            allTargetsAllowlisted: allAllowlisted,
          });
          if (!postSimDecision.allowed) {
            await this.repo.recordAction({
              network,
              kind,
              status: "guardrail_blocked",
              keyCount: built.keyCount,
              targetIds: batchTargetIds,
              feeStroops: simulatedFeeStroops,
              reason: postSimDecision.reason,
            });
            summary.blocked += 1;
            await this.notifyBlocked(
              network,
              kind,
              batchTargetIds,
              postSimDecision.reason ?? "Blocked",
            );
            continue;
          }

          if (postSimDecision.mode === "dry_run") {
            await this.repo.recordAction({
              network,
              kind,
              status: "dry_run",
              keyCount: built.keyCount,
              targetIds: batchTargetIds,
              feeStroops: simulatedFeeStroops,
              reason: postSimDecision.reason,
            });
            summary.dryRun += 1;
            continue;
          }

          const signed = await this.options.signer.sign({
            network,
            txXdr: simulated.txXdr,
            estimatedFeeStroops: simulatedFeeStroops,
            targetIds: batchTargetIds,
          });
          const tx = TransactionBuilder.fromXDR(signed.signedTxXdr, NETWORK_PASSPHRASES[network]);
          const sendRes = await this.rpcPool.execute(network, (server) =>
            server.sendTransaction(tx),
          );

          if (sendRes.status !== "PENDING" && sendRes.status !== "DUPLICATE") {
            nextSeqByNetwork.delete(network);
            await this.repo.recordAction({
              network,
              kind,
              status: "failed",
              keyCount: built.keyCount,
              targetIds: batchTargetIds,
              txHash: sendRes.hash,
              feeStroops: simulatedFeeStroops,
              reason: `sendTransaction rejected with status ${sendRes.status}`,
            });
            summary.failed += 1;
            continue;
          }

          // Advance sequence for subsequent batches on the same network in this run.
          nextSeqByNetwork.set(network, currentSeq + 1n);

          const confirmation = await this.waitForConfirmation(network, sendRes.hash);
          if (confirmation.status === "FAILED") {
            nextSeqByNetwork.delete(network);
            await this.repo.recordAction({
              network,
              kind,
              status: "failed",
              keyCount: built.keyCount,
              targetIds: batchTargetIds,
              txHash: sendRes.hash,
              feeStroops: simulatedFeeStroops,
              reason: confirmation.reason ?? "Transaction failed on-chain",
            });
            summary.failed += 1;
            continue;
          }

          if (confirmation.status === "SUCCESS") {
            await this.repo.recordAction({
              network,
              kind,
              status: "confirmed",
              keyCount: built.keyCount,
              targetIds: batchTargetIds,
              txHash: sendRes.hash,
              feeStroops: simulatedFeeStroops,
              reason: "SUCCESS",
            });
            await this.repo.recordSpend({
              network,
              feeStroops: simulatedFeeStroops,
              txHash: sendRes.hash,
            });
            summary.confirmed += 1;
            summary.submitted += 1;
            continue;
          }

          // Pending timeout (or mock without getTransaction): record submitted conservatively
          await this.repo.recordAction({
            network,
            kind,
            status: "submitted",
            keyCount: built.keyCount,
            targetIds: batchTargetIds,
            txHash: sendRes.hash,
            feeStroops: simulatedFeeStroops,
            reason: sendRes.status,
          });
          await this.repo.recordSpend({
            network,
            feeStroops: simulatedFeeStroops,
            txHash: sendRes.hash,
          });
          summary.submitted += 1;
        } catch (err) {
          nextSeqByNetwork.delete(network);
          const reason = err instanceof Error ? err.message : "Auto-submit error";
          await this.repo.recordAction({
            network,
            kind,
            status: "failed",
            keyCount: batch.keys.length,
            targetIds: batchTargetIds,
            feeStroops: estimatedFeeStroops,
            reason,
          });
          summary.failed += 1;
          logger.error({ err, network, kind }, "Auto-submit batch failed");
        }
      }
    }
  }

  private async waitForConfirmation(
    network: StellarNetwork,
    txHash: string,
  ): Promise<{ status: "SUCCESS" | "FAILED" | "TIMEOUT"; reason?: string }> {
    const timeoutMs = this.options.confirmTimeoutMs ?? 30_000;
    const pollIntervalMs = this.options.confirmPollIntervalMs ?? 1_000;
    const deadline = Date.now() + timeoutMs;

    while (Date.now() <= deadline) {
      const txRes = await this.rpcPool.execute(network, async (server) => {
        if (typeof server.getTransaction !== "function") {
          return null;
        }
        return server.getTransaction(txHash);
      });
      if (txRes === null) {
        return { status: "TIMEOUT" };
      }
      if (txRes.status === "SUCCESS") {
        return { status: "SUCCESS" };
      }
      if (txRes.status === "FAILED") {
        return { status: "FAILED", reason: "Soroban transaction failed in ledger execution" };
      }
      if (Date.now() + pollIntervalMs > deadline) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    return { status: "TIMEOUT" };
  }

  private async notifyBlocked(
    network: StellarNetwork,
    kind: ActionKind,
    targetIds: string[],
    reason: string,
  ): Promise<void> {
    if (!this.options.dispatcher) return;
    await this.options.dispatcher.enqueueForAllChannels(
      {
        id: crypto.randomUUID(),
        severity: "warn",
        network,
        targetId: targetIds[0] ?? "batch",
        contractId: null,
        status: "critical",
        ledgersRemaining: null,
        estimatedExpiresAt: null,
        message: `Auto-${kind} blocked by guardrail: ${reason}`,
        occurredAt: new Date().toISOString(),
      },
      300,
    );
  }
}
