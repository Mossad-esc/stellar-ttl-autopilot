import { Contract, xdr } from "@stellar/stellar-sdk";
import type { StellarNetwork } from "../config/networks";
import type { RpcPool } from "./pool";

export type LedgerKeyDurability = "persistent" | "temporary" | "code" | "other";

export function isValidContractId(contractId: string): boolean {
  try {
    new Contract(contractId);
    return true;
  } catch {
    return false;
  }
}

export function isValidLedgerKeyXdr(keyXdr: string): boolean {
  try {
    xdr.LedgerKey.fromXDR(keyXdr, "base64");
    return true;
  } catch {
    return false;
  }
}

export function isValidWasmHashHex(wasmHash: string): boolean {
  return /^[0-9a-fA-F]{64}$/.test(wasmHash);
}

/**
 * Derive the base64-encoded Soroban contract instance LedgerKey XDR for a contract ID.
 */
export function buildContractInstanceKeyXdr(contractId: string): string {
  const contract = new Contract(contractId);
  const key = contract.getFootprint();
  return key.toXDR("base64");
}

/**
 * Derive the base64-encoded contract code (Wasm) LedgerKey XDR from a 32-byte hex hash.
 */
export function buildContractCodeKeyXdr(wasmHashHex: string): string {
  const hash = Buffer.from(wasmHashHex, "hex");
  if (hash.length !== 32) {
    throw new Error("Wasm hash must be a 32-byte hex string");
  }
  const key = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash }));
  return key.toXDR("base64");
}

/**
 * Inspect a base64-encoded LedgerKey XDR to determine its Soroban durability/type.
 */
export function getLedgerKeyDurability(keyXdr: string): LedgerKeyDurability {
  const key = xdr.LedgerKey.fromXDR(keyXdr, "base64");
  if (key.type === "contractCode") {
    return "code";
  }
  if (key.type === "contractData") {
    return key.contractData.durability.name === "temporary" ? "temporary" : "persistent";
  }
  return "other";
}

/**
 * Temporary contract data entries cannot be restored via RestoreFootprint once expired.
 */
export function isRestorableLedgerKey(keyXdr: string): boolean {
  const durability = getLedgerKeyDurability(keyXdr);
  return durability === "persistent" || durability === "code";
}

/**
 * Extract the 32-byte Wasm hash (lowercase hex) from a contract instance LedgerEntryData XDR.
 */
export function extractWasmHashFromInstanceEntry(entryVal: xdr.LedgerEntryData): string | null {
  if (entryVal.type !== "contractData") return null;
  const val = entryVal.contractData.val;
  if (val.type !== "scvContractInstance") return null;
  const executable = val.instance.executable;
  if (executable.type !== "contractExecutableWasm") return null;
  return Buffer.from(executable.wasmHash.value).toString("hex");
}

/**
 * Query Soroban RPC for a contract's instance entry and derive its companion Wasm code LedgerKey.
 */
export async function resolveContractWasmKeyXdr(
  rpcPool: RpcPool,
  network: StellarNetwork,
  contractId: string,
): Promise<{ wasmHashHex: string; keyXdr: string } | null> {
  const instanceKey = xdr.LedgerKey.fromXDR(buildContractInstanceKeyXdr(contractId), "base64");
  const response = await rpcPool.execute(network, (server) => server.getLedgerEntries(instanceKey));
  const entry = response.entries[0];
  if (!entry) return null;
  const wasmHashHex = extractWasmHashFromInstanceEntry(entry.val);
  if (!wasmHashHex) return null;
  return {
    wasmHashHex,
    keyXdr: buildContractCodeKeyXdr(wasmHashHex),
  };
}
