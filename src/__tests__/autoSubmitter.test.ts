import { Account, Keypair, rpc } from "@stellar/stellar-sdk";
import { SqliteRepository } from "../db/sqlite";
import { AlertDispatcher } from "../notifications/dispatcher";
import { buildContractInstanceKeyXdr } from "../rpc/keyResolver";
import { RpcPool } from "../rpc/pool";
import { EnvSecretKeySigner } from "../tx/signer";
import { AutoSubmitter } from "../worker/autoSubmitter";

const CONTRACT_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

describe("AutoSubmitter", () => {
  it("handles blocked, dry_run, and full sign+submit+spend_ledger flow", async () => {
    const repo = new SqliteRepository(":memory:");
    try {
      const policy = repo.createPolicy({
        name: "auto",
        warnLedgers: 1000,
        criticalLedgers: 200,
        autoExtendLedgers: 500,
        targetTtlLedgers: 50000,
        autoExtendEnabled: true,
        autoRestoreEnabled: true,
      });
      const target = repo.createTarget({
        network: "testnet",
        kind: "contract_instance",
        contractId: CONTRACT_ID,
        keyXdr: buildContractInstanceKeyXdr(CONTRACT_ID),
        policyId: policy.id,
        source: "auto_resolved",
      });
      repo.createChannel({
        name: "ops",
        type: "webhook",
        config: { url: "https://hooks.example/ttl" },
      });

      const kp = Keypair.random();
      const signer = new EnvSecretKeySigner(kp.secret());
      const dispatcher = new AlertDispatcher(repo);
      const rpcPool = new RpcPool({
        testnet: ["https://mock.example"],
        mainnet: [],
        futurenet: [],
      });

      jest.spyOn(rpc, "assembleTransaction").mockImplementation(
        (tx) =>
          ({
            build: () => tx,
          }) as never,
      );

      jest.spyOn(rpcPool, "execute").mockImplementation(async (_net, fn) => {
        const fakeServer = {
          getAccount: async (pub: string) => new Account(pub, "42"),
          simulateTransaction: async () => ({
            id: "sim-1",
            latestLedger: 1000,
            minResourceFee: "0",
            transactionData: "",
            events: [],
          }),
          sendTransaction: async () => ({ hash: "tx-hash-123", status: "PENDING" }),
        };
        return fn(fakeServer as never);
      });

      // 1. Blocked when autoSignEnabled=false
      const blockedSubmitter = new AutoSubmitter(repo, rpcPool, {
        guardrails: {
          autoSignEnabled: false,
          dryRun: false,
          maxFeeStroopsPerTx: 10_000,
          dailyXlmSpendCap: 1,
        },
        signer,
        dispatcher,
      });
      const blocked = await blockedSubmitter.processCandidates([target.id], []);
      expect(blocked.blocked).toBe(1);
      expect(repo.listDueAlerts(10)).toHaveLength(1);

      // 2. Dry-run when DRY_RUN=true
      const drySubmitter = new AutoSubmitter(repo, rpcPool, {
        guardrails: {
          autoSignEnabled: true,
          dryRun: true,
          maxFeeStroopsPerTx: 10_000,
          dailyXlmSpendCap: 1,
        },
        signer,
        feeStroops: "250",
      });
      const dry = await drySubmitter.processCandidates([target.id], []);
      expect(dry.dryRun).toBe(1);
      expect(repo.getDailySpendStroops("testnet")).toBe(0);

      // 3. Real submit records action + spend_ledger
      const liveSubmitter = new AutoSubmitter(repo, rpcPool, {
        guardrails: {
          autoSignEnabled: true,
          dryRun: false,
          maxFeeStroopsPerTx: 10_000,
          dailyXlmSpendCap: 1,
        },
        signer,
        feeStroops: "500",
      });
      const live = await liveSubmitter.processCandidates([target.id], []);
      expect(live.submitted).toBe(1);
      expect(repo.getDailySpendStroops("testnet")).toBe(500);
      expect(repo.listActions(5)[0]?.txHash).toBe("tx-hash-123");
    } finally {
      repo.close();
    }
  });
});
