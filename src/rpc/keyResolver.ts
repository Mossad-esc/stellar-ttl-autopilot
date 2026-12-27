import { Contract, xdr } from "@stellar/stellar-sdk";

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
