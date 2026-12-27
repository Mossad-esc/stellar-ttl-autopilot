export interface KeyBatch {
  keys: string[];
  batchIndex: number;
  totalBatches: number;
}

/**
 * Deduplicate and split LedgerKey XDR strings into bounded batches
 * so ExtendFootprintTTL / RestoreFootprint transactions stay within footprint limits.
 */
export function batchLedgerKeys(keyXdrs: string[], maxBatchKeys = 25): KeyBatch[] {
  const safeSize = Math.max(1, Math.floor(maxBatchKeys));
  const unique = Array.from(new Set(keyXdrs));
  if (unique.length === 0) return [];

  const totalBatches = Math.ceil(unique.length / safeSize);
  const batches: KeyBatch[] = [];
  for (let i = 0; i < totalBatches; i += 1) {
    batches.push({
      keys: unique.slice(i * safeSize, (i + 1) * safeSize),
      batchIndex: i,
      totalBatches,
    });
  }
  return batches;
}
