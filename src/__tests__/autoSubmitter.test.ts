import { Account, Keypair, rpc } from "@stellar/stellar-sdk";
import { SqliteRepository } from "../db/sqlite";
import { AlertDispatcher } from "../notifications/dispatcher";
import { buildContractCodeKeyXdr, buildContractInstanceKeyXdr } from "../rpc/keyResolver";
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
          getTransaction: async () => ({ status: "SUCCESS" }),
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

      // 3. Real submit confirms on-chain and records action + spend_ledger
      const liveSubmitter = new AutoSubmitter(repo, rpcPool, {
        guardrails: {
          autoSignEnabled: true,
          dryRun: false,
          maxFeeStroopsPerTx: 10_000,
          dailyXlmSpendCap: 1,
        },
        signer,
        feeStroops: "500",
        confirmPollIntervalMs: 1,
      });
      const live = await liveSubmitter.processCandidates([target.id], []);
      expect(live.submitted).toBe(1);
      expect(live.confirmed).toBe(1);
      expect(repo.getDailySpendStroops("testnet")).toBe(500);
      expect(repo.listActions(5)[0]?.status).toBe("confirmed");
      expect(repo.listActions(5)[0]?.txHash).toBe("tx-hash-123");
    } finally {
      repo.close();
    }
  });

  it("handles sendTransaction ERROR, getTransaction FAILED, and increments sequence across batches", async () => {
    const repo = new SqliteRepository(":memory:");
    try {
      const policy = repo.createPolicy({
        name: "batch-policy",
        warnLedgers: 1000,
        criticalLedgers: 200,
        autoExtendLedgers: 500,
        targetTtlLedgers: 50000,
        autoExtendEnabled: true,
        maxBatchKeys: 1,
      });
      const t1 = repo.createTarget({
        network: "testnet",
        kind: "contract_instance",
        contractId: CONTRACT_ID,
        keyXdr: buildContractInstanceKeyXdr(CONTRACT_ID),
        policyId: policy.id,
      });
      const t2 = repo.createTarget({
        network: "testnet",
        kind: "contract_code",
        keyXdr: buildContractCodeKeyXdr("33".repeat(32)),
        policyId: policy.id,
      });

      const kp = Keypair.random();
      const signer = new EnvSecretKeySigner(kp.secret());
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

      const seenSequences: string[] = [];
      let getAccountCalls = 0;

      jest.spyOn(rpcPool, "execute").mockImplementation(async (_net, fn) => {
        const fakeServer = {
          getAccount: async (pub: string) => {
            getAccountCalls += 1;
            return new Account(pub, "100");
          },
          simulateTransaction: async () => ({
            id: "sim-1",
            latestLedger: 1000,
            minResourceFee: "0",
            transactionData: "",
            events: [],
          }),
          sendTransaction: async (tx: { sequence: string }) => {
            seenSequences.push(tx.sequence);
            return { hash: `tx-${tx.sequence}`, status: "PENDING" };
          },
          getTransaction: async () => ({ status: "SUCCESS" }),
        };
        return fn(fakeServer as never);
      });

      const submitter = new AutoSubmitter(repo, rpcPool, {
        guardrails: {
          autoSignEnabled: true,
          dryRun: false,
          maxFeeStroopsPerTx: 10_000,
          dailyXlmSpendCap: 10,
        },
        signer,
        feeStroops: "200",
        confirmPollIntervalMs: 1,
      });

      const multi = await submitter.processCandidates([t1.id, t2.id], []);
      expect(multi.batchesProcessed).toBe(2);
      expect(multi.confirmed).toBe(2);
      expect(getAccountCalls).toBe(1);
      expect(seenSequences).toEqual(["101", "102"]);

      // sendTransaction ERROR should not record spend
      jest.spyOn(rpcPool, "execute").mockImplementation(async (_net, fn) => {
        const fakeServer = {
          getAccount: async (pub: string) => new Account(pub, "200"),
          simulateTransaction: async () => ({
            id: "sim-1",
            latestLedger: 1000,
            minResourceFee: "0",
            transactionData: "",
            events: [],
          }),
          sendTransaction: async () => ({ hash: "tx-err", status: "ERROR" }),
        };
        return fn(fakeServer as never);
      });
      const errRes = await submitter.processCandidates([t1.id], []);
      expect(errRes.failed).toBe(1);
      expect(repo.getDailySpendStroops("testnet")).toBe(400);

      // getTransaction FAILED should not record spend
      jest.spyOn(rpcPool, "execute").mockImplementation(async (_net, fn) => {
        const fakeServer = {
          getAccount: async (pub: string) => new Account(pub, "200"),
          simulateTransaction: async () => ({
            id: "sim-1",
            latestLedger: 1000,
            minResourceFee: "0",
            transactionData: "",
            events: [],
          }),
          sendTransaction: async () => ({ hash: "tx-fail", status: "PENDING" }),
          getTransaction: async () => ({ status: "FAILED" }),
        };
        return fn(fakeServer as never);
      });
      const failRes = await submitter.processCandidates([t1.id], []);
      expect(failRes.failed).toBe(1);
      expect(repo.getDailySpendStroops("testnet")).toBe(400);
    } finally {
      repo.close();
    }
  });
});
