import { Keypair } from "@stellar/stellar-sdk";
import request from "supertest";
import { createApp } from "../api/app";
import { loadEnv } from "../config/env";
import { SqliteRepository } from "../db/sqlite";
import { RpcPool } from "../rpc/pool";

// Valid Stellar contract ID derived deterministically (zeroed 32-byte hash)
const TEST_CONTRACT_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

function buildTestServer(apiKey = "") {
  const config = loadEnv({
    NODE_ENV: "test",
    API_KEY: apiKey,
    SQLITE_PATH: ":memory:",
  });
  const repo = new SqliteRepository(":memory:");
  const rpcPool = new RpcPool({
    testnet: ["https://soroban-testnet.stellar.org"],
    mainnet: ["https://soroban.stellar.org"],
    futurenet: ["https://rpc-futurenet.stellar.org"],
  });
  const app = createApp({ config, repo, rpcPool });
  return { app, repo };
}

describe("stellar-ttl-autopilot API", () => {
  it("serves health, readiness, rpc status, and prometheus metrics", async () => {
    const { app, repo } = buildTestServer();
    try {
      const live = await request(app).get("/api/v1/health/live");
      expect(live.status).toBe(200);
      expect(live.body.status).toBe("ok");

      const ready = await request(app).get("/api/v1/health/ready");
      expect(ready.status).toBe(200);
      expect(ready.body.checks.database).toBe("ok");

      const rpcStatus = await request(app).get("/api/v1/rpc/status");
      expect(rpcStatus.status).toBe(200);
      expect(rpcStatus.body.data.testnet).toHaveLength(1);

      const metrics = await request(app).get("/metrics");
      expect(metrics.status).toBe(200);
      expect(metrics.text).toContain("ttl_autopilot_targets_total");
      expect(metrics.text).toContain("ttl_autopilot_alerts_dlq_total");
      expect(metrics.text).toContain("ttl_autopilot_daily_spend_stroops");
    } finally {
      repo.close();
    }
  });

  it("rate-limits mutating API requests when RATE_LIMIT_MAX_REQUESTS is exceeded", async () => {
    const config = loadEnv({
      NODE_ENV: "test",
      SQLITE_PATH: ":memory:",
      RATE_LIMIT_WINDOW_MS: "60000",
      RATE_LIMIT_MAX_REQUESTS: "2",
    });
    const repo = new SqliteRepository(":memory:");
    const rpcPool = new RpcPool({ testnet: [], mainnet: [], futurenet: [] });
    const app = createApp({ config, repo, rpcPool });
    try {
      const p1 = await request(app).post("/api/v1/policies").send({
        name: "rl-1",
        warnLedgers: 1000,
        criticalLedgers: 200,
        autoExtendLedgers: 400,
        targetTtlLedgers: 50000,
      });
      expect(p1.status).toBe(201);

      const p2 = await request(app).post("/api/v1/policies").send({
        name: "rl-2",
        warnLedgers: 1000,
        criticalLedgers: 200,
        autoExtendLedgers: 400,
        targetTtlLedgers: 50000,
      });
      expect(p2.status).toBe(201);

      const p3 = await request(app).post("/api/v1/policies").send({
        name: "rl-3",
        warnLedgers: 1000,
        criticalLedgers: 200,
        autoExtendLedgers: 400,
        targetTtlLedgers: 50000,
      });
      expect(p3.status).toBe(429);
      expect(p3.headers["retry-after"]).toBeTruthy();

      // GET endpoints remain unrestricted
      const list = await request(app).get("/api/v1/policies");
      expect(list.status).toBe(200);
    } finally {
      repo.close();
    }
  });

  it("enforces API key auth on mutating endpoints when configured", async () => {
    const { app, repo } = buildTestServer("super-secret");
    try {
      const payload = {
        name: "default",
        warnLedgers: 1000,
        criticalLedgers: 200,
        autoExtendLedgers: 500,
        targetTtlLedgers: 50000,
      };
      const unauth = await request(app).post("/api/v1/policies").send(payload);
      expect(unauth.status).toBe(401);

      const auth = await request(app)
        .post("/api/v1/policies")
        .set("x-api-key", "super-secret")
        .send(payload);
      expect(auth.status).toBe(201);
      expect(auth.body.data.name).toBe("default");
    } finally {
      repo.close();
    }
  });

  it("supports full policy and contract_instance target lifecycle", async () => {
    const { app, repo } = buildTestServer();
    try {
      // Create policy
      const policyRes = await request(app).post("/api/v1/policies").send({
        name: "prod-critical",
        warnLedgers: 17280,
        criticalLedgers: 3456,
        autoExtendLedgers: 8640,
        targetTtlLedgers: 518400,
        autoExtendEnabled: true,
      });
      expect(policyRes.status).toBe(201);
      const policyId = policyRes.body.data.id as string;

      // Reject invalid contract ID (account G... key)
      const invalid = await request(app).post("/api/v1/targets").send({
        network: "testnet",
        kind: "contract_instance",
        contractId: Keypair.random().publicKey(),
      });
      expect(invalid.status).toBe(400);

      // Register valid contract instance (auto-derives LedgerKey XDR)
      const targetRes = await request(app).post("/api/v1/targets").send({
        network: "testnet",
        kind: "contract_instance",
        contractId: TEST_CONTRACT_ID,
        label: "treasury-contract",
        policyId,
      });
      expect(targetRes.status).toBe(201);
      expect(targetRes.body.data.source).toBe("auto_resolved");
      expect(typeof targetRes.body.data.keyXdr).toBe("string");
      const targetId = targetRes.body.data.id as string;

      // Duplicate returns 409
      const dup = await request(app).post("/api/v1/targets").send({
        network: "testnet",
        kind: "contract_instance",
        contractId: TEST_CONTRACT_ID,
      });
      expect(dup.status).toBe(409);

      // Filter by network
      const list = await request(app).get("/api/v1/targets?network=testnet");
      expect(list.status).toBe(200);
      expect(list.body.data).toHaveLength(1);

      // Fetch detail + snapshots
      const detail = await request(app).get(`/api/v1/targets/${targetId}`);
      expect(detail.status).toBe(200);
      expect(detail.body.data.snapshots).toEqual([]);

      // Update policy
      const patch = await request(app)
        .patch(`/api/v1/policies/${policyId}`)
        .send({ warnLedgers: 20000 });
      expect(patch.status).toBe(200);
      expect(patch.body.data.warnLedgers).toBe(20000);

      // Delete target & policy
      expect((await request(app).delete(`/api/v1/targets/${targetId}`)).status).toBe(204);
      expect((await request(app).delete(`/api/v1/policies/${policyId}`)).status).toBe(204);
    } finally {
      repo.close();
    }
  });
});
