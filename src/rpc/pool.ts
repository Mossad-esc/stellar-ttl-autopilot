import { rpc } from "@stellar/stellar-sdk";
import type { StellarNetwork } from "../config/networks";

export interface RpcEndpointHealth {
  url: string;
  requests: number;
  errors: number;
  consecutiveErrors: number;
  openUntilMs: number | null;
  lastLatencyMs: number | null;
}

export interface RpcPoolOptions {
  failureThreshold?: number;
  cooldownMs?: number;
}

/**
 * Multi-endpoint Soroban RPC failover pool with lightweight circuit breaking.
 */
export class RpcPool {
  private readonly endpoints: Map<
    StellarNetwork,
    Array<{ url: string; server: rpc.Server; stats: RpcEndpointHealth }>
  > = new Map();
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;

  constructor(urlsByNetwork: Record<StellarNetwork, string[]>, options: RpcPoolOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? 3;
    this.cooldownMs = options.cooldownMs ?? 30_000;

    for (const network of ["testnet", "mainnet", "futurenet"] as const) {
      const urls = urlsByNetwork[network];
      const entries = urls.map((url) => ({
        url,
        server: new rpc.Server(url, { allowHttp: url.startsWith("http://") }),
        stats: {
          url,
          requests: 0,
          errors: 0,
          consecutiveErrors: 0,
          openUntilMs: null,
          lastLatencyMs: null,
        },
      }));
      this.endpoints.set(network, entries);
    }
  }

  async execute<T>(network: StellarNetwork, fn: (server: rpc.Server) => Promise<T>): Promise<T> {
    const entries = this.endpoints.get(network) ?? [];
    if (entries.length === 0) {
      throw new Error(`No RPC endpoints configured for network: ${network}`);
    }

    const now = Date.now();
    const available = entries.filter(
      (entry) => entry.stats.openUntilMs === null || entry.stats.openUntilMs <= now,
    );
    const candidates = available.length > 0 ? available : entries;

    let lastError: unknown;
    for (const entry of candidates) {
      const startedAt = Date.now();
      entry.stats.requests += 1;
      try {
        const result = await fn(entry.server);
        entry.stats.lastLatencyMs = Date.now() - startedAt;
        entry.stats.consecutiveErrors = 0;
        entry.stats.openUntilMs = null;
        return result;
      } catch (err) {
        entry.stats.lastLatencyMs = Date.now() - startedAt;
        entry.stats.errors += 1;
        entry.stats.consecutiveErrors += 1;
        if (entry.stats.consecutiveErrors >= this.failureThreshold) {
          entry.stats.openUntilMs = Date.now() + this.cooldownMs;
        }
        lastError = err;
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error(`All RPC endpoints failed for network ${network}`);
  }

  getStatus(): Record<StellarNetwork, RpcEndpointHealth[]> {
    const status = {} as Record<StellarNetwork, RpcEndpointHealth[]>;
    for (const network of ["testnet", "mainnet", "futurenet"] as const) {
      status[network] = (this.endpoints.get(network) ?? []).map((entry) => ({ ...entry.stats }));
    }
    return status;
  }
}
