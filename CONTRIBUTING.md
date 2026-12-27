# Contributing to `stellar-ttl-autopilot`

Thank you for helping protect Soroban contracts from unexpected state archival and rent expiration! This guide covers everything you need to set up locally, make changes cleanly, and submit pull requests.

Please read our [Code of Conduct](CODE_OF_CONDUCT.md) before contributing, and report security issues privately via [SECURITY.md](SECURITY.md).

---

## Prerequisites

- **Node.js** `>= 22.12.0`
- **pnpm** `10+`
- **Python** `3.9+` (only if working on `packages/python-sdk`)
- **Helm** `3.14+` (only if working on `charts/stellar-ttl-autopilot`)

---

## Local Setup

```bash
git clone https://github.com/Mossad-esc/stellar-ttl-autopilot.git
cd stellar-ttl-autopilot
cp .env.example .env
pnpm install
pnpm run dev
```

Verify the server starts cleanly:

```bash
curl http://localhost:3010/api/v1/health/ready
```

---

## Repository Structure

| Path                   | Responsibility                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------- |
| `src/config/`          | Zod-validated env config and network passphrases/RPC URLs                                         |
| `src/db/`              | Repository interfaces, SQLite backend (`sqlite.ts`), and async PostgreSQL adapter (`postgres.ts`) |
| `src/rpc/`             | Multi-endpoint failover pool, contract/key resolver, batched `getLedgerEntries` reader            |
| `src/policy/`          | TTL threshold evaluator and key batcher                                                           |
| `src/tx/`              | Unsigned Extend/Restore XDR builder, pluggable `Signer`, and spend guardrails                     |
| `src/notifications/`   | Alert outbox dispatcher + `webhook`, `slack`, `email` (SMTP), and `pagerduty` adapters            |
| `src/worker/`          | `TtlPoller`, `AutoSubmitter`, and `OutboxWorker`                                                  |
| `src/integrations/`    | Optional `stellar-footprint-engine` HTTP adapter                                                  |
| `src/api/`             | Express routes, validation, API key auth, and Prometheus `/metrics`                               |
| `src/cli/`             | `ttl-autopilot` CLI binary                                                                        |
| `packages/sdk/`        | TypeScript SDK (`@stellar-ttl-autopilot/sdk`)                                                     |
| `packages/python-sdk/` | Python SDK (`stellar-ttl-autopilot`)                                                              |
| `charts/`              | Kubernetes Helm chart                                                                             |

---

## Development Workflow

1. **Create a branch** from `main` using a descriptive prefix (`feat/...`, `fix/...`, `docs/...`, `chore/...`).
2. **Make minimal, focused changes** and keep functions/modules scoped to the problem you're solving.
3. **Add or update tests** under `src/__tests__/` for every behavioral change or bug fix.
4. **Update docs/specs** (`openapi.yaml`, `README.md`, `.env.example`) whenever you add or change endpoints or environment variables.
5. **Never commit secrets or real private keys.** Use `Keypair.random()` in tests and leave `AUTO_SIGN_ENABLED=false` / `DRY_RUN=true` defaults untouched.

### Before Opening a PR

Run the same checks CI runs:

```bash
pnpm run format:check
pnpm run lint --max-warnings=0
pnpm run typecheck && pnpm run typecheck:test
pnpm test
pnpm run build
pnpm exec tsc -p packages/sdk/tsconfig.json --noEmit
pnpm exec tsc -p packages/sdk/tsconfig.json
python3 -m py_compile packages/python-sdk/stellar_ttl_autopilot/*.py
```

If you changed `openapi.yaml`, also run:

```bash
pnpm run lint:openapi
```

---

## Commit Convention

Use [Conventional Commits](https://www.conventionalcommits.org/):

- `feat: ...` — new capability
- `fix: ...` — bug fix
- `docs: ...` — documentation only
- `refactor: ...` — code change with no behavior change
- `test: ...` — adding or fixing tests
- `chore: ...` — tooling, CI, dependencies

Keep commits logical and self-contained.

---

## Good First Issues

- Wire `DB_DRIVER=postgres` into an async bootstrap in `src/index.ts`
- Add rate-limiting (`express-rate-limit`) and `X-Request-Id` middleware in `src/api/app.ts`
- Encrypt sensitive fields in `notification_channels` at rest
- Add an ephemeral `node:net` loopback SMTP test for `src/notifications/channels/smtpTransport.ts`
- Expand `packages/sdk` and `packages/python-sdk` with tests and full endpoint coverage
- Add a read-only HTML status dashboard for `/api/v1/targets`
