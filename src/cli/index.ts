#!/usr/bin/env node
import { parseArgs } from "node:util";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    url: { type: "string", default: process.env.TTL_AUTOPILOT_URL ?? "http://localhost:3010" },
    "api-key": { type: "string", default: process.env.TTL_AUTOPILOT_API_KEY ?? "" },
    network: { type: "string" },
    contract: { type: "string" },
    label: { type: "string" },
    policy: { type: "string" },
    help: { type: "boolean", short: "h", default: false },
  },
});

const command = positionals[0];

function usage(): void {
  console.log(`Usage: ttl-autopilot <command> [options]

Commands:
  health                 Check /api/v1/health/ready
  policies               List TTL policies
  targets                List watched targets (optional --network)
  watch                  Register a contract instance (--network, --contract, [--label], [--policy])
  check                  Trigger POST /api/v1/checks/run (optional --network)
  actions                List recent extend/restore actions
  spend                  Show daily XLM spend vs configured caps

Options:
  --url <url>            Service base URL (default: http://localhost:3010)
  --api-key <key>        API key header value (or TTL_AUTOPILOT_API_KEY)
  -h, --help             Show this help`);
}

async function apiRequest(path: string, init: RequestInit = {}): Promise<unknown> {
  const baseUrl = String(values.url).replace(/\/+$/, "");
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (values["api-key"]) {
    headers["x-api-key"] = String(values["api-key"]);
  }
  const res = await fetch(`${baseUrl}${path}`, { ...init, headers });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${text}`);
  }
  return text ? JSON.parse(text) : null;
}

async function main(): Promise<void> {
  if (values.help || !command) {
    usage();
    return;
  }

  let output: unknown;
  switch (command) {
    case "health":
      output = await apiRequest("/api/v1/health/ready");
      break;
    case "policies":
      output = await apiRequest("/api/v1/policies");
      break;
    case "targets": {
      const qs = values.network ? `?network=${encodeURIComponent(values.network)}` : "";
      output = await apiRequest(`/api/v1/targets${qs}`);
      break;
    }
    case "watch": {
      if (!values.network || !values.contract) {
        throw new Error("watch requires --network and --contract");
      }
      output = await apiRequest("/api/v1/targets", {
        method: "POST",
        body: JSON.stringify({
          network: values.network,
          kind: "contract_instance",
          contractId: values.contract,
          label: values.label,
          policyId: values.policy,
        }),
      });
      break;
    }
    case "check":
      output = await apiRequest("/api/v1/checks/run", {
        method: "POST",
        body: JSON.stringify(values.network ? { network: values.network } : {}),
      });
      break;
    case "actions":
      output = await apiRequest("/api/v1/actions");
      break;
    case "spend":
      output = await apiRequest("/api/v1/spend");
      break;
    default:
      usage();
      process.exitCode = 1;
      return;
  }

  console.log(JSON.stringify(output, null, 2));
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
