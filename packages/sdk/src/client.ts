import type {
  AutopilotClientOptions,
  BuiltTxResult,
  Policy,
  PollRunSummary,
  StellarNetwork,
  TtlStatus,
  WatchTarget,
} from "./types";

export class StellarTtlAutopilotClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;

  constructor(options: AutopilotClientOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "http://localhost:3010").replace(/\/+$/, "");
    this.apiKey = options.apiKey;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.apiKey) headers["x-api-key"] = this.apiKey;
    const res = await fetch(`${this.baseUrl}${path}`, { ...init, headers });
    const body = (await res.json()) as { success?: boolean; data?: T; error?: string };
    if (!res.ok) {
      throw new Error(body.error ?? `HTTP ${res.status}`);
    }
    return (body.data ?? body) as T;
  }

  listPolicies(): Promise<Policy[]> {
    return this.request<Policy[]>("/api/v1/policies");
  }

  createPolicy(input: Omit<Policy, "id">): Promise<Policy> {
    return this.request<Policy>("/api/v1/policies", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  listTargets(
    filter: { network?: StellarNetwork; status?: TtlStatus } = {},
  ): Promise<WatchTarget[]> {
    const params = new URLSearchParams();
    if (filter.network) params.set("network", filter.network);
    if (filter.status) params.set("status", filter.status);
    const qs = params.toString();
    return this.request<WatchTarget[]>(`/api/v1/targets${qs ? `?${qs}` : ""}`);
  }

  watchContract(input: {
    network: StellarNetwork;
    contractId: string;
    label?: string;
    policyId?: string;
  }): Promise<WatchTarget> {
    return this.request<WatchTarget>("/api/v1/targets", {
      method: "POST",
      body: JSON.stringify({ ...input, kind: "contract_instance" }),
    });
  }

  runChecks(network?: StellarNetwork): Promise<PollRunSummary> {
    return this.request<PollRunSummary>("/api/v1/checks/run", {
      method: "POST",
      body: JSON.stringify(network ? { network } : {}),
    });
  }

  buildExtendTx(input: {
    network: StellarNetwork;
    sourcePublicKey: string;
    sequence: string;
    keyXdrs: string[];
    extendToLedgers: number;
    feeStroops?: string;
  }): Promise<BuiltTxResult> {
    return this.request<BuiltTxResult>("/api/v1/tx/build-extend", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }

  buildRestoreTx(input: {
    network: StellarNetwork;
    sourcePublicKey: string;
    sequence: string;
    keyXdrs: string[];
    feeStroops?: string;
  }): Promise<BuiltTxResult> {
    return this.request<BuiltTxResult>("/api/v1/tx/build-restore", {
      method: "POST",
      body: JSON.stringify(input),
    });
  }
}
