import {
  Account,
  BASE_FEE,
  Operation,
  rpc,
  SorobanDataBuilder,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASES, type StellarNetwork } from "../config/networks";
import type { RpcPool } from "../rpc/pool";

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

export interface SimulatedTransactionResult {
  txXdr: string;
  estimatedFeeStroops: number;
}

/**
 * Simulate an unsigned Soroban transaction via RPC and assemble it with
 * accurate resource footprints and fees.
 */
export async function simulateAndAssembleTx(
  rpcPool: RpcPool,
  network: StellarNetwork,
  unsignedTxXdr: string,
): Promise<SimulatedTransactionResult> {
  const networkPassphrase = NETWORK_PASSPHRASES[network];
  const unsignedTx = TransactionBuilder.fromXDR(unsignedTxXdr, networkPassphrase);
  const simResult = await rpcPool.execute(network, (server) =>
    server.simulateTransaction(unsignedTx),
  );
  if (rpc.Api.isSimulationError(simResult)) {
    throw new Error(`Simulation failed: ${simResult.error}`);
  }
  const assembledTx = rpc.assembleTransaction(unsignedTx, simResult).build();
  return {
    txXdr: assembledTx.toXDR(),
    estimatedFeeStroops: Number(assembledTx.fee),
  };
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
