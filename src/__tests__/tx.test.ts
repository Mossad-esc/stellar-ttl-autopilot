import { Keypair, rpc, TransactionBuilder } from "@stellar/stellar-sdk";
import request from "supertest";
import { createApp } from "../api/app";
import { loadEnv } from "../config/env";
import { NETWORK_PASSPHRASES } from "../config/networks";
import { SqliteRepository } from "../db/sqlite";
import { FootprintEngineAdapter } from "../integrations/footprintEngine";
import { batchLedgerKeys } from "../policy/batcher";
import { buildContractInstanceKeyXdr } from "../rpc/keyResolver";
import { RpcPool } from "../rpc/pool";
import { buildExtendFootprintTx, buildRestoreFootprintTx } from "../tx/builder";
import { evaluateGuardrails } from "../tx/guardrails";
import { EnvSecretKeySigner, WebhookSigner } from "../tx/signer";

const CONTRACT_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

describe("batchLedgerKeys", () => {
  it("deduplicates and splits keys into bounded batches", () => {
    const batches = batchLedgerKeys(["a", "b", "a", "c", "d", "e"], 2);
    expect(batches).toHaveLength(3);
    expect(batches[0]).toEqual({ keys: ["a", "b"], batchIndex: 0, totalBatches: 3 });
    expect(batches[2]).toEqual({ keys: ["e"], batchIndex: 2, totalBatches: 3 });
  });
});

describe("evaluateGuardrails", () => {
  const baseConfig = {
    autoSignEnabled: true,
    dryRun: false,
    maxFeeStroopsPerTx: 100_000,
    dailyXlmSpendCap: 1, // 10,000,000 stroops
  };

  it("blocks when auto-sign disabled, non-allowlisted, over max fee, or over daily cap", () => {
    expect(
      evaluateGuardrails(
        { ...baseConfig, autoSignEnabled: false },
        { estimatedFeeStroops: 100, spentTodayStroops: 0, allTargetsAllowlisted: true },
      ).mode,
    ).toBe("blocked");

    expect(
      evaluateGuardrails(baseConfig, {
        estimatedFeeStroops: 100,
        spentTodayStroops: 0,
        allTargetsAllowlisted: false,
      }).mode,
    ).toBe("blocked");

    expect(
      evaluateGuardrails(baseConfig, {
        estimatedFeeStroops: 200_000,
        spentTodayStroops: 0,
        allTargetsAllowlisted: true,
      }).mode,
    ).toBe("blocked");

    expect(
      evaluateGuardrails(baseConfig, {
        estimatedFeeStroops: 50_000,
        spentTodayStroops: 9_980_000,
        allTargetsAllowlisted: true,
      }).mode,
    ).toBe("blocked");
  });

  it("returns dry_run when DRY_RUN=true and submit otherwise", () => {
    expect(
      evaluateGuardrails(
        { ...baseConfig, dryRun: true },
        { estimatedFeeStroops: 1000, spentTodayStroops: 0, allTargetsAllowlisted: true },
      ).mode,
    ).toBe("dry_run");

    expect(
      evaluateGuardrails(baseConfig, {
        estimatedFeeStroops: 1000,
        spentTodayStroops: 0,
        allTargetsAllowlisted: true,
      }).mode,
    ).toBe("submit");
  });
});

