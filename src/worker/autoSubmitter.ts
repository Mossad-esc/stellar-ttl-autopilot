import crypto from "node:crypto";
import { rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASES, type StellarNetwork } from "../config/networks";
import type { ActionKind, AutopilotRepository, Policy, WatchTarget } from "../db/types";
import type { AlertDispatcher } from "../notifications/dispatcher";
import { batchLedgerKeys } from "../policy/batcher";
import type { RpcPool } from "../rpc/pool";
import { buildExtendFootprintTx, buildRestoreFootprintTx } from "../tx/builder";
import { evaluateGuardrails, type GuardrailConfig } from "../tx/guardrails";
import type { Signer } from "../tx/types";
import { logger } from "../utils/logger";

export interface AutoSubmitSummary {
  batchesProcessed: number;
  submitted: number;
  dryRun: number;
  blocked: number;
  failed: number;
}

export interface AutoSubmitterOptions {
  guardrails: GuardrailConfig;
  signer?: Signer;
  dispatcher?: AlertDispatcher;
  feeStroops?: string;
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
      dryRun: 0,
      blocked: 0,
      failed: 0,
    };

    const policiesById = new Map<string, Policy>();
    for (const p of this.repo.listPolicies()) {
      policiesById.set(p.id, p);
    }

    await this.handleKind("extend", extendIds, policiesById, summary);
    await this.handleKind("restore", restoreIds, policiesById, summary);
    return summary;
  }

  private async handleKind(
    kind: ActionKind,
    targetIds: string[],
    policiesById: Map<string, Policy>,
    summary: AutoSubmitSummary,
  ): Promise<void> {
    if (targetIds.length === 0) return;

    const groups = new Map<string, WatchTarget[]>();
    for (const id of targetIds) {
      const target = this.repo.getTarget(id);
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

        const spentTodayStroops = this.repo.getDailySpendStroops(network);
        const estimatedFeeStroops = Number(this.options.feeStroops ?? 100);
        const decision = evaluateGuardrails(this.options.guardrails, {
          estimatedFeeStroops,
          spentTodayStroops,
          allTargetsAllowlisted: allAllowlisted,
        });

        if (!decision.allowed) {
          this.repo.recordAction({
            network,
            kind,
            status: "guardrail_blocked",
            keyCount: batch.keys.length,
            targetIds: batchTargetIds,
            feeStroops: estimatedFeeStroops,
            reason: decision.reason,
          });
          summary.blocked += 1;
          this.notifyBlocked(network, kind, batchTargetIds, decision.reason ?? "Blocked");
          continue;
        }

        if (!this.options.signer) {
          this.repo.recordAction({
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
          const account = await this.rpcPool.execute(network, (server) =>
            server.getAccount(sourcePublicKey),
          );
          const built =
            kind === "extend"
              ? buildExtendFootprintTx({
                  network,
                  sourcePublicKey,
                  sequence: account.sequenceNumber(),
                  keyXdrs: batch.keys,
                  extendToLedgers,
                  feeStroops: this.options.feeStroops,
                })
              : buildRestoreFootprintTx({
                  network,
                  sourcePublicKey,
                  sequence: account.sequenceNumber(),
                  keyXdrs: batch.keys,
                  feeStroops: this.options.feeStroops,
                });

          const unsignedTx = TransactionBuilder.fromXDR(built.txXdr, NETWORK_PASSPHRASES[network]);

          // Simulate to populate accurate Soroban resource footprint & fees before submission.
          const simResult = await this.rpcPool.execute(network, (server) =>
            server.simulateTransaction(unsignedTx),
          );
          if (rpc.Api.isSimulationError(simResult)) {
            throw new Error(`Simulation failed: ${simResult.error}`);
          }
          const assembledTx = rpc.assembleTransaction(unsignedTx, simResult).build();
          const simulatedFeeStroops = Number(assembledTx.fee);

          const postSimDecision = evaluateGuardrails(this.options.guardrails, {
            estimatedFeeStroops: simulatedFeeStroops,
            spentTodayStroops,
            allTargetsAllowlisted: allAllowlisted,
          });
          if (!postSimDecision.allowed) {
            this.repo.recordAction({
              network,
              kind,
              status: "guardrail_blocked",
              keyCount: built.keyCount,
              targetIds: batchTargetIds,
              feeStroops: simulatedFeeStroops,
              reason: postSimDecision.reason,
            });
            summary.blocked += 1;
            this.notifyBlocked(network, kind, batchTargetIds, postSimDecision.reason ?? "Blocked");
            continue;
          }

          if (postSimDecision.mode === "dry_run") {
            this.repo.recordAction({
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
            txXdr: assembledTx.toXDR(),
            estimatedFeeStroops: simulatedFeeStroops,
            targetIds: batchTargetIds,
          });
          const tx = TransactionBuilder.fromXDR(signed.signedTxXdr, NETWORK_PASSPHRASES[network]);
          const sendRes = await this.rpcPool.execute(network, (server) =>
            server.sendTransaction(tx),
          );

          this.repo.recordAction({
            network,
            kind,
            status: "submitted",
            keyCount: built.keyCount,
            targetIds: batchTargetIds,
            txHash: sendRes.hash,
            feeStroops: simulatedFeeStroops,
            reason: sendRes.status,
          });
          this.repo.recordSpend({
            network,
            feeStroops: simulatedFeeStroops,
            txHash: sendRes.hash,
          });
          summary.submitted += 1;
        } catch (err) {
          const reason = err instanceof Error ? err.message : "Auto-submit error";
          this.repo.recordAction({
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

  private notifyBlocked(
    network: StellarNetwork,
    kind: ActionKind,
    targetIds: string[],
    reason: string,
  ): void {
    if (!this.options.dispatcher) return;
    this.options.dispatcher.enqueueForAllChannels(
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
