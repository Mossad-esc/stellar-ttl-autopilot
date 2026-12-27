import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASES } from "../config/networks";
import type { Signer, SignRequest, SignResult } from "./types";

/**
 * Environment-provided secret key signer for self-hosted opt-in auto-signing.
 * Implement `Signer` directly for KMS, Vault, or external webhook signing.
 */
export class EnvSecretKeySigner implements Signer {
  readonly name = "env_secret_key";
  private readonly keypair: Keypair;

  constructor(secretKey: string) {
    if (!secretKey) {
      throw new Error("SIGNER_SECRET_KEY is required when auto-signing is enabled");
    }
    this.keypair = Keypair.fromSecret(secretKey);
  }

  getPublicKey(): string {
    return this.keypair.publicKey();
  }

  async sign(request: SignRequest): Promise<SignResult> {
    const networkPassphrase = NETWORK_PASSPHRASES[request.network];
    const tx = TransactionBuilder.fromXDR(request.txXdr, networkPassphrase);
    tx.sign(this.keypair);
    return {
      signedTxXdr: tx.toXDR(),
      signerPublicKey: this.keypair.publicKey(),
    };
  }
}
