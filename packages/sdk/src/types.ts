export type StellarNetwork = "testnet" | "mainnet" | "futurenet";
export type TtlStatus = "unknown" | "ok" | "warn" | "critical" | "archived";

export interface AutopilotClientOptions {
  baseUrl?: string;
  apiKey?: string;
}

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
}

export interface WatchTarget {
  id: string;
  network: StellarNetwork;
  kind: "contract_instance" | "contract_code" | "ledger_key";
  contractId: string | null;
  keyXdr: string;
  label: string | null;
  policyId: string | null;
  status: TtlStatus;
  liveUntilLedger: number | null;
  estimatedExpiresAt: string | null;
}

export interface PollRunSummary {
  checked: number;
  byStatus: Record<TtlStatus, number>;
  autoExtendCandidates: string[];
  autoRestoreCandidates: string[];
  errors: Array<{ network: StellarNetwork; message: string }>;
  ranAt: string;
}

export interface BuiltTxResult {
  txXdr: string;
  networkPassphrase: string;
  keyCount: number;
  estimatedFeeStroops: number;
  actionId: string;
}
