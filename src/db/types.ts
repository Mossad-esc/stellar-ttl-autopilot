import type { StellarNetwork } from "../config/networks";
import type { AlertEvent } from "../notifications/types";

export type TargetKind = "contract_instance" | "contract_code" | "ledger_key";
export type TargetSource = "manual" | "auto_resolved" | "tx_import";
export type TtlStatus = "unknown" | "ok" | "warn" | "critical" | "archived";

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
 * Storage abstraction implemented by SQLite (default) and planned PostgreSQL adapter.
 */
export interface AutopilotRepository {
  // Policies
  createPolicy(input: CreatePolicyInput): Policy;
  getPolicy(id: string): Policy | null;
  listPolicies(): Policy[];
  updatePolicy(id: string, input: UpdatePolicyInput): Policy | null;
  deletePolicy(id: string): boolean;

  // Targets
  createTarget(input: CreateTargetInput): WatchTarget;
  getTarget(id: string): WatchTarget | null;
  listTargets(filter?: ListTargetsFilter): WatchTarget[];
  deleteTarget(id: string): boolean;
  updateTargetTtl(
    id: string,
    update: {
      lastLedgerChecked: number;
      liveUntilLedger: number | null;
      estimatedExpiresAt: string | null;
      status: TtlStatus;
    },
  ): WatchTarget | null;

  // Snapshots
  recordSnapshot(input: Omit<TtlSnapshot, "id" | "checkedAt">): TtlSnapshot;
  listSnapshots(targetId: string, limit?: number): TtlSnapshot[];

  // Actions & Spend Ledger
  recordAction(input: CreateActionInput): AutopilotAction;
  listActions(limit?: number): AutopilotAction[];
  recordSpend(input: {
    network: StellarNetwork;
    feeStroops: number;
    txHash?: string | null;
    utcDate?: string;
  }): SpendRecord;
  getDailySpendStroops(network: StellarNetwork, utcDate?: string): number;

  // Notification channels & alert outbox
  createChannel(input: CreateChannelInput): NotificationChannel;
  getChannel(id: string): NotificationChannel | null;
  listChannels(): NotificationChannel[];
  deleteChannel(id: string): boolean;
  enqueueAlert(input: {
    channelId: string;
    dedupKey: string;
    payload: AlertEvent;
    maxRetries: number;
    cooldownSeconds: number;
  }): AlertOutboxEntry | null;
  listDueAlerts(limit?: number): AlertOutboxEntry[];
  markAlertDelivered(id: string): void;
  markAlertFailure(id: string, errorMessage: string, backoffMs: number, deadLetter: boolean): void;
  listDeadLetterAlerts(limit?: number): AlertOutboxEntry[];
  retryDeadLetterAlert(id: string): AlertOutboxEntry | null;

  // Lifecycle
  ping(): boolean;
  close(): void;
}
