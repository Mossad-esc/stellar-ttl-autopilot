# Contributing to `stellar-ttl-autopilot`

Thanks for helping protect Soroban contracts from unexpected rent expiration!

## Local Setup

```bash
pnpm install
cp .env.example .env
pnpm run typecheck && pnpm run typecheck:test
pnpm run lint --max-warnings=0
pnpm test
```

## Good First Issues

- Add PostgreSQL implementation of `AutopilotRepository` (`src/db/postgres.ts`)
- Implement `FootprintEngineAdapter` for importing footprints from `stellar-footprint-engine`
- Add `Notifier` channel adapters (`webhook`, `slack`, `email`, `pagerduty`)
- Add batched `getLedgerEntries` reader (`src/rpc/ledgerReader.ts`)
