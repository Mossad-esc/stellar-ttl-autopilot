# stellar-ttl-autopilot

**Soroban TTL & State Archival Autopilot** — monitor contract instances, Wasm code, and ledger keys across Stellar networks, alert before rent cliffs, build unsigned `ExtendFootprintTTL` / `RestoreFootprint` transactions, and optionally auto-extend or restore with strict spend guardrails.

> Companion project to [`stellar-footprint-engine`](https://github.com/Mossad-esc/stellar-footprint-engine).

---

## Why This Exists

On Soroban, contract instances, Wasm code entries, and persistent data entries expire and are archived when their Time-To-Live (TTL) runs out. Left unmonitored, production dApps fail unexpectedly and users are forced to manually restore archived state.

**`stellar-ttl-autopilot`** eliminates that operational risk with:

- **Proactive monitoring** across `testnet`, `mainnet`, and `futurenet` with pooled RPC failover and circuit breaking.
- **Policy-driven thresholds** for `warn`, `critical`, `archived`, `autoExtend`, and `autoRestore`.
- **Reliable multi-channel alerting** backed by a persistent outbox with cooldown deduplication, exponential backoff retries, and a dead-letter queue (DLQ).
- **Safe execution by default** — builds unsigned XDR transactions without holding keys, with opt-in auto-signing guarded by `DRY_RUN`, allowlists, per-transaction fee ceilings, and daily XLM spend caps.

---

## Architecture

```mermaid
flowchart LR
  API["REST API + OpenAPI 3.1<br/>(/api/v1/*, /metrics)"] --> DB[(SQLite / PostgreSQL)]
  CLI["CLI (ttl-autopilot)"] --> API
  SDK["TS & Python SDKs"] --> API
  POLL["TtlPoller"] --> RPC["RPC Pool Manager<br/>(failover + circuit breaker)"]
  POLL --> SFE["Optional FootprintEngine<br/>Adapter"]
  POLL --> DB
  POLL --> AUTO["AutoSubmitter<br/>(builder + guardrails + signer)"]
  AUTO --> RPC
  POLL --> OUTBOX["OutboxWorker<br/>(retries + DLQ)"]
  OUTBOX --> N1["HMAC Webhook"]
  OUTBOX --> N2["Slack / Discord"]
  OUTBOX --> N3["Email (SMTP)"]
  OUTBOX --> N4["PagerDuty"]
```

---

## Features

- **Multi-network RPC failover** — configure comma-separated RPC URLs per network (`testnet`, `mainnet`, `futurenet`) with automatic failover and circuit breaking (`src/rpc/pool.ts`).
- **Flexible target registration & discovery** — watch Soroban contract IDs (auto-deriving instance `LedgerKey` XDR and optionally discovering companion Wasm code via `includeWasmCode: true`), Wasm code keys (`wasmHash` or `keyXdr`), arbitrary `LedgerKey` XDRs, or bulk-import keys from transaction footprints via `POST /api/v1/targets/import-footprint` (`src/rpc/keyResolver.ts`).
- **Durability-aware TTL evaluation** — distinguishes restorable persistent/code entries (`archived`) from non-restorable temporary entries (`expired_temporary`) so expired temporary entries never trigger futile restore loops (`src/policy/evaluator.ts`).
- **Batched ledger polling** — fetches TTLs in 200-key chunks via `getLedgerEntries`, persists historical snapshots, and estimates expiry timestamps (`src/rpc/ledgerReader.ts`, `src/worker/poller.ts`).
- **Unsigned XDR builder & footprint batcher** — deduplicates and splits keys into bounded batches, generates unsigned `ExtendFootprintTTL` and `RestoreFootprint` envelopes, and optionally simulates & assembles resource footprints via `simulate: true` (`src/policy/batcher.ts`, `src/tx/builder.ts`).
- **Opt-in auto-signing with guardrails & confirmation** — pluggable `Signer` interface with `EnvSecretKeySigner` and `WebhookSigner` (for KMS/Vault/HSM), `AUTO_SIGN_ENABLED=false` default, `DRY_RUN=true` default, policy allowlisting, `MAX_FEE_STROOPS_PER_TX`, atomic `DAILY_XLM_SPEND_CAP` enforcement, multi-batch sequence tracking, and `getTransaction` confirmation polling (`src/tx/guardrails.ts`, `src/worker/autoSubmitter.ts`).
- **Reliable alert outbox & DLQ** — cooldown deduplication, exponential backoff retries, dead-letter inspection/retry API, and 4 built-in channels:
  - Generic HMAC-SHA256 signed webhooks (`X-TTL-Signature`, `X-TTL-Timestamp`, `X-TTL-Event-Id`)
  - Slack / Discord incoming webhooks
  - Email via built-in zero-dependency SMTP transport (`src/notifications/channels/smtpTransport.ts`)
  - PagerDuty Events API v2 (`trigger` with dedup key)
- **Persistence** — zero-config SQLite backend (WAL mode) by default (`src/db/sqlite.ts`), plus an async PostgreSQL adapter (`src/db/postgres.ts`) with full DDL migrations for multi-replica production deployments.
- **Ecosystem tooling** — `ttl-autopilot` CLI binary (`src/cli/index.ts`), TypeScript SDK (`packages/sdk`), Python SDK (`packages/python-sdk`), optional `stellar-footprint-engine` adapter (`src/integrations/footprintEngine.ts`), OpenAPI 3.1 spec (`openapi.yaml`), Dockerfile, Docker Compose, and Helm chart (`charts/stellar-ttl-autopilot`).

---

## Quickstart

### 1. Local (Node.js 22+)

```bash
cp .env.example .env
pnpm install
pnpm run dev
```

Verify the service is ready:

```bash
curl http://localhost:3010/api/v1/health/ready
curl http://localhost:3010/metrics
```

### 2. Docker Compose

```bash
cp .env.example .env
docker compose up -d --build
```

SQLite data persists in the `ttl-autopilot-data` volume mounted at `/app/data`.

### 3. Kubernetes (Helm)

```bash
helm upgrade --install ttl-autopilot ./charts/stellar-ttl-autopilot \
  --namespace soroban-ops --create-namespace
```

To supply secrets (such as `API_KEY`, `SIGNER_SECRET_KEY`, or `SMTP_PASS`), create a Kubernetes Secret and set `existingSecret` in `values.yaml`.

---

## Configuration

Copy `.env.example` to `.env` and customize as needed:

| Variable                   | Default                               | Description                                                    |
| -------------------------- | ------------------------------------- | -------------------------------------------------------------- |
| `PORT`                     | `3010`                                | HTTP server port                                               |
| `NODE_ENV`                 | `development`                         | `development`, `test`, or `production`                         |
| `LOG_LEVEL`                | `info`                                | Pino log level                                                 |
| `API_KEY`                  | _(empty)_                             | Optional `x-api-key` required on mutating endpoints            |
| `DB_DRIVER`                | `sqlite`                              | `sqlite` or `postgres`                                         |
| `SQLITE_PATH`              | `./data/ttl-autopilot.db`             | SQLite database file path                                      |
| `DATABASE_URL`             | _(empty)_                             | PostgreSQL connection string (when using `PostgresRepository`) |
| `RPC_TESTNET_URLS`         | `https://soroban-testnet.stellar.org` | Comma-separated testnet Soroban RPC URLs                       |
| `RPC_MAINNET_URLS`         | `https://soroban.stellar.org`         | Comma-separated mainnet Soroban RPC URLs                       |
| `RPC_FUTURENET_URLS`       | `https://rpc-futurenet.stellar.org`   | Comma-separated futurenet Soroban RPC URLs                     |
| `POLL_INTERVAL_MS`         | `60000`                               | Background TTL poll interval in milliseconds                   |
| `FOOTPRINT_ENGINE_URL`     | _(empty)_                             | Optional `stellar-footprint-engine` base URL                   |
| `FOOTPRINT_ENGINE_API_KEY` | _(empty)_                             | Optional API key for `stellar-footprint-engine`                |
| `AUTO_SIGN_ENABLED`        | `false`                               | Master switch for automatic transaction signing                |
| `DRY_RUN`                  | `true`                                | Simulate and log auto-submit batches without submitting        |
| `SIGNER_TYPE`              | `env`                                 | `env` (`EnvSecretKeySigner`) or `webhook` (`WebhookSigner`)    |
| `SIGNER_SECRET_KEY`        | _(empty)_                             | Ed25519 secret key for `EnvSecretKeySigner`                    |
| `SIGNER_WEBHOOK_URL`       | _(empty)_                             | Signing endpoint URL for `WebhookSigner` (KMS/Vault/HSM)       |
| `SIGNER_PUBLIC_KEY`        | _(empty)_                             | Stellar Ed25519 public key for `WebhookSigner`                 |
| `SIGNER_WEBHOOK_SECRET`    | _(empty)_                             | Optional HMAC-SHA256 secret for `WebhookSigner` requests       |
| `MAX_FEE_STROOPS_PER_TX`   | `1000000`                             | Per-transaction fee ceiling in stroops                         |
| `DAILY_XLM_SPEND_CAP`      | `10`                                  | Daily XLM spend cap per network (enforced via `spend_ledger`)  |
| `SMTP_HOST`                | _(empty)_                             | SMTP server host to enable email alert delivery                |
| `SMTP_PORT`                | `587`                                 | SMTP server port                                               |
| `SMTP_SECURE`              | `false`                               | Use implicit TLS socket for SMTP                               |
| `SMTP_USER`                | _(empty)_                             | Optional SMTP AUTH PLAIN username                              |
| `SMTP_PASS`                | _(empty)_                             | Optional SMTP AUTH PLAIN password                              |
| `SMTP_FROM`                | `alerts@stellar-ttl-autopilot.local`  | Default email sender address                                   |

---

## REST API Reference

Full schema: [`openapi.yaml`](openapi.yaml). When `API_KEY` is set, include `x-api-key: <your-key>` on mutating requests.

| Method & Path                           | Description                                                                                                               |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/v1/health/live`               | Liveness probe                                                                                                            |
| `GET /api/v1/health/ready`              | Readiness probe (verifies database connectivity)                                                                          |
| `GET /metrics`                          | Prometheus metrics (`ttl_autopilot_targets_total`, `ttl_autopilot_ledgers_remaining`)                                     |
| `GET /api/v1/rpc/status`                | Per-network RPC pool request, error, latency, and circuit-breaker status                                                  |
| `GET /api/v1/policies`                  | List TTL policies                                                                                                         |
| `POST /api/v1/policies`                 | Create a TTL policy                                                                                                       |
| `GET /api/v1/policies/:id`              | Fetch a policy                                                                                                            |
| `PATCH /api/v1/policies/:id`            | Update a policy                                                                                                           |
| `DELETE /api/v1/policies/:id`           | Delete a policy                                                                                                           |
| `GET /api/v1/targets`                   | List watched targets (filter by `network`, `status`, `policyId`)                                                          |
| `POST /api/v1/targets`                  | Register a contract instance (with optional `includeWasmCode`), `contract_code` (`wasmHash` or `keyXdr`), or `ledger_key` |
| `POST /api/v1/targets/import-footprint` | Import ledger keys from a Soroban transaction footprint (`FootprintEngineAdapter` or RPC simulation)                      |
| `GET /api/v1/targets/:id`               | Fetch target details and recent TTL snapshots                                                                             |
| `DELETE /api/v1/targets/:id`            | Delete a target                                                                                                           |
| `POST /api/v1/checks/run`               | Trigger an immediate TTL check across all or filtered targets                                                             |
| `POST /api/v1/tx/build-extend`          | Build an unsigned `ExtendFootprintTTL` transaction XDR (pass `simulate: true` to assemble)                                |
| `POST /api/v1/tx/build-restore`         | Build an unsigned `RestoreFootprint` transaction XDR (pass `simulate: true` to assemble)                                  |
| `GET /api/v1/actions`                   | List recent extend/restore actions and audit entries                                                                      |
| `GET /api/v1/spend`                     | Show daily XLM spend vs configured caps per network                                                                       |
| `GET /api/v1/channels`                  | List notification channels (sensitive fields redacted)                                                                    |
| `POST /api/v1/channels`                 | Register a `webhook`, `slack`, `email`, or `pagerduty` channel                                                            |
| `DELETE /api/v1/channels/:id`           | Delete a notification channel                                                                                             |
| `POST /api/v1/channels/:id/test`        | Enqueue and dispatch a synthetic test alert                                                                               |
| `GET /api/v1/alerts/dlq`                | Inspect dead-lettered alerts                                                                                              |
| `POST /api/v1/alerts/dlq/:id/retry`     | Reset a dead-lettered alert to `pending` for retry                                                                        |

### Example: Create a Policy, Watch a Contract & Run a Check

```bash
# 1. Create a policy
curl -s -X POST http://localhost:3010/api/v1/policies \
  -H "Content-Type: application/json" \
  -d '{
    "name": "prod-critical",
    "warnLedgers": 17280,
    "criticalLedgers": 3456,
    "autoExtendLedgers": 8640,
    "targetTtlLedgers": 518400,
    "autoExtendEnabled": true
  }'

