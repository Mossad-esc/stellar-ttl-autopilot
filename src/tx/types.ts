import type { StellarNetwork } from "../config/networks";

export interface SignRequest {
  network: StellarNetwork;
  txXdr: string;
  estimatedFeeStroops: number;
  targetIds: string[];
}

export interface SignResult {
  signedTxXdr: string;
  signerPublicKey: string;
}

/**
 * Pluggable transaction signer implemented by EnvSecretKeySigner (v1)
 * and future KMS/Vault/external-webhook signers.
 */
export interface Signer {
  readonly name: string;
  getPublicKey(): string;
  sign(request: SignRequest): Promise<SignResult>;
}
