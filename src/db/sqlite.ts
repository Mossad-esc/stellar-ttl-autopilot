import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type {
  AutopilotAction,
  AutopilotRepository,
  CreateActionInput,
  CreatePolicyInput,
  CreateTargetInput,
  ListTargetsFilter,
  Policy,
  SpendRecord,
  TtlSnapshot,
  UpdatePolicyInput,
  WatchTarget,
} from "./types";

interface PolicyRow {
  id: string;
  name: string;
  warn_ledgers: number;
  critical_ledgers: number;
  auto_extend_ledgers: number;
  target_ttl_ledgers: number;
  auto_extend_enabled: number;
  auto_restore_enabled: number;
  max_batch_keys: number;
  cooldown_seconds: number;
  created_at: string;
  updated_at: string;
}

interface TargetRow {
  id: string;
  network: WatchTarget["network"];
  kind: WatchTarget["kind"];
  contract_id: string | null;
  key_xdr: string;
  label: string | null;
  policy_id: string | null;
  source: WatchTarget["source"];
  last_ledger_checked: number | null;
  live_until_ledger: number | null;
  estimated_expires_at: string | null;
  status: WatchTarget["status"];
  created_at: string;
  updated_at: string;
}

interface SnapshotRow {
  id: string;
  target_id: string;
  ledger_sequence: number;
  live_until_ledger: number | null;
  ledgers_remaining: number | null;
  status: TtlSnapshot["status"];
  checked_at: string;
}

interface ActionRow {
  id: string;
  network: AutopilotAction["network"];
  kind: AutopilotAction["kind"];
  status: AutopilotAction["status"];
  key_count: number;
  target_ids_json: string;
  tx_hash: string | null;
  fee_stroops: number | null;
  reason: string | null;
  created_at: string;
}

function mapAction(row: ActionRow): AutopilotAction {
  return {
    id: row.id,
    network: row.network,
    kind: row.kind,
    status: row.status,
    keyCount: row.key_count,
    targetIds: JSON.parse(row.target_ids_json) as string[],
    txHash: row.tx_hash,
    feeStroops: row.fee_stroops,
    reason: row.reason,
    createdAt: row.created_at,
  };
}

function currentUtcDate(): string {
  return new Date().toISOString().slice(0, 10);
}

