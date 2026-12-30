import type { StellarNetwork } from "../config/networks";
import type { AlertEvent } from "../notifications/types";

export type MaybePromise<T> = T | Promise<T>;

export type TargetKind = "contract_instance" | "contract_code" | "ledger_key";
export type TargetSource = "manual" | "auto_resolved" | "tx_import";
export type TtlStatus = "unknown" | "ok" | "warn" | "critical" | "archived" | "expired_temporary";

export interface Policy {
  id: string;
  name: string;
  warnLedgers: number;
  criticalLedgers: number;
  autoExtendLedgers: number;
  targetTtlLedgers: number;
  autoExtendEnabled: boolean;
  autoRestoreEnabled: boolean;
  maxBatchKeys: number;
  cooldownSeconds: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreatePolicyInput {
  name: string;
  warnLedgers: number;
  criticalLedgers: number;
  autoExtendLedgers: number;
  targetTtlLedgers: number;
  autoExtendEnabled?: boolean;
  autoRestoreEnabled?: boolean;
  maxBatchKeys?: number;
  cooldownSeconds?: number;
}

export type UpdatePolicyInput = Partial<CreatePolicyInput>;

export interface WatchTarget {
  id: string;
  network: StellarNetwork;
  kind: TargetKind;
  contractId: string | null;
  keyXdr: string;
  label: string | null;
  policyId: string | null;
  source: TargetSource;
  lastLedgerChecked: number | null;
  liveUntilLedger: number | null;
  estimatedExpiresAt: string | null;
  status: TtlStatus;
  createdAt: string;
  updatedAt: string;
}

export interface CreateTargetInput {
  network: StellarNetwork;
  kind: TargetKind;
  contractId?: string | null;
  keyXdr: string;
  label?: string | null;
  policyId?: string | null;
  source?: TargetSource;
}

export interface ListTargetsFilter {
  network?: StellarNetwork;
  status?: TtlStatus;
  policyId?: string;
}

export interface TtlSnapshot {
  id: string;
  targetId: string;
  ledgerSequence: number;
  liveUntilLedger: number | null;
  ledgersRemaining: number | null;
  status: TtlStatus;
  checkedAt: string;
}

export type ActionKind = "extend" | "restore";
export type ActionStatus =
  "unsigned_built" | "dry_run" | "submitted" | "confirmed" | "failed" | "guardrail_blocked";

export interface AutopilotAction {
  id: string;
  network: StellarNetwork;
  kind: ActionKind;
  status: ActionStatus;
  keyCount: number;
  targetIds: string[];
  txHash: string | null;
  feeStroops: number | null;
  reason: string | null;
  createdAt: string;
}

export interface CreateActionInput {
  network: StellarNetwork;
  kind: ActionKind;
  status: ActionStatus;
  keyCount: number;
  targetIds: string[];
  txHash?: string | null;
  feeStroops?: number | null;
  reason?: string | null;
}

export interface SpendRecord {
  id: string;
  network: StellarNetwork;
  utcDate: string;
  feeStroops: number;
  txHash: string | null;
  createdAt: string;
}

export type NotificationChannelType = "webhook" | "slack" | "email" | "pagerduty";
export type AlertOutboxStatus = "pending" | "delivered" | "dead_letter";

export interface NotificationChannel {
  id: string;
  name: string;
  type: NotificationChannelType;
  config: Record<string, unknown>;
  enabled: boolean;
  createdAt: string;
}

export interface CreateChannelInput {
  name: string;
  type: NotificationChannelType;
  config: Record<string, unknown>;
  enabled?: boolean;
}

export interface AlertOutboxEntry {
  id: string;
  channelId: string;
  dedupKey: string;
  payload: AlertEvent;
  status: AlertOutboxStatus;
  attempts: number;
  maxRetries: number;
  lastError: string | null;
  nextRetryAt: string;
  createdAt: string;
  updatedAt: string;
}

/**
 * Storage abstraction implemented by SQLite (default) and PostgreSQL adapter.
 */
export interface AutopilotRepository {
  // Policies
  createPolicy(input: CreatePolicyInput): MaybePromise<Policy>;
  getPolicy(id: string): MaybePromise<Policy | null>;
  listPolicies(): MaybePromise<Policy[]>;
  updatePolicy(id: string, input: UpdatePolicyInput): MaybePromise<Policy | null>;
  deletePolicy(id: string): MaybePromise<boolean>;

  // Targets
  createTarget(input: CreateTargetInput): MaybePromise<WatchTarget>;
  getTarget(id: string): MaybePromise<WatchTarget | null>;
  listTargets(filter?: ListTargetsFilter): MaybePromise<WatchTarget[]>;
  deleteTarget(id: string): MaybePromise<boolean>;
  updateTargetTtl(
    id: string,
    update: {
      lastLedgerChecked: number;
      liveUntilLedger: number | null;
      estimatedExpiresAt: string | null;
      status: TtlStatus;
    },
  ): MaybePromise<WatchTarget | null>;

  // Snapshots
  recordSnapshot(input: Omit<TtlSnapshot, "id" | "checkedAt">): MaybePromise<TtlSnapshot>;
  listSnapshots(targetId: string, limit?: number): MaybePromise<TtlSnapshot[]>;

  // Actions & Spend Ledger
  recordAction(input: CreateActionInput): MaybePromise<AutopilotAction>;
  listActions(limit?: number): MaybePromise<AutopilotAction[]>;
  recordSpend(input: {
    network: StellarNetwork;
    feeStroops: number;
    txHash?: string | null;
    utcDate?: string;
  }): MaybePromise<SpendRecord>;
  getDailySpendStroops(network: StellarNetwork, utcDate?: string): MaybePromise<number>;

  // Notification channels & alert outbox
  createChannel(input: CreateChannelInput): MaybePromise<NotificationChannel>;
  getChannel(id: string): MaybePromise<NotificationChannel | null>;
  listChannels(): MaybePromise<NotificationChannel[]>;
  deleteChannel(id: string): MaybePromise<boolean>;
  enqueueAlert(input: {
    channelId: string;
    dedupKey: string;
    payload: AlertEvent;
    maxRetries: number;
    cooldownSeconds: number;
  }): MaybePromise<AlertOutboxEntry | null>;
  listDueAlerts(limit?: number): MaybePromise<AlertOutboxEntry[]>;
  markAlertDelivered(id: string): MaybePromise<void>;
  markAlertFailure(
    id: string,
    errorMessage: string,
    backoffMs: number,
    deadLetter: boolean,
  ): MaybePromise<void>;
  listDeadLetterAlerts(limit?: number): MaybePromise<AlertOutboxEntry[]>;
  retryDeadLetterAlert(id: string): MaybePromise<AlertOutboxEntry | null>;

  // Coordination & Lifecycle
  withAdvisoryLock<T>(
    lockName: string,
    fn: () => Promise<T>,
  ): Promise<{ acquired: boolean; result?: T }>;
  ping(): MaybePromise<boolean>;
  close(): MaybePromise<void>;
}
