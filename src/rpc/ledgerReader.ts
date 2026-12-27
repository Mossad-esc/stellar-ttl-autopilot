import { xdr } from "@stellar/stellar-sdk";
import type { StellarNetwork } from "../config/networks";
import type { RpcPool } from "./pool";

const MAX_KEYS_PER_BATCH = 200;

export interface LedgerTtlReadResult {
  latestLedger: number;
  liveUntilByKeyXdr: Map<string, number | null>;
}

/**
 * Fetch current TTL (`liveUntilLedger`) for a batch of base64-encoded LedgerKey XDRs.
 * Missing entries are mapped to `null` (typically expired/archived or never created).
 */
export async function readLedgerTtls(
  rpcPool: RpcPool,
  network: StellarNetwork,
  keyXdrs: string[],
  batchSize = MAX_KEYS_PER_BATCH,
): Promise<LedgerTtlReadResult> {
  const uniqueKeys = Array.from(new Set(keyXdrs));
  const liveUntilByKeyXdr = new Map<string, number | null>();
  let latestLedger = 0;

  if (uniqueKeys.length === 0) {
    return { latestLedger, liveUntilByKeyXdr };
  }

  for (let i = 0; i < uniqueKeys.length; i += batchSize) {
    const chunk = uniqueKeys.slice(i, i + batchSize);
    const parsedKeys = chunk.map((keyXdr) => xdr.LedgerKey.fromXDR(keyXdr, "base64"));

    const response = await rpcPool.execute(network, (server) =>
      server.getLedgerEntries(...parsedKeys),
    );

    latestLedger = Math.max(latestLedger, response.latestLedger);

    const foundInChunk = new Set<string>();
    for (const entry of response.entries) {
      const encodedKey = entry.key.toXDR("base64");
      const liveUntil = entry.liveUntilLedgerSeq ?? null;
      liveUntilByKeyXdr.set(encodedKey, liveUntil);
      foundInChunk.add(encodedKey);
    }

    for (const keyXdr of chunk) {
      if (!foundInChunk.has(keyXdr) && !liveUntilByKeyXdr.has(keyXdr)) {
        liveUntilByKeyXdr.set(keyXdr, null);
      }
    }
  }

  return { latestLedger, liveUntilByKeyXdr };
}
