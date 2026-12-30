import { xdr } from "@stellar/stellar-sdk";
import request from "supertest";
import { createApp } from "../api/app";
import { loadEnv } from "../config/env";
import { SqliteRepository } from "../db/sqlite";
import { AlertDispatcher } from "../notifications/dispatcher";
import { buildContractCodeKeyXdr, buildContractInstanceKeyXdr } from "../rpc/keyResolver";
import { RpcPool } from "../rpc/pool";
import { TtlPoller } from "../worker/poller";

const CONTRACT_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const WASM_HASH_HEX = "11".repeat(32);

describe("TtlPoller & /api/v1/checks/run", () => {
  it("batches ledger reads, evaluates statuses, persists snapshots, and exposes metrics", async () => {
    const repo = new SqliteRepository(":memory:");
    try {
      const policy = repo.createPolicy({
        name: "strict",
        warnLedgers: 1000,
        criticalLedgers: 200,
        autoExtendLedgers: 400,
        targetTtlLedgers: 50000,
        autoExtendEnabled: true,
        autoRestoreEnabled: true,
      });

      const instanceKey = buildContractInstanceKeyXdr(CONTRACT_ID);
      const codeKey = buildContractCodeKeyXdr(WASM_HASH_HEX);

      const tInstance = repo.createTarget({
        network: "testnet",
        kind: "contract_instance",
        contractId: CONTRACT_ID,
        keyXdr: instanceKey,
        policyId: policy.id,
        source: "auto_resolved",
      });
      const tCode = repo.createTarget({
        network: "testnet",
        kind: "contract_code",
        contractId: CONTRACT_ID,
        keyXdr: codeKey,
        policyId: policy.id,
        source: "manual",
      });

      const rpcPool = new RpcPool({
        testnet: ["https://mock-rpc.example"],
        mainnet: [],
        futurenet: [],
      });

      jest.spyOn(rpcPool, "execute").mockImplementation(async () => ({
        latestLedger: 1000,
        entries: [
          {
            key: xdr.LedgerKey.fromXDR(instanceKey, "base64"),
            liveUntilLedgerSeq: 1150, // 150 remaining -> critical + autoExtend
          },
          // codeKey intentionally omitted -> archived + autoRestore
        ],
      }));

      repo.createChannel({
        name: "ops-webhook",
        type: "webhook",
        config: { url: "https://hooks.example/ttl" },
      });
      const dispatcher = new AlertDispatcher(repo);
      const poller = new TtlPoller(repo, rpcPool, { intervalMs: 60_000, batchSize: 1 }, dispatcher);
      const config = loadEnv({ NODE_ENV: "test", SQLITE_PATH: ":memory:" });
      const app = createApp({ config, repo, rpcPool, poller, dispatcher });

      const res = await request(app).post("/api/v1/checks/run").send({ network: "testnet" });
      expect(res.status).toBe(200);
      expect(res.body.data.checked).toBe(2);
      expect(res.body.data.byStatus.critical).toBe(1);
      expect(res.body.data.byStatus.archived).toBe(1);
      expect(res.body.data.autoExtendCandidates).toEqual([tInstance.id]);
      expect(res.body.data.autoRestoreCandidates).toEqual([tCode.id]);

      // Verify snapshot persistence
      const snaps = repo.listSnapshots(tInstance.id);
      expect(snaps).toHaveLength(1);
      expect(snaps[0]?.ledgersRemaining).toBe(150);

      // Verify target update
      expect(repo.getTarget(tInstance.id)?.status).toBe("critical");
      expect(repo.getTarget(tCode.id)?.status).toBe("archived");

      // Verify Prometheus gauge emitted
      const metrics = await request(app).get("/metrics");
      expect(metrics.status).toBe(200);
      expect(metrics.text).toContain("ttl_autopilot_ledgers_remaining");

      // Verify alerts were automatically enqueued for critical + archived targets
      expect(repo.listDueAlerts(10)).toHaveLength(2);

      // Verify advisory lock skips concurrent poller execution and drain() resolves cleanly
      jest.spyOn(repo, "withAdvisoryLock").mockResolvedValueOnce({ acquired: false });
      const skipped = await poller.runOnce({ network: "testnet" });
      expect(skipped.checked).toBe(0);
      await poller.drain();
    } finally {
      repo.close();
    }
  });
});