function mapPolicy(row: PolicyRow): Policy {
  return {
    id: row.id,
    name: row.name,
    warnLedgers: row.warn_ledgers,
    criticalLedgers: row.critical_ledgers,
    autoExtendLedgers: row.auto_extend_ledgers,
    targetTtlLedgers: row.target_ttl_ledgers,
    autoExtendEnabled: row.auto_extend_enabled === 1,
    autoRestoreEnabled: row.auto_restore_enabled === 1,
    maxBatchKeys: row.max_batch_keys,
    cooldownSeconds: row.cooldown_seconds,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapTarget(row: TargetRow): WatchTarget {
  return {
    id: row.id,
    network: row.network,
    kind: row.kind,
    contractId: row.contract_id,
    keyXdr: row.key_xdr,
    label: row.label,
    policyId: row.policy_id,
    source: row.source,
    lastLedgerChecked: row.last_ledger_checked,
    liveUntilLedger: row.live_until_ledger,
    estimatedExpiresAt: row.estimated_expires_at,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapSnapshot(row: SnapshotRow): TtlSnapshot {
  return {
    id: row.id,
    targetId: row.target_id,
    ledgerSequence: row.ledger_sequence,
    liveUntilLedger: row.live_until_ledger,
    ledgersRemaining: row.ledgers_remaining,
    status: row.status,
    checkedAt: row.checked_at,
  };
}

export class SqliteRepository implements AutopilotRepository {
  private readonly db: Database.Database;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("foreign_keys = ON");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS policies (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        warn_ledgers INTEGER NOT NULL,
        critical_ledgers INTEGER NOT NULL,
        auto_extend_ledgers INTEGER NOT NULL,
        target_ttl_ledgers INTEGER NOT NULL,
        auto_extend_enabled INTEGER NOT NULL DEFAULT 0,
        auto_restore_enabled INTEGER NOT NULL DEFAULT 0,
        max_batch_keys INTEGER NOT NULL DEFAULT 25,
        cooldown_seconds INTEGER NOT NULL DEFAULT 3600,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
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
        estimated_expires_at TEXT,
        status TEXT NOT NULL DEFAULT 'unknown',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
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
        checked_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_snapshots_target_checked ON ttl_snapshots(target_id, checked_at DESC);

      CREATE TABLE IF NOT EXISTS actions (
        id TEXT PRIMARY KEY,
        network TEXT NOT NULL,
        kind TEXT NOT NULL,
        status TEXT NOT NULL,
        key_count INTEGER NOT NULL,
        target_ids_json TEXT NOT NULL,
        tx_hash TEXT,
        fee_stroops INTEGER,
        reason TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_actions_created ON actions(created_at DESC);

      CREATE TABLE IF NOT EXISTS spend_ledger (
        id TEXT PRIMARY KEY,
        network TEXT NOT NULL,
        utc_date TEXT NOT NULL,
        fee_stroops INTEGER NOT NULL,
        tx_hash TEXT,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_spend_network_date ON spend_ledger(network, utc_date);
    `);
  }

  createPolicy(input: CreatePolicyInput): Policy {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    this.db
      .prepare(
        `INSERT INTO policies (
          id, name, warn_ledgers, critical_ledgers, auto_extend_ledgers,
          target_ttl_ledgers, auto_extend_enabled, auto_restore_enabled,
          max_batch_keys, cooldown_seconds, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.warnLedgers,
        input.criticalLedgers,
        input.autoExtendLedgers,
        input.targetTtlLedgers,
        input.autoExtendEnabled ? 1 : 0,
        input.autoRestoreEnabled ? 1 : 0,
        input.maxBatchKeys ?? 25,
        input.cooldownSeconds ?? 3600,
        now,
        now,
      );
    const created = this.getPolicy(id);
    if (!created) throw new Error("Failed to read back created policy");
    return created;
  }

  getPolicy(id: string): Policy | null {
    const row = this.db.prepare("SELECT * FROM policies WHERE id = ?").get(id) as
      PolicyRow | undefined;
    return row ? mapPolicy(row) : null;
  }

  listPolicies(): Policy[] {
    const rows = this.db
      .prepare("SELECT * FROM policies ORDER BY created_at DESC")
      .all() as PolicyRow[];
    return rows.map(mapPolicy);
  }

  updatePolicy(id: string, input: UpdatePolicyInput): Policy | null {
    const existing = this.getPolicy(id);
    if (!existing) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE policies SET
          name = ?,
          warn_ledgers = ?,
          critical_ledgers = ?,
          auto_extend_ledgers = ?,
          target_ttl_ledgers = ?,
          auto_extend_enabled = ?,
          auto_restore_enabled = ?,
          max_batch_keys = ?,
          cooldown_seconds = ?,
          updated_at = ?
        WHERE id = ?`,
      )
      .run(
        input.name ?? existing.name,
        input.warnLedgers ?? existing.warnLedgers,
        input.criticalLedgers ?? existing.criticalLedgers,
        input.autoExtendLedgers ?? existing.autoExtendLedgers,
        input.targetTtlLedgers ?? existing.targetTtlLedgers,
        (input.autoExtendEnabled ?? existing.autoExtendEnabled) ? 1 : 0,
        (input.autoRestoreEnabled ?? existing.autoRestoreEnabled) ? 1 : 0,
        input.maxBatchKeys ?? existing.maxBatchKeys,
        input.cooldownSeconds ?? existing.cooldownSeconds,
        now,
        id,
      );
    return this.getPolicy(id);
  }

  deletePolicy(id: string): boolean {
    const res = this.db.prepare("DELETE FROM policies WHERE id = ?").run(id);
    return res.changes > 0;
  }

  createTarget(input: CreateTargetInput): WatchTarget {
    const now = new Date().toISOString();
    const id = crypto.randomUUID();
    this.db
      .prepare(
        `INSERT INTO targets (
          id, network, kind, contract_id, key_xdr, label, policy_id,
          source, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'unknown', ?, ?)`,
      )
      .run(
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
      );
    const created = this.getTarget(id);
    if (!created) throw new Error("Failed to read back created target");
    return created;
  }

  getTarget(id: string): WatchTarget | null {
    const row = this.db.prepare("SELECT * FROM targets WHERE id = ?").get(id) as
      TargetRow | undefined;
    return row ? mapTarget(row) : null;
  }

  listTargets(filter: ListTargetsFilter = {}): WatchTarget[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter.network) {
      clauses.push("network = ?");
      params.push(filter.network);
    }
    if (filter.status) {
      clauses.push("status = ?");
      params.push(filter.status);
    }
    if (filter.policyId) {
      clauses.push("policy_id = ?");
      params.push(filter.policyId);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM targets ${where} ORDER BY created_at DESC`)
      .all(...params) as TargetRow[];
    return rows.map(mapTarget);
  }

  deleteTarget(id: string): boolean {
    const res = this.db.prepare("DELETE FROM targets WHERE id = ?").run(id);
    return res.changes > 0;
  }

  updateTargetTtl(
    id: string,
    update: {
      lastLedgerChecked: number;
      liveUntilLedger: number | null;
      estimatedExpiresAt: string | null;
      status: WatchTarget["status"];
    },
  ): WatchTarget | null {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE targets SET
          last_ledger_checked = ?,
          live_until_ledger = ?,
          estimated_expires_at = ?,
          status = ?,
          updated_at = ?
        WHERE id = ?`,
      )
      .run(
        update.lastLedgerChecked,
        update.liveUntilLedger,
        update.estimatedExpiresAt,
        update.status,
        now,
        id,
      );
    if (res.changes === 0) return null;
    return this.getTarget(id);
  }

  recordSnapshot(input: Omit<TtlSnapshot, "id" | "checkedAt">): TtlSnapshot {
    const id = crypto.randomUUID();
    const checkedAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO ttl_snapshots (
          id, target_id, ledger_sequence, live_until_ledger, ledgers_remaining, status, checked_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.targetId,
        input.ledgerSequence,
        input.liveUntilLedger,
        input.ledgersRemaining,
        input.status,
        checkedAt,
      );
    return { id, checkedAt, ...input };
  }

  listSnapshots(targetId: string, limit = 50): TtlSnapshot[] {
    const rows = this.db
      .prepare("SELECT * FROM ttl_snapshots WHERE target_id = ? ORDER BY checked_at DESC LIMIT ?")
      .all(targetId, limit) as SnapshotRow[];
    return rows.map(mapSnapshot);
  }

  recordAction(input: CreateActionInput): AutopilotAction {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO actions (
          id, network, kind, status, key_count, target_ids_json, tx_hash, fee_stroops, reason, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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

  listActions(limit = 50): AutopilotAction[] {
    const rows = this.db
      .prepare("SELECT * FROM actions ORDER BY created_at DESC LIMIT ?")
      .all(limit) as ActionRow[];
    return rows.map(mapAction);
  }

  recordSpend(input: {
    network: AutopilotAction["network"];
    feeStroops: number;
    txHash?: string | null;
    utcDate?: string;
  }): SpendRecord {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    const utcDate = input.utcDate ?? currentUtcDate();
    this.db
      .prepare(
        `INSERT INTO spend_ledger (id, network, utc_date, fee_stroops, tx_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.network, utcDate, input.feeStroops, input.txHash ?? null, createdAt);
    return {
      id,
      network: input.network,
      utcDate,
      feeStroops: input.feeStroops,
      txHash: input.txHash ?? null,
      createdAt,
    };
  }

  getDailySpendStroops(network: AutopilotAction["network"], utcDate = currentUtcDate()): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(fee_stroops), 0) AS total FROM spend_ledger WHERE network = ? AND utc_date = ?",
      )
      .get(network, utcDate) as { total: number };
    return row.total;
  }

  ping(): boolean {
    const row = this.db.prepare("SELECT 1 AS ok").get() as { ok: number } | undefined;
    return row?.ok === 1;
  }

  close(): void {
    this.db.close();
  }
}
