import request from "supertest";
import { createApp } from "../api/app";
import { loadEnv } from "../config/env";
import {
  createPostgresRepository,
  POSTGRES_MIGRATION_SQL,
  PostgresRepository,
  type PgPoolLike,
} from "../db/postgres";
import { RpcPool } from "../rpc/pool";

describe("PostgresRepository", () => {
  it("runs schema migrations and maps parameterized queries", async () => {
    const query = jest.fn(async (text: string) => {
      if (text.includes("SELECT 1 AS ok")) return { rows: [{ ok: 1 }], rowCount: 1 };
      if (text.includes("COALESCE(SUM(fee_stroops)")) {
        return { rows: [{ total: "12500" }], rowCount: 1 };
      }
      if (text.includes("FROM policies WHERE id = $1")) {
        return {
          rows: [
            {
              id: "p-1",
              name: "prod",
              warn_ledgers: 1000,
              critical_ledgers: 200,
              auto_extend_ledgers: 400,
              target_ttl_ledgers: 50000,
              auto_extend_enabled: true,
              auto_restore_enabled: false,
              max_batch_keys: 25,
              cooldown_seconds: 3600,
              created_at: "2026-12-27T00:00:00.000Z",
              updated_at: "2026-12-27T00:00:00.000Z",
            },
          ],
          rowCount: 1,
        };
      }
      return { rows: [], rowCount: 0 };
    });
    const end = jest.fn(async () => undefined);
    const pool: PgPoolLike = { query: query as PgPoolLike["query"], end };
    const repo = new PostgresRepository(pool);

    await repo.migrate();
    expect(query).toHaveBeenCalledWith(POSTGRES_MIGRATION_SQL);

    expect(await repo.ping()).toBe(true);
    expect(await repo.getDailySpendStroops("testnet")).toBe(12500);

    const policy = await repo.getPolicy("p-1");
    expect(policy?.name).toBe("prod");
    expect(policy?.autoExtendEnabled).toBe(true);

    // Works as an AutopilotRepository inside createApp
    const config = loadEnv({ NODE_ENV: "test", DB_DRIVER: "postgres" });
    const rpcPool = new RpcPool({ testnet: [], mainnet: [], futurenet: [] });
    const app = createApp({ config, repo, rpcPool });
    const ready = await request(app).get("/api/v1/health/ready");
    expect(ready.status).toBe(200);
    expect(ready.body.checks.database).toBe("ok");

    // createPostgresRepository runs migration via poolFactory
    const pgRepo = await createPostgresRepository("postgres://localhost/test", async () => pool);
    expect(pgRepo).toBeInstanceOf(PostgresRepository);

    // Advisory lock acquired & released on mock pool
    const lockQuery = jest.fn(async (text: string) => {
      if (text.includes("pg_try_advisory_lock")) return { rows: [{ locked: true }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const lockRelease = jest.fn();
    const lockPool: PgPoolLike = {
      query: lockQuery as PgPoolLike["query"],
      connect: async () => ({ query: lockQuery as PgPoolLike["query"], release: lockRelease }),
      end: async () => undefined,
    };
    const lockRepo = new PostgresRepository(lockPool);
    const lockRes = await lockRepo.withAdvisoryLock("ttl_poller", async () => "ok");
    expect(lockRes).toEqual({ acquired: true, result: "ok" });
    expect(lockRelease).toHaveBeenCalledTimes(1);

    // Contention returns acquired=false without calling fn
    const busyQuery = jest.fn(async () => ({ rows: [{ locked: false }], rowCount: 1 }));
    const busyRepo = new PostgresRepository({
      query: busyQuery as PgPoolLike["query"],
      end: async () => undefined,
    });
    const fn = jest.fn(async () => "never");
    expect(await busyRepo.withAdvisoryLock("ttl_poller", fn)).toEqual({ acquired: false });
    expect(fn).not.toHaveBeenCalled();

    await repo.close();
    expect(end).toHaveBeenCalledTimes(1);
  });
});

const describeIfPg = process.env.TEST_POSTGRES_URL ? describe : describe.skip;

describeIfPg("PostgresRepository live PostgreSQL integration", () => {
  it("runs full CRUD, outbox/DLQ, spend ledger, and advisory locking against Postgres", async () => {
    const repo = await createPostgresRepository(process.env.TEST_POSTGRES_URL!);
    try {
      expect(await repo.ping()).toBe(true);

      const suffix = Date.now().toString();
      const policy = await repo.createPolicy({
        name: `pg-policy-${suffix}`,
        warnLedgers: 1000,
        criticalLedgers: 200,
        autoExtendLedgers: 400,
        targetTtlLedgers: 50000,
        autoExtendEnabled: true,
      });
      const target = await repo.createTarget({
        network: "testnet",
        kind: "contract_code",
        keyXdr: `AAAA-${suffix}`,
        policyId: policy.id,
        label: "pg-test",
      });
      await repo.updateTargetTtl(target.id, {
        lastLedgerChecked: 100,
        liveUntilLedger: 500,
        estimatedExpiresAt: new Date().toISOString(),
        status: "warn",
      });
      await repo.recordSnapshot({
        targetId: target.id,
        ledgerSequence: 100,
        liveUntilLedger: 500,
        ledgersRemaining: 400,
        status: "warn",
      });
      expect(await repo.listSnapshots(target.id, 10)).toHaveLength(1);

      await repo.recordAction({
        network: "testnet",
        kind: "extend",
        status: "confirmed",
        keyCount: 1,
        targetIds: [target.id],
        feeStroops: 321,
      });
      expect((await repo.listActions(10)).length).toBeGreaterThanOrEqual(1);

      await repo.recordSpend({ network: "testnet", feeStroops: 321 });
      expect(await repo.getDailySpendStroops("testnet")).toBeGreaterThanOrEqual(321);

      const ch = await repo.createChannel({
        name: `pg-ch-${suffix}`,
        type: "webhook",
        config: { url: "https://hooks.example/pg" },
      });
      const alert = await repo.enqueueAlert({
        channelId: ch.id,
        dedupKey: `pg-dedup-${suffix}`,
        payload: {
          id: `evt-${suffix}`,
          severity: "warn",
          network: "testnet",
          targetId: target.id,
          contractId: null,
          status: "warn",
          ledgersRemaining: 400,
          estimatedExpiresAt: null,
          message: "pg integration test",
          occurredAt: new Date().toISOString(),
        },
        maxRetries: 1,
        cooldownSeconds: 3600,
      });
      expect(alert).not.toBeNull();
      expect((await repo.listDueAlerts(10)).some((a) => a.id === alert!.id)).toBe(true);
      await repo.markAlertFailure(alert!.id, "boom", 0, true);
      expect((await repo.listDeadLetterAlerts(10)).some((a) => a.id === alert!.id)).toBe(true);
      expect((await repo.retryDeadLetterAlert(alert!.id))?.status).toBe("pending");

      const lockResult = await repo.withAdvisoryLock(`pg-lock-${suffix}`, async () => 42);
      expect(lockResult).toEqual({ acquired: true, result: 42 });

      await repo.deleteChannel(ch.id);
      await repo.deleteTarget(target.id);
      await repo.deletePolicy(policy.id);
    } finally {
      await repo.close();
    }
  });
});