# 2. Watch a Soroban contract instance
curl -s -X POST http://localhost:3010/api/v1/targets \
  -H "Content-Type: application/json" \
  -d '{
    "network": "testnet",
    "kind": "contract_instance",
    "contractId": "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
    "label": "treasury",
    "policyId": "<POLICY_ID>"
  }'

# 3. Trigger a check immediately
curl -s -X POST http://localhost:3010/api/v1/checks/run \
  -H "Content-Type: application/json" \
  -d '{"network": "testnet"}'
```

---

## CLI Usage

Build first (`pnpm run build`), then run `ttl-autopilot`:

```bash
ttl-autopilot health --url http://localhost:3010
ttl-autopilot watch --network testnet --contract CAAA... --label treasury
ttl-autopilot targets --network testnet
ttl-autopilot check --network testnet
ttl-autopilot actions
ttl-autopilot spend
```

---

## SDKs

### TypeScript (`packages/sdk`)

```ts
import { StellarTtlAutopilotClient } from "@stellar-ttl-autopilot/sdk";

const client = new StellarTtlAutopilotClient({
  baseUrl: "http://localhost:3010",
  apiKey: process.env.TTL_AUTOPILOT_API_KEY,
});

await client.watchContract({
  network: "testnet",
  contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
  label: "treasury",
});

