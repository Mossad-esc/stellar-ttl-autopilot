import crypto from "node:crypto";
import type { StellarNetwork } from "../config/networks";
import type {
  AutopilotRepository,
  ListTargetsFilter,
  Policy,
  TtlStatus,
  WatchTarget,
} from "../db/types";
import type { AlertDispatcher } from "../notifications/dispatcher";
import { evaluateTtl } from "../policy/evaluator";
import { isRestorableLedgerKey } from "../rpc/keyResolver";
import { readLedgerTtls } from "../rpc/ledgerReader";
import type { RpcPool } from "../rpc/pool";
import { logger } from "../utils/logger";
import type { AutoSubmitter } from "./autoSubmitter";

export interface PollRunSummary {
  checked: number;
  byStatus: Record<TtlStatus, number>;
  autoExtendCandidates: string[];
  autoRestoreCandidates: string[];
  errors: Array<{ network: StellarNetwork; message: string }>;
  ranAt: string;
}

export interface TtlPollerOptions {
  intervalMs: number;
  batchSize?: number;
}

export class TtlPoller {
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private inFlightPromise: Promise<PollRunSummary> | null = null;

  constructor(
    private readonly repo: AutopilotRepository,
    private readonly rpcPool: RpcPool,
    private readonly options: TtlPollerOptions,
    private readonly dispatcher?: AlertDispatcher,
    private readonly autoSubmitter?: AutoSubmitter,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.runOnce().catch((err) => {
        logger.error({ err }, "Scheduled TTL poll run failed");
      });
    }, this.options.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async drain(): Promise<void> {
    this.stop();
    if (this.inFlightPromise) {
      await this.inFlightPromise;
    }
  }

  async runOnce(filter: ListTargetsFilter = {}): Promise<PollRunSummary> {
    if (this.inFlight) {
      logger.warn("Skipping TTL poll run because a previous run is still in progress");
      return {
        checked: 0,
        byStatus: { unknown: 0, ok: 0, warn: 0, critical: 0, archived: 0, expired_temporary: 0 },
        autoExtendCandidates: [],
        autoRestoreCandidates: [],
        errors: [],
        ranAt: new Date().toISOString(),
      };
    }

    this.inFlight = true;
    const runPromise = this.runOnceLocked(filter);
    this.inFlightPromise = runPromise;
    try {
      return await runPromise;
    } finally {
      this.inFlight = false;
      this.inFlightPromise = null;
    }
  }

  private async runOnceLocked(filter: ListTargetsFilter): Promise<PollRunSummary> {
    const emptySummary: PollRunSummary = {
      checked: 0,
      byStatus: { unknown: 0, ok: 0, warn: 0, critical: 0, archived: 0, expired_temporary: 0 },
      autoExtendCandidates: [],
      autoRestoreCandidates: [],
      errors: [],
      ranAt: new Date().toISOString(),
    };

    const lockRes = await this.repo.withAdvisoryLock("ttl_poller", async () => {
      const summary: PollRunSummary = {
        ...emptySummary,
        byStatus: { ...emptySummary.byStatus },
      };
      const targets = await this.repo.listTargets(filter);
      if (targets.length === 0) return summary;

      const policiesById = new Map<string, Policy>();
      for (const policy of await this.repo.listPolicies()) {
        policiesById.set(policy.id, policy);
      }

      const byNetwork = new Map<StellarNetwork, WatchTarget[]>();
      for (const target of targets) {
        const list = byNetwork.get(target.network) ?? [];
        list.push(target);
        byNetwork.set(target.network, list);
      }

      for (const [network, netTargets] of byNetwork) {
        try {
          const { latestLedger, liveUntilByKeyXdr } = await readLedgerTtls(
            this.rpcPool,
            network,
            netTargets.map((t) => t.keyXdr),
            this.options.batchSize,
          );

          for (const target of netTargets) {
            const liveUntilLedger = liveUntilByKeyXdr.get(target.keyXdr) ?? null;
            const policy = target.policyId ? (policiesById.get(target.policyId) ?? null) : null;
            const restorable = isRestorableLedgerKey(target.keyXdr);
            const evaluation = evaluateTtl(
              latestLedger,
              liveUntilLedger,
              policy,
              undefined,
              undefined,
              {
                restorable,
              },
            );

            await this.repo.updateTargetTtl(target.id, {
              lastLedgerChecked: latestLedger,
              liveUntilLedger,
              estimatedExpiresAt: evaluation.estimatedExpiresAt,
              status: evaluation.status,
            });

            await this.repo.recordSnapshot({
              targetId: target.id,
              ledgerSequence: latestLedger,
              liveUntilLedger,
              ledgersRemaining: evaluation.ledgersRemaining,
              status: evaluation.status,
            });

            summary.checked += 1;
            summary.byStatus[evaluation.status] += 1;
            if (evaluation.shouldAutoExtend) {
              summary.autoExtendCandidates.push(target.id);
            }
            if (evaluation.shouldAutoRestore) {
              summary.autoRestoreCandidates.push(target.id);
            }

            if (
              this.dispatcher &&
              (evaluation.status === "warn" ||
                evaluation.status === "critical" ||
                evaluation.status === "archived" ||
                evaluation.status === "expired_temporary")
            ) {
              const severity =
                evaluation.status === "warn" || evaluation.status === "expired_temporary"
                  ? "warn"
                  : "critical";
              const label = target.label ?? target.contractId ?? target.id;
              await this.dispatcher.enqueueForAllChannels(
                {
                  id: crypto.randomUUID(),
                  severity,
                  network: target.network,
                  targetId: target.id,
                  contractId: target.contractId,
                  status: evaluation.status,
                  ledgersRemaining: evaluation.ledgersRemaining,
                  estimatedExpiresAt: evaluation.estimatedExpiresAt,
                  message: `Target "${label}" is ${evaluation.status} (${evaluation.ledgersRemaining ?? 0} ledgers remaining)`,
                  occurredAt: summary.ranAt,
                },
                policy?.cooldownSeconds ?? 3600,
              );
            }
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : "Unknown RPC error";
          summary.errors.push({ network, message });
          logger.error({ err, network }, "Failed to poll TTL entries for network");
        }
      }

      if (
        this.autoSubmitter &&
        (summary.autoExtendCandidates.length > 0 || summary.autoRestoreCandidates.length > 0)
      ) {
        await this.autoSubmitter.processCandidates(
          summary.autoExtendCandidates,
          summary.autoRestoreCandidates,
        );
      }

      return summary;
    });

    if (!lockRes.acquired) {
      logger.debug("Skipping TTL poll run because advisory lock ttl_poller is held");
      return emptySummary;
    }

    return lockRes.result ?? emptySummary;
  }
}
