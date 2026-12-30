import { Contract, Keypair, xdr } from "@stellar/stellar-sdk";
import request from "supertest";
import { createApp } from "../api/app";
import { loadEnv } from "../config/env";
import { SqliteRepository } from "../db/sqlite";
import { FootprintEngineAdapter } from "../integrations/footprintEngine";
import { evaluateTtl } from "../policy/evaluator";
import {
  buildContractCodeKeyXdr,
  buildContractInstanceKeyXdr,
  extractWasmHashFromInstanceEntry,
  getLedgerKeyDurability,
  isRestorableLedgerKey,
  resolveContractWasmKeyXdr,
} from "../rpc/keyResolver";
import { RpcPool } from "../rpc/pool";
import { TtlPoller } from "../worker/poller";

const CONTRACT_ID = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";
const WASM_HASH_HEX = "ab".repeat(32);

function makeTempContractDataKeyXdr(symbol = "temp_key"): string {
  const contractAddr = new Contract(CONTRACT_ID).address().toScAddress();
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: contractAddr,
      key: xdr.ScVal.scvSymbol(symbol),
      durability: xdr.ContractDataDurability.temporary,
    }),
  ).toXDR("base64");
}

function makeInstanceLedgerEntryData(wasmHashHex: string): xdr.LedgerEntryData {
  const instanceKey = xdr.LedgerKey.fromXDR(buildContractInstanceKeyXdr(CONTRACT_ID), "base64");
  if (instanceKey.type !== "contractData") {
    throw new Error("Expected contractData key");
  }
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: instanceKey.contractData.contract,
      key: instanceKey.contractData.key,
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(
        new xdr.ScContractInstance({
          executable: xdr.ContractExecutable.contractExecutableWasm(
            Buffer.from(wasmHashHex, "hex"),
          ),
          storage: [],
        }),
      ),
    }),
  );
}

describe("keyResolver, durability checks, Wasm discovery, and footprint import", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("classifies ledger key durability and restorable status accurately", () => {
    const instanceKey = buildContractInstanceKeyXdr(CONTRACT_ID);
    const codeKey = buildContractCodeKeyXdr(WASM_HASH_HEX);
    const tempKey = makeTempContractDataKeyXdr();

    expect(getLedgerKeyDurability(instanceKey)).toBe("persistent");
    expect(isRestorableLedgerKey(instanceKey)).toBe(true);

    expect(getLedgerKeyDurability(codeKey)).toBe("code");
    expect(isRestorableLedgerKey(codeKey)).toBe(true);

    expect(getLedgerKeyDurability(tempKey)).toBe("temporary");
    expect(isRestorableLedgerKey(tempKey)).toBe(false);

    const tempEval = evaluateTtl(
      100,
      null,
      {
        warnLedgers: 1000,
        criticalLedgers: 200,
        autoExtendLedgers: 500,
        autoExtendEnabled: true,
        autoRestoreEnabled: true,
      },
      undefined,
      undefined,
      { restorable: false },
    );
    expect(tempEval.status).toBe("expired_temporary");
    expect(tempEval.shouldAutoRestore).toBe(false);
  });

  it("extracts wasm hash from contract instance entry and resolves via RPC", async () => {
    const entryVal = makeInstanceLedgerEntryData(WASM_HASH_HEX);
    expect(extractWasmHashFromInstanceEntry(entryVal)).toBe(WASM_HASH_HEX);

    const rpcPool = new RpcPool({ testnet: ["https://mock.example"], mainnet: [], futurenet: [] });
    jest.spyOn(rpcPool, "execute").mockResolvedValue({
      latestLedger: 500,
      entries: [{ val: entryVal }],
    });

    const resolved = await resolveContractWasmKeyXdr(rpcPool, "testnet", CONTRACT_ID);
    expect(resolved).toEqual({
      wasmHashHex: WASM_HASH_HEX,
      keyXdr: buildContractCodeKeyXdr(WASM_HASH_HEX),
    });
  });

  it("supports wasmHash, includeWasmCode, and /api/v1/targets/import-footprint", async () => {
    const repo = new SqliteRepository(":memory:");
    try {
      const rpcPool = new RpcPool({
        testnet: ["https://mock.example"],
        mainnet: [],
        futurenet: [],
      });
      const entryVal = makeInstanceLedgerEntryData(WASM_HASH_HEX);
      jest.spyOn(rpcPool, "execute").mockResolvedValue({
        latestLedger: 500,
        entries: [{ val: entryVal }],
      });

      const footprintEngine = new FootprintEngineAdapter({ baseUrl: "http://localhost:3000" });
      jest.spyOn(footprintEngine, "extractFootprintFromTx").mockResolvedValue({
        readOnly: [buildContractCodeKeyXdr("11".repeat(32))],
        readWrite: [makeTempContractDataKeyXdr()],
      });

      const config = loadEnv({ NODE_ENV: "test", SQLITE_PATH: ":memory:" });
      const app = createApp({ config, repo, rpcPool, footprintEngine });

      // 1. Register contract_instance with includeWasmCode=true
      const res1 = await request(app).post("/api/v1/targets").send({
        network: "testnet",
        kind: "contract_instance",
        contractId: CONTRACT_ID,
        label: "treasury",
        includeWasmCode: true,
      });
      expect(res1.status).toBe(201);
      expect(res1.body.relatedTargets).toHaveLength(1);
      expect(res1.body.relatedTargets[0].kind).toBe("contract_code");

      // 2. Register contract_code directly via wasmHash
      const res2 = await request(app)
        .post("/api/v1/targets")
        .send({
          network: "testnet",
          kind: "contract_code",
          wasmHash: "22".repeat(32),
          label: "token-wasm",
        });
      expect(res2.status).toBe(201);
      expect(res2.body.data.source).toBe("auto_resolved");

      // 3. Import footprint from tx via FootprintEngineAdapter
      const impRes = await request(app).post("/api/v1/targets/import-footprint").send({
        network: "testnet",
        txXdr: "AAAA-dummy-tx",
        labelPrefix: "swap",
      });
      expect(impRes.status).toBe(201);
      expect(impRes.body.data.imported).toHaveLength(2);
      expect(impRes.body.data.skipped).toBe(0);

      // 4. Poller marks missing temporary key as expired_temporary instead of archived
      const tempKey = makeTempContractDataKeyXdr("temp_key_2");
      const policy = repo.createPolicy({
        name: "restore-on",
        warnLedgers: 1000,
        criticalLedgers: 200,
        autoExtendLedgers: 400,
        targetTtlLedgers: 50000,
        autoRestoreEnabled: true,
      });
      const tempTarget = repo.createTarget({
        network: "testnet",
        kind: "ledger_key",
        keyXdr: tempKey,
        policyId: policy.id,
      });

      jest.spyOn(rpcPool, "execute").mockResolvedValue({
        latestLedger: 1000,
        entries: [],
      });
      const poller = new TtlPoller(repo, rpcPool, { intervalMs: 60_000 });
      const pollSummary = await poller.runOnce({ policyId: policy.id });
      expect(pollSummary.byStatus.expired_temporary).toBe(1);
      expect(pollSummary.autoRestoreCandidates).toEqual([]);
      expect(repo.getTarget(tempTarget.id)?.status).toBe("expired_temporary");
    } finally {
      repo.close();
    }
  });

  it("ignores invalid Keypair in unused import", () => {
    expect(Keypair.random().publicKey()).toMatch(/^G/);
  });
});