const summary = await client.runChecks("testnet");
console.log(summary.byStatus);
```

### Python (`packages/python-sdk`)

```python
from stellar_ttl_autopilot import StellarTtlAutopilotClient

with StellarTtlAutopilotClient(base_url="http://localhost:3010") as client:
    client.watch_contract(
        network="testnet",
        contract_id="CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
        label="treasury",
    )
    summary = client.run_checks(network="testnet")
    print(summary["byStatus"])
```

---

## Safety Guardrails for Auto-Signing

Auto-signing is **disabled by default** (`AUTO_SIGN_ENABLED=false`). When enabled, every batch passes through `evaluateGuardrails` (`src/tx/guardrails.ts`) before signing:

1. **Master switch** — blocks if `AUTO_SIGN_ENABLED=false`.
2. **Policy allowlist** — only targets linked to a policy with `autoExtendEnabled` / `autoRestoreEnabled` are signed.
3. **Per-transaction fee ceiling** — blocks if estimated fee exceeds `MAX_FEE_STROOPS_PER_TX`.
4. **Daily spend cap** — blocks if `spentTodayStroops + estimatedFeeStroops` exceeds `DAILY_XLM_SPEND_CAP`.
5. **Dry-run mode** — when `DRY_RUN=true`, builds and audits actions without submitting to RPC.

Whenever a guardrail blocks a batch, an audit record with `status: "guardrail_blocked"` is persisted in `actions` and an alert is enqueued.

---

## Development & Scripts

| Command                   | Description                      |
| ------------------------- | -------------------------------- |
| `pnpm run dev`            | Start dev server with `ts-node`  |
| `pnpm run build`          | Compile TypeScript to `dist/`    |
| `pnpm run typecheck`      | Strict typecheck for `src/`      |
| `pnpm run typecheck:test` | Strict typecheck including tests |
| `pnpm run lint`           | Run ESLint                       |
| `pnpm run format:check`   | Verify Prettier formatting       |
| `pnpm test`               | Run Jest test suite              |
| `pnpm run test:coverage`  | Run tests with coverage report   |
| `pnpm run lint:openapi`   | Lint `openapi.yaml` with Redocly |

---

## Contributing

Contributions are welcome! See [`CONTRIBUTING.md`](CONTRIBUTING.md) for local setup and good first issues.

## License

Licensed under the [MIT License](LICENSE).
