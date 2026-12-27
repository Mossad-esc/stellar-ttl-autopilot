import {
  Account,
  BASE_FEE,
  Operation,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASES, type StellarNetwork } from "../config/networks";

export interface BuildExtendTxInput {
  network: StellarNetwork;
  sourcePublicKey: string;
  sequence: string;
  keyXdrs: string[];
  extendToLedgers: number;
  feeStroops?: string;
  timeoutSeconds?: number;
}

export interface BuildRestoreTxInput {
  network: StellarNetwork;
  sourcePublicKey: string;
  sequence: string;
  keyXdrs: string[];
  feeStroops?: string;
  timeoutSeconds?: number;
}

export interface BuiltTransaction {
  txXdr: string;
  networkPassphrase: string;
  keyCount: number;
  estimatedFeeStroops: number;
}

function parseLedgerKeys(keyXdrs: string[]): xdr.LedgerKey[] {
  const unique = Array.from(new Set(keyXdrs));
  if (unique.length === 0) {
    throw new Error("At least one LedgerKey XDR is required");
  }
  return unique.map((keyXdr) => xdr.LedgerKey.fromXDR(keyXdr, "base64"));
}

/**
 * Build an unsigned Soroban `ExtendFootprintTTL` transaction XDR.
 */
export function buildExtendFootprintTx(input: BuildExtendTxInput): BuiltTransaction {
  const keys = parseLedgerKeys(input.keyXdrs);
  const fee = input.feeStroops ?? BASE_FEE;
  const networkPassphrase = NETWORK_PASSPHRASES[input.network];
  const account = new Account(input.sourcePublicKey, input.sequence);

  const sorobanData = new SorobanDataBuilder().setReadOnly(keys).setReadWrite([]).build();

  const tx = new TransactionBuilder(account, {
    fee,
    networkPassphrase,
  })
    .addOperation(Operation.extendFootprintTtl({ extendTo: input.extendToLedgers }))
    .setSorobanData(sorobanData)
    .setTimeout(input.timeoutSeconds ?? 300)
    .build();

  return {
    txXdr: tx.toXDR(),
    networkPassphrase,
    keyCount: keys.length,
    estimatedFeeStroops: Number(fee),
  };
}

/**
 * Build an unsigned Soroban `RestoreFootprint` transaction XDR.
 */
export function buildRestoreFootprintTx(input: BuildRestoreTxInput): BuiltTransaction {
  const keys = parseLedgerKeys(input.keyXdrs);
  const fee = input.feeStroops ?? BASE_FEE;
  const networkPassphrase = NETWORK_PASSPHRASES[input.network];
  const account = new Account(input.sourcePublicKey, input.sequence);

  const sorobanData = new SorobanDataBuilder().setReadOnly([]).setReadWrite(keys).build();

  const tx = new TransactionBuilder(account, {
    fee,
    networkPassphrase,
  })
    .addOperation(Operation.restoreFootprint({}))
    .setSorobanData(sorobanData)
    .setTimeout(input.timeoutSeconds ?? 300)
    .build();

  return {
    txXdr: tx.toXDR(),
    networkPassphrase,
    keyCount: keys.length,
    estimatedFeeStroops: Number(fee),
  };
}
