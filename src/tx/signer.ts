import crypto from "node:crypto";
import { Keypair, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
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

export interface WebhookSignerOptions {
  url: string;
  publicKey: string;
  secret?: string;
  timeoutMs?: number;
}

/**
 * External HTTP signing adapter for KMS, HashiCorp Vault, or HSM signing services.
 */
export class WebhookSigner implements Signer {
  readonly name = "webhook";
  private readonly url: string;
  private readonly publicKey: string;
  private readonly secret?: string;
  private readonly timeoutMs: number;

  constructor(options: WebhookSignerOptions) {
    if (!options.url) {
      throw new Error("SIGNER_WEBHOOK_URL is required for WebhookSigner");
    }
    if (!StrKey.isValidEd25519PublicKey(options.publicKey)) {
      throw new Error("SIGNER_PUBLIC_KEY must be a valid Stellar Ed25519 public key");
    }
    this.url = options.url;
    this.publicKey = options.publicKey;
    this.secret = options.secret || undefined;
    this.timeoutMs = options.timeoutMs ?? 15_000;
  }

  getPublicKey(): string {
    return this.publicKey;
  }

  async sign(request: SignRequest): Promise<SignResult> {
    const body = JSON.stringify({
      network: request.network,
      txXdr: request.txXdr,
      estimatedFeeStroops: request.estimatedFeeStroops,
      targetIds: request.targetIds,
    });
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.secret) {
      const timestamp = Math.floor(Date.now() / 1000).toString();
      const mac = crypto
        .createHmac("sha256", this.secret)
        .update(`${timestamp}.${body}`)
        .digest("hex");
      headers["X-TTL-Timestamp"] = timestamp;
      headers["X-TTL-Signature"] = `sha256=${mac}`;
    }

    const res = await fetch(this.url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!res.ok) {
      throw new Error(`WebhookSigner returned HTTP ${res.status}`);
    }

    const json = (await res.json()) as {
      signedTxXdr?: string;
      signerPublicKey?: string;
    };
    if (!json.signedTxXdr) {
      throw new Error("WebhookSigner response missing signedTxXdr");
    }
    return {
      signedTxXdr: json.signedTxXdr,
      signerPublicKey: json.signerPublicKey ?? this.publicKey,
    };
  }
}
