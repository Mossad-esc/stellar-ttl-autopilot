# stellar-ttl-autopilot

Soroban TTL & State Archival Autopilot — monitor contract and ledger entry expiration, alert before rent cliffs, build unsigned `ExtendFootprintTTL` / `RestoreFootprint` transactions, and optionally auto-extend/restore with strict spend guardrails.

> Companion project to [`stellar-footprint-engine`](https://github.com/Mossad-esc/stellar-footprint-engine).

## Status

Core monitoring, polling, transaction building, guardrails, alert outbox/DLQ, and optional `stellar-footprint-engine` integration are implemented.

- Zod-validated environment configuration (`.env.example`)
- Repository abstraction (`src/db/types.ts`) with zero-config SQLite backend (`src/db/sqlite.ts`)
- Multi-network Soroban RPC failover pool with circuit breaking (`src/rpc/pool.ts`)
- Batched `getLedgerEntries` TTL reader (`src/rpc/ledgerReader.ts`) & background poller (`src/worker/poller.ts`)
- Soroban contract ID & `LedgerKey` XDR validation and instance key derivation (`src/rpc/keyResolver.ts`)
- TTL policy evaluation engine (`src/policy/evaluator.ts`)
- Smart footprint batcher (`src/policy/batcher.ts`) & unsigned `ExtendFootprintTTL` / `RestoreFootprint` XDR builder (`src/tx/builder.ts`)
- Pluggable `Signer` interface with `EnvSecretKeySigner` (`src/tx/signer.ts`), spend guardrails (`src/tx/guardrails.ts`), and `spend_ledger` / `actions` audit tables
- Optional `FootprintEngineAdapter` (`src/integrations/footprintEngine.ts`) for importing footprints from `stellar-footprint-engine`
- DB-backed alert outbox with cooldown/dedup, exponential backoff, DLQ (`src/notifications/dispatcher.ts`), and 4 channel adapters (`webhook`, `slack`, `email`, `pagerduty`)
- REST API (`/api/v1/policies`, `/api/v1/targets`, `/api/v1/checks/run`, `/api/v1/tx/build-extend`, `/api/v1/tx/build-restore`, `/api/v1/actions`, `/api/v1/spend`, `/api/v1/channels`, `/api/v1/alerts/dlq`, `/api/v1/rpc/status`, `/api/v1/health/*`) + Prometheus `/metrics` (`ttl_autopilot_targets_total`, `ttl_autopilot_ledgers_remaining`)
- OpenAPI 3.1 spec (`openapi.yaml`) and GitHub Actions CI

## Quickstart

```bash
cp .env.example .env
pnpm install
pnpm run dev
```

Or with Docker Compose:

```bash
cp .env.example .env
docker compose up -d --build
```

Verify:

```bash
curl http://localhost:3010/api/v1/health/ready
curl http://localhost:3010/metrics
```

## Scripts

| Command                 | Description                                            |
| ----------------------- | ------------------------------------------------------ |
| `pnpm run dev`          | Start dev server with `ts-node`                        |
| `pnpm run build`        | Compile TypeScript to `dist/`                          |
| `pnpm run typecheck`    | Strict typecheck (source + tests via `typecheck:test`) |
| `pnpm run lint`         | Run ESLint                                             |
| `pnpm run format:check` | Check Prettier formatting                              |
| `pnpm test`             | Run Jest unit & API tests                              |
| `pnpm run lint:openapi` | Validate `openapi.yaml` with Redocly                   |

## Roadmap

- **Milestone 2:** Background TTL poller, batched `getLedgerEntries`, snapshot persistence, `POST /api/v1/checks/run`
- **Milestone 3:** Smart footprint batcher, unsigned `ExtendFootprintTTL` / `RestoreFootprint` XDR builder, opt-in `EnvSecretKeySigner` with daily XLM spend cap, optional `stellar-footprint-engine` adapter
- **Milestone 4:** DB-backed alert outbox & DLQ with HMAC webhooks, Slack/Discord, Email (SMTP), and PagerDuty/Opsgenie
- **Milestone 5:** PostgreSQL repository adapter, Docker/Compose, Helm chart, CLI

## License

MIT