describe("tx builder, signer, API endpoints, and footprint adapter", () => {
  it("builds valid unsigned extend/restore XDR and signs with EnvSecretKeySigner", async () => {
    const kp = Keypair.random();
    const keyXdr = buildContractInstanceKeyXdr(CONTRACT_ID);

    const extend = buildExtendFootprintTx({
      network: "testnet",
      sourcePublicKey: kp.publicKey(),
      sequence: "100",
      keyXdrs: [keyXdr],
      extendToLedgers: 5000,
    });
    expect(extend.keyCount).toBe(1);

    const restore = buildRestoreFootprintTx({
      network: "testnet",
      sourcePublicKey: kp.publicKey(),
      sequence: "101",
      keyXdrs: [keyXdr],
    });
    expect(restore.keyCount).toBe(1);

    const signer = new EnvSecretKeySigner(kp.secret());
    expect(signer.getPublicKey()).toBe(kp.publicKey());
    const signed = await signer.sign({
      network: "testnet",
      txXdr: extend.txXdr,
      estimatedFeeStroops: extend.estimatedFeeStroops,
      targetIds: [],
    });
    const parsed = TransactionBuilder.fromXDR(signed.signedTxXdr, NETWORK_PASSPHRASES.testnet);
    expect(parsed.signatures).toHaveLength(1);
  });

  it("serves /api/v1/tx/build-extend, build-restore, actions, and spend", async () => {
    const repo = new SqliteRepository(":memory:");
    try {
      const config = loadEnv({
        NODE_ENV: "test",
        SQLITE_PATH: ":memory:",
        DAILY_XLM_SPEND_CAP: "5",
      });
      const rpcPool = new RpcPool({
        testnet: ["https://soroban-testnet.stellar.org"],
        mainnet: ["https://soroban.stellar.org"],
        futurenet: ["https://rpc-futurenet.stellar.org"],
      });
      const app = createApp({ config, repo, rpcPool });
      const kp = Keypair.random();
      const keyXdr = buildContractInstanceKeyXdr(CONTRACT_ID);

      const extendRes = await request(app)
        .post("/api/v1/tx/build-extend")
        .send({
          network: "testnet",
          sourcePublicKey: kp.publicKey(),
          sequence: "1",
          keyXdrs: [keyXdr],
          extendToLedgers: 10000,
        });
      expect(extendRes.status).toBe(200);
      expect(extendRes.body.data.actionId).toBeTruthy();

      const restoreRes = await request(app)
        .post("/api/v1/tx/build-restore")
        .send({
          network: "testnet",
          sourcePublicKey: kp.publicKey(),
          sequence: "2",
          keyXdrs: [keyXdr],
        });
      expect(restoreRes.status).toBe(200);

      const actionsRes = await request(app).get("/api/v1/actions");
      expect(actionsRes.status).toBe(200);
      expect(actionsRes.body.data).toHaveLength(2);

      repo.recordSpend({ network: "testnet", feeStroops: 2500 });
      const spendRes = await request(app).get("/api/v1/spend");
      expect(spendRes.status).toBe(200);
      expect(spendRes.body.data.networks.testnet.spentStroops).toBe(2500);
      expect(spendRes.body.data.networks.testnet.dailyCapStroops).toBe(50_000_000);
    } finally {
      repo.close();
    }
  });

  it("extracts footprint from stellar-footprint-engine response", async () => {
    const adapter = new FootprintEngineAdapter({
      baseUrl: "http://localhost:3000/",
      apiKey: "sfe-key",
    });
    const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: { rawFootprint: { readOnly: ["RO1"], readWrite: ["RW1"] } },
      }),
    } as Response);

    try {
      const fp = await adapter.extractFootprintFromTx("AAAA", "testnet");
      expect(fp).toEqual({ readOnly: ["RO1"], readWrite: ["RW1"] });
      expect(fetchSpy).toHaveBeenCalledWith(
        "http://localhost:3000/api/v1/simulate",
        expect.objectContaining({ method: "POST" }),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("supports simulate=true on /api/v1/tx/build-extend and WebhookSigner", async () => {
    const repo = new SqliteRepository(":memory:");
    try {
      const config = loadEnv({ NODE_ENV: "test", SQLITE_PATH: ":memory:" });
      const rpcPool = new RpcPool({
        testnet: ["https://mock-rpc.example"],
        mainnet: [],
        futurenet: [],
      });
      const kp = Keypair.random();
      const keyXdr = buildContractInstanceKeyXdr(CONTRACT_ID);

      jest.spyOn(rpc, "assembleTransaction").mockImplementation(
        (tx) =>
          ({
            build: () => tx,
          }) as never,
      );
      jest.spyOn(rpcPool, "execute").mockImplementation(async (_net, fn) => {
        const fakeServer = {
          simulateTransaction: async () => ({
            id: "sim-1",
            latestLedger: 1000,
            minResourceFee: "0",
            transactionData: "",
            events: [],
          }),
        };
        return fn(fakeServer as never);
      });

      const app = createApp({ config, repo, rpcPool });
      const simRes = await request(app)
        .post("/api/v1/tx/build-extend")
        .send({
          network: "testnet",
          sourcePublicKey: kp.publicKey(),
          sequence: "1",
          keyXdrs: [keyXdr],
          extendToLedgers: 10000,
          simulate: true,
        });
      expect(simRes.status).toBe(200);
      expect(simRes.body.data.simulated).toBe(true);

      const signer = new WebhookSigner({
        url: "https://kms.example/sign",
        publicKey: kp.publicKey(),
        secret: "webhook-secret",
      });
      const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({
        ok: true,
        json: async () => ({ signedTxXdr: "SIGNED_XDR", signerPublicKey: kp.publicKey() }),
      } as Response);
      try {
        const signed = await signer.sign({
          network: "testnet",
          txXdr: "UNSIGNED_XDR",
          estimatedFeeStroops: 100,
          targetIds: ["t-1"],
        });
        expect(signed.signedTxXdr).toBe("SIGNED_XDR");
        const headers = fetchSpy.mock.calls[0]?.[1]?.headers as Record<string, string>;
        expect(headers["X-TTL-Signature"]).toMatch(/^sha256=/);
      } finally {
        fetchSpy.mockRestore();
      }
    } finally {
      repo.close();
    }
  });
});
