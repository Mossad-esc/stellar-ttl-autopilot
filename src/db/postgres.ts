import crypto from "node:crypto";
import type { StellarNetwork } from "../config/networks";
import type { AlertEvent } from "../notifications/types";
import type {
  AlertOutboxEntry,
  AutopilotAction,
  CreateActionInput,
  CreateChannelInput,
  CreatePolicyInput,
  CreateTargetInput,
  ListTargetsFilter,
  NotificationChannel,
  Policy,
  SpendRecord,
  TtlSnapshot,
  UpdatePolicyInput,
  WatchTarget,
} from "./types";

export interface PgQueryResult<R = Record<string, unknown>> {
  rows: R[];
  rowCount: number | null;
}

export interface PgPoolLike {
  query<R = Record<string, unknown>>(text: string, values?: unknown[]): Promise<PgQueryResult<R>>;
  end(): Promise<void>;
}

/**
 * Full async schema DDL for PostgreSQL multi-replica deployments.
 */
export const POSTGRES_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS policies (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  warn_ledgers INTEGER NOT NULL,
  critical_ledgers INTEGER NOT NULL,
  auto_extend_ledgers INTEGER NOT NULL,
  target_ttl_ledgers INTEGER NOT NULL,
  auto_extend_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  auto_restore_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  max_batch_keys INTEGER NOT NULL DEFAULT 25,
  cooldown_seconds INTEGER NOT NULL DEFAULT 3600,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS targets (
  id TEXT PRIMARY KEY,
  network TEXT NOT NULL,
  kind TEXT NOT NULL,
  contract_id TEXT,
  key_xdr TEXT NOT NULL,
  label TEXT,
  policy_id TEXT REFERENCES policies(id) ON DELETE SET NULL,
  source TEXT NOT NULL DEFAULT 'manual',
  last_ledger_checked INTEGER,
  live_until_ledger INTEGER,
  estimated_expires_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'unknown',
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL,
  UNIQUE(network, key_xdr)
);

CREATE INDEX IF NOT EXISTS idx_targets_network_status ON targets(network, status);

CREATE TABLE IF NOT EXISTS ttl_snapshots (
  id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL REFERENCES targets(id) ON DELETE CASCADE,
  ledger_sequence INTEGER NOT NULL,
  live_until_ledger INTEGER,
  ledgers_remaining INTEGER,
  status TEXT NOT NULL,
  checked_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_snapshots_target_checked ON ttl_snapshots(target_id, checked_at DESC);

CREATE TABLE IF NOT EXISTS actions (
  id TEXT PRIMARY KEY,
  network TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  key_count INTEGER NOT NULL,
  target_ids_json JSONB NOT NULL,
  tx_hash TEXT,
  fee_stroops BIGINT,
  reason TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_actions_created ON actions(created_at DESC);

CREATE TABLE IF NOT EXISTS spend_ledger (
  id TEXT PRIMARY KEY,
  network TEXT NOT NULL,
  utc_date TEXT NOT NULL,
  fee_stroops BIGINT NOT NULL,
  tx_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_spend_network_date ON spend_ledger(network, utc_date);

CREATE TABLE IF NOT EXISTS notification_channels (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  config_json JSONB NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_outbox (
  id TEXT PRIMARY KEY,
  channel_id TEXT NOT NULL REFERENCES notification_channels(id) ON DELETE CASCADE,
  dedup_key TEXT NOT NULL,
  payload_json JSONB NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 3,
  last_error TEXT,
  next_retry_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_outbox_status_retry ON alert_outbox(status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_outbox_dedup_created ON alert_outbox(dedup_key, created_at DESC);
`;

function currentUtcDate(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Async PostgreSQL repository adapter for multi-replica production deployments.
 * Accepts any `pg.Pool`-compatible client (no hard dependency when running SQLite).
 */
export class PostgresRepository {
  constructor(private readonly pool: PgPoolLike) {}

  async migrate(): Promise<void> {
    await this.pool.query(POSTGRES_MIGRATION_SQL);
  }

  async createPolicy(input: CreatePolicyInput): Promise<Policy> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await this.pool.query(
      `INSERT INTO policies (
        id, name, warn_ledgers, critical_ledgers, auto_extend_ledgers,
        target_ttl_ledgers, auto_extend_enabled, auto_restore_enabled,
        max_batch_keys, cooldown_seconds, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [
        id,
        input.name,
        input.warnLedgers,
        input.criticalLedgers,
        input.autoExtendLedgers,
        input.targetTtlLedgers,
        Boolean(input.autoExtendEnabled),
        Boolean(input.autoRestoreEnabled),
        input.maxBatchKeys ?? 25,
        input.cooldownSeconds ?? 3600,
        now,
        now,
      ],
    );
    const created = await this.getPolicy(id);
    if (!created) throw new Error("Failed to read back created policy");
    return created;
  }

  async getPolicy(id: string): Promise<Policy | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      "SELECT * FROM policies WHERE id = $1",
      [id],
    );
    const row = res.rows[0];
    return row ? mapPolicy(row) : null;
  }

  async listPolicies(): Promise<Policy[]> {
    const res = await this.pool.query<Record<string, unknown>>(
      "SELECT * FROM policies ORDER BY created_at DESC",
    );
    return res.rows.map(mapPolicy);
  }

  async updatePolicy(id: string, input: UpdatePolicyInput): Promise<Policy | null> {
    const existing = await this.getPolicy(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    await this.pool.query(
      `UPDATE policies SET
        name = $1, warn_ledgers = $2, critical_ledgers = $3,
        auto_extend_ledgers = $4, target_ttl_ledgers = $5,
        auto_extend_enabled = $6, auto_restore_enabled = $7,
        max_batch_keys = $8, cooldown_seconds = $9, updated_at = $10
      WHERE id = $11`,
      [
        input.name ?? existing.name,
        input.warnLedgers ?? existing.warnLedgers,
        input.criticalLedgers ?? existing.criticalLedgers,
        input.autoExtendLedgers ?? existing.autoExtendLedgers,
        input.targetTtlLedgers ?? existing.targetTtlLedgers,
        input.autoExtendEnabled ?? existing.autoExtendEnabled,
        input.autoRestoreEnabled ?? existing.autoRestoreEnabled,
        input.maxBatchKeys ?? existing.maxBatchKeys,
        input.cooldownSeconds ?? existing.cooldownSeconds,
        now,
        id,
      ],
    );
    return this.getPolicy(id);
  }

  async deletePolicy(id: string): Promise<boolean> {
    const res = await this.pool.query("DELETE FROM policies WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  }

  async createTarget(input: CreateTargetInput): Promise<WatchTarget> {
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await this.pool.query(
      `INSERT INTO targets (
        id, network, kind, contract_id, key_xdr, label, policy_id, source, status, created_at, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'unknown',$9,$10)`,
      [
        id,
        input.network,
        input.kind,
        input.contractId ?? null,
        input.keyXdr,
        input.label ?? null,
        input.policyId ?? null,
        input.source ?? "manual",
        now,
        now,
      ],
    );
    const created = await this.getTarget(id);
    if (!created) throw new Error("Failed to read back created target");
    return created;
  }

  async getTarget(id: string): Promise<WatchTarget | null> {
    const res = await this.pool.query<Record<string, unknown>>(
      "SELECT * FROM targets WHERE id = $1",
      [id],
    );
    const row = res.rows[0];
    return row ? mapTarget(row) : null;
  }

  async listTargets(filter: ListTargetsFilter = {}): Promise<WatchTarget[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.network) {
      params.push(filter.network);
      clauses.push(`network = $${params.length}`);
    }
    if (filter.status) {
      params.push(filter.status);
      clauses.push(`status = $${params.length}`);
    }
    if (filter.policyId) {
      params.push(filter.policyId);
      clauses.push(`policy_id = $${params.length}`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const res = await this.pool.query<Record<string, unknown>>(
      `SELECT * FROM targets ${where} ORDER BY created_at DESC`,
      params,
    );
    return res.rows.map(mapTarget);
  }

  async deleteTarget(id: string): Promise<boolean> {
    const res = await this.pool.query("DELETE FROM targets WHERE id = $1", [id]);
    return (res.rowCount ?? 0) > 0;
  }

  async recordSnapshot(input: Omit<TtlSnapshot, "id" | "checkedAt">): Promise<TtlSnapshot> {
    const id = crypto.randomUUID();
    const checkedAt = new Date().toISOString();
    await this.pool.query(
      `INSERT INTO ttl_snapshots (
        id, target_id, ledger_sequence, live_until_ledger, ledgers_remaining, status, checked_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [
        id,
        input.targetId,
        input.ledgerSequence,
        input.liveUntilLedger,
        input.ledgersRemaining,
        input.status,
        checkedAt,
      ],
    );
    return { id, checkedAt, ...input };
  }

  async recordAction(input: CreateActionInput): Promise<AutopilotAction> {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    await this.pool.query(
      `INSERT INTO actions (
        id, network, kind, status, key_count, target_ids_json, tx_hash, fee_stroops, reason, created_at
      ) VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10)`,
      [
        id,
        input.network,
        input.kind,
        input.status,
        input.keyCount,
        JSON.stringify(input.targetIds),
        input.txHash ?? null,
        input.feeStroops ?? null,
        input.reason ?? null,
        createdAt,
      ],
    );
    return {
      id,
      network: input.network,
      kind: input.kind,
      status: input.status,
      keyCount: input.keyCount,
      targetIds: input.targetIds,
      txHash: input.txHash ?? null,
      feeStroops: input.feeStroops ?? null,
      reason: input.reason ?? null,
      createdAt,
    };
  }

  async recordSpend(input: {
    network: StellarNetwork;
    feeStroops: number;
    txHash?: string | null;
    utcDate?: string;
  }): Promise<SpendRecord> {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const utcDate = input.utcDate ?? currentUtcDate();
    await this.pool.query(
      `INSERT INTO spend_ledger (id, network, utc_date, fee_stroops, tx_hash, created_at)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [id, input.network, utcDate, input.feeStroops, input.txHash ?? null, createdAt],
    );
    return {
      id,
      network: input.network,
      utcDate,
      feeStroops: input.feeStroops,
      txHash: input.txHash ?? null,
      createdAt,
    };
  }

  async getDailySpendStroops(network: StellarNetwork, utcDate = currentUtcDate()): Promise<number> {
    const res = await this.pool.query<{ total: string | number }>(
      "SELECT COALESCE(SUM(fee_stroops), 0) AS total FROM spend_ledger WHERE network = $1 AND utc_date = $2",
      [network, utcDate],
    );
    return Number(res.rows[0]?.total ?? 0);
  }

  async createChannel(input: CreateChannelInput): Promise<NotificationChannel> {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    await this.pool.query(
      `INSERT INTO notification_channels (id, name, type, config_json, enabled, created_at)
       VALUES ($1,$2,$3,$4::jsonb,$5,$6)`,
      [
        id,
        input.name,
        input.type,
        JSON.stringify(input.config),
        input.enabled !== false,
        createdAt,
      ],
    );
    return {
      id,
      name: input.name,
      type: input.type,
      config: input.config,
      enabled: input.enabled !== false,
      createdAt,
    };
  }

  async enqueueAlert(input: {
    channelId: string;
    dedupKey: string;
    payload: AlertEvent;
    maxRetries: number;
    cooldownSeconds: number;
  }): Promise<AlertOutboxEntry | null> {
    if (input.cooldownSeconds > 0) {
      const cutoff = new Date(Date.now() - input.cooldownSeconds * 1000).toISOString();
      const recent = await this.pool.query<{ id: string }>(
        "SELECT id FROM alert_outbox WHERE dedup_key = $1 AND created_at >= $2 LIMIT 1",
        [input.dedupKey, cutoff],
      );
      if (recent.rows.length > 0) return null;
    }
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    await this.pool.query(
      `INSERT INTO alert_outbox (
        id, channel_id, dedup_key, payload_json, status, attempts, max_retries, next_retry_at, created_at, updated_at
      ) VALUES ($1,$2,$3,$4::jsonb,'pending',0,$5,$6,$7,$8)`,
      [
        id,
        input.channelId,
        input.dedupKey,
        JSON.stringify(input.payload),
        input.maxRetries,
        now,
        now,
        now,
      ],
    );
    return {
      id,
      channelId: input.channelId,
      dedupKey: input.dedupKey,
      payload: input.payload,
      status: "pending",
      attempts: 0,
      maxRetries: input.maxRetries,
      lastError: null,
      nextRetryAt: now,
      createdAt: now,
      updatedAt: now,
    };
  }

  async ping(): Promise<boolean> {
    const res = await this.pool.query<{ ok: number }>("SELECT 1 AS ok");
    return Number(res.rows[0]?.ok) === 1;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}

function mapPolicy(row: Record<string, unknown>): Policy {
  return {
    id: String(row.id),
    name: String(row.name),
    warnLedgers: Number(row.warn_ledgers),
    criticalLedgers: Number(row.critical_ledgers),
    autoExtendLedgers: Number(row.auto_extend_ledgers),
    targetTtlLedgers: Number(row.target_ttl_ledgers),
    autoExtendEnabled: Boolean(row.auto_extend_enabled),
    autoRestoreEnabled: Boolean(row.auto_restore_enabled),
    maxBatchKeys: Number(row.max_batch_keys),
    cooldownSeconds: Number(row.cooldown_seconds),
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
  };
}

function mapTarget(row: Record<string, unknown>): WatchTarget {
  return {
    id: String(row.id),
    network: row.network as StellarNetwork,
    kind: row.kind as WatchTarget["kind"],
    contractId: row.contract_id ? String(row.contract_id) : null,
    keyXdr: String(row.key_xdr),
    label: row.label ? String(row.label) : null,
    policyId: row.policy_id ? String(row.policy_id) : null,
    source: row.source as WatchTarget["source"],
    lastLedgerChecked: row.last_ledger_checked === null ? null : Number(row.last_ledger_checked),
    liveUntilLedger: row.live_until_ledger === null ? null : Number(row.live_until_ledger),
    estimatedExpiresAt: row.estimated_expires_at
      ? new Date(String(row.estimated_expires_at)).toISOString()
      : null,
    status: row.status as WatchTarget["status"],
    createdAt: new Date(String(row.created_at)).toISOString(),
    updatedAt: new Date(String(row.updated_at)).toISOString(),
  };
}
