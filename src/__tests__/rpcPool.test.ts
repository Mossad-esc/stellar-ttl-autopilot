import { RpcPool } from "../rpc/pool";

describe("RpcPool", () => {
  it("fails over to the next endpoint and opens circuit breaker after threshold", async () => {
    const pool = new RpcPool(
      {
        testnet: ["https://primary.example", "https://backup.example"],
        mainnet: [],
        futurenet: [],
      },
      { failureThreshold: 2, cooldownMs: 60_000 },
    );

    let calls = 0;
    const result = await pool.execute("testnet", async (server) => {
      calls += 1;
      if (server.serverURL.toString().includes("primary")) {
        throw new Error("primary down");
      }
      return "ok-from-backup";
    });

    expect(result).toBe("ok-from-backup");
    expect(calls).toBe(2);

    // Trip the circuit breaker on primary
    await pool.execute("testnet", async (server) => {
      if (server.serverURL.toString().includes("primary")) {
        throw new Error("primary still down");
      }
      return "ok-from-backup";
    });

    const status = pool.getStatus().testnet;
    expect(status[0]?.errors).toBe(2);
    expect(status[0]?.openUntilMs).not.toBeNull();
    expect(status[1]?.errors).toBe(0);
  });
});
