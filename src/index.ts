import { createApp } from "./api/app";
import { env } from "./config/env";
import { getRpcUrlsForNetwork } from "./config/networks";
import { SqliteRepository } from "./db/sqlite";
import { SmtpEmailTransport } from "./notifications/channels/smtpTransport";
import { AlertDispatcher } from "./notifications/dispatcher";
import { RpcPool } from "./rpc/pool";
import { EnvSecretKeySigner } from "./tx/signer";
import { logger } from "./utils/logger";
import { AutoSubmitter } from "./worker/autoSubmitter";
import { OutboxWorker } from "./worker/outbox";
import { TtlPoller } from "./worker/poller";

if (env.DB_DRIVER === "postgres") {
  logger.error(
    "DB_DRIVER=postgres is not yet wired into the default synchronous server bootstrap. Use DB_DRIVER=sqlite, or integrate the async PostgresRepository from src/db/postgres.ts directly.",
  );
  process.exit(1);
}

const repo = new SqliteRepository(env.SQLITE_PATH);
const rpcPool = new RpcPool({
  testnet: getRpcUrlsForNetwork("testnet", env),
  mainnet: getRpcUrlsForNetwork("mainnet", env),
  futurenet: getRpcUrlsForNetwork("futurenet", env),
});
const emailTransport = env.SMTP_HOST
  ? new SmtpEmailTransport({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      user: env.SMTP_USER || undefined,
      pass: env.SMTP_PASS || undefined,
    })
  : undefined;
const dispatcher = new AlertDispatcher(repo, {
  emailTransport,
  defaultEmailFrom: env.SMTP_FROM,
});
const signer =
  env.AUTO_SIGN_ENABLED && env.SIGNER_SECRET_KEY
    ? new EnvSecretKeySigner(env.SIGNER_SECRET_KEY)
    : undefined;
const autoSubmitter = new AutoSubmitter(repo, rpcPool, {
  guardrails: {
    autoSignEnabled: env.AUTO_SIGN_ENABLED,
    dryRun: env.DRY_RUN,
    maxFeeStroopsPerTx: env.MAX_FEE_STROOPS_PER_TX,
    dailyXlmSpendCap: env.DAILY_XLM_SPEND_CAP,
  },
  signer,
  dispatcher,
});
const poller = new TtlPoller(
  repo,
  rpcPool,
  { intervalMs: env.POLL_INTERVAL_MS },
  dispatcher,
  autoSubmitter,
);
const outboxWorker = new OutboxWorker(dispatcher);

const app = createApp({ config: env, repo, rpcPool, poller, dispatcher });

const server = app.listen(env.PORT, () => {
  logger.info(
    {
      port: env.PORT,
      dbDriver: env.DB_DRIVER,
      pollIntervalMs: env.POLL_INTERVAL_MS,
      autoSignEnabled: env.AUTO_SIGN_ENABLED,
    },
    "stellar-ttl-autopilot listening",
  );
  if (env.NODE_ENV !== "test") {
    poller.start();
    outboxWorker.start();
  }
});

function shutdown(signal: string): void {
  logger.info({ signal }, "Shutting down gracefully");
  poller.stop();
  outboxWorker.stop();
  server.close(() => {
    repo.close();
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
