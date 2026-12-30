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

    await repo.close();
    expect(end).toHaveBeenCalledTimes(1);
  });
});
