import type { StellarNetwork } from "../config/networks";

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

  // Lifecycle
  ping(): boolean;
  close(): void;
}
