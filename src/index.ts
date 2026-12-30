import { createApp } from "./api/app";
import { env } from "./config/env";
import { getRpcUrlsForNetwork } from "./config/networks";
import { createPostgresRepository } from "./db/postgres";
import { SqliteRepository } from "./db/sqlite";
import type { AutopilotRepository } from "./db/types";
import { FootprintEngineAdapter } from "./integrations/footprintEngine";
import { SmtpEmailTransport } from "./notifications/channels/smtpTransport";
import { AlertDispatcher } from "./notifications/dispatcher";
import { RpcPool } from "./rpc/pool";
import { EnvSecretKeySigner, WebhookSigner } from "./tx/signer";
import type { Signer } from "./tx/types";
import { logger } from "./utils/logger";
import { AutoSubmitter } from "./worker/autoSubmitter";
import { OutboxWorker } from "./worker/outbox";
import { TtlPoller } from "./worker/poller";

function createSigner(): Signer | undefined {
  if (!env.AUTO_SIGN_ENABLED) return undefined;
  if (env.SIGNER_TYPE === "webhook") {
    return new WebhookSigner({
      url: env.SIGNER_WEBHOOK_URL,
      publicKey: env.SIGNER_PUBLIC_KEY,
      secret: env.SIGNER_WEBHOOK_SECRET || undefined,
    });
  }
  return env.SIGNER_SECRET_KEY ? new EnvSecretKeySigner(env.SIGNER_SECRET_KEY) : undefined;
}

async function main(): Promise<void> {
  const repo: AutopilotRepository =
    env.DB_DRIVER === "postgres"
      ? await createPostgresRepository(env.DATABASE_URL)
      : new SqliteRepository(env.SQLITE_PATH);

  const rpcPool = new RpcPool({
    testnet: getRpcUrlsForNetwork("testnet", env),
    mainnet: getRpcUrlsForNetwork("mainnet", env),
    futurenet: getRpcUrlsForNetwork("futurenet", env),
  });
  const footprintEngine = env.FOOTPRINT_ENGINE_URL
    ? new FootprintEngineAdapter({
        baseUrl: env.FOOTPRINT_ENGINE_URL,
        apiKey: env.FOOTPRINT_ENGINE_API_KEY || undefined,
      })
    : undefined;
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
  const signer = createSigner();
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

  const app = createApp({ config: env, repo, rpcPool, poller, dispatcher, footprintEngine });

  const server = app.listen(env.PORT, () => {
    logger.info(
      {
        port: env.PORT,
        dbDriver: env.DB_DRIVER,
        pollIntervalMs: env.POLL_INTERVAL_MS,
        autoSignEnabled: env.AUTO_SIGN_ENABLED,
        signerType: env.SIGNER_TYPE,
      },
      "stellar-ttl-autopilot listening",
    );
    if (env.NODE_ENV !== "test") {
      poller.start();
      outboxWorker.start();
    }
  });

  let shuttingDown = false;
  function shutdown(signal: string): void {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, "Shutting down gracefully");
    server.close(() => {
      void Promise.allSettled([poller.drain(), outboxWorker.drain()])
        .then(() => repo.close())
        .finally(() => {
          process.exit(0);
        });
    });
  }

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  logger.error({ err }, "Fatal startup error");
  process.exit(1);
});
