import type { StellarNetwork } from "../config/networks";

export interface FootprintEngineAdapterOptions {
  baseUrl: string;
  apiKey?: string;
}

export interface ImportedFootprint {
  readOnly: string[];
  readWrite: string[];
}

/**
 * Optional HTTP adapter for importing transaction footprints from a running
 * `stellar-footprint-engine` instance.
 */
export class FootprintEngineAdapter {
  private readonly baseUrl: string;
  private readonly apiKey?: string;

  constructor(options: FootprintEngineAdapterOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
  }

  async extractFootprintFromTx(xdr: string, network: StellarNetwork): Promise<ImportedFootprint> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.apiKey) {
      headers["x-api-key"] = this.apiKey;
    }

    const res = await fetch(`${this.baseUrl}/api/v1/simulate`, {
      method: "POST",
      headers,
      body: JSON.stringify({ xdr, network }),
    });

    if (!res.ok) {
      throw new Error(`stellar-footprint-engine returned HTTP ${res.status}`);
    }

    const body = (await res.json()) as {
      data?: { rawFootprint?: { readOnly?: string[]; readWrite?: string[] } };
      rawFootprint?: { readOnly?: string[]; readWrite?: string[] };
    };
    const fp = body.data?.rawFootprint ?? body.rawFootprint;
    return {
      readOnly: fp?.readOnly ?? [],
      readWrite: fp?.readWrite ?? [],
    };
  }
}
