import { createApp } from "./api/app";
import { env } from "./config/env";
import { getRpcUrlsForNetwork } from "./config/networks";
import { SqliteRepository } from "./db/sqlite";
import { RpcPool } from "./rpc/pool";
import { logger } from "./utils/logger";

const repo = new SqliteRepository(env.SQLITE_PATH);
const rpcPool = new RpcPool({
  testnet: getRpcUrlsForNetwork("testnet", env),
  mainnet: getRpcUrlsForNetwork("mainnet", env),
  futurenet: getRpcUrlsForNetwork("futurenet", env),
});

const app = createApp({ config: env, repo, rpcPool });

const server = app.listen(env.PORT, () => {
  logger.info(
    { port: env.PORT, dbDriver: env.DB_DRIVER, autoSignEnabled: env.AUTO_SIGN_ENABLED },
    "stellar-ttl-autopilot listening",
  );
});

function shutdown(signal: string): void {
  logger.info({ signal }, "Shutting down gracefully");
  server.close(() => {
    repo.close();
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
