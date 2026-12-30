import { buildContractInstanceKeyXdr, resolveContractWasmKeyXdr } from "../rpc/keyResolver";
import { readLedgerTtls } from "../rpc/ledgerReader";
import { RpcPool } from "../rpc/pool";

const TESTNET_RPC = process.env.TESTNET_RPC_URL ?? "https://soroban-testnet.stellar.org";
const SAMPLE_CONTRACT_ID =
  process.env.TESTNET_CONTRACT_ID ?? "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

const describeLive = process.env.RUN_LIVE_INTEGRATION_TESTS === "true" ? describe : describe.skip;

describeLive("Stellar Testnet live RPC integration", () => {
  it("queries getLedgerEntries and resolves contract instance / wasm key", async () => {
    const rpcPool = new RpcPool({
      testnet: [TESTNET_RPC],
      mainnet: [],
      futurenet: [],
    });

    const instanceKey = buildContractInstanceKeyXdr(SAMPLE_CONTRACT_ID);
    const res = await readLedgerTtls(rpcPool, "testnet", [instanceKey]);
    expect(res.latestLedger).toBeGreaterThan(0);
    expect(res.liveUntilByKeyXdr.has(instanceKey)).toBe(true);

    // Optional Wasm resolution (returns null if sample contract is not deployed on testnet)
    const wasm = await resolveContractWasmKeyXdr(rpcPool, "testnet", SAMPLE_CONTRACT_ID);
    expect(wasm === null || wasm.wasmHashHex.length === 64).toBe(true);
  }, 30_000);
});
