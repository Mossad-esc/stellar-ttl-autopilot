import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const csvUrls = z
  .string()
  .default("")
  .transform((raw) =>
    raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );

const booleanString = (fallback: boolean) =>
  z
    .string()
    .optional()
    .transform((val) => {
      if (val === undefined || val === "") return fallback;
      return val.toLowerCase() === "true" || val === "1";
    });

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3010),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  API_KEY: z.string().optional().default(""),
  DB_DRIVER: z.enum(["sqlite", "postgres"]).default("sqlite"),
  SQLITE_PATH: z.string().default("./data/ttl-autopilot.db"),
  DATABASE_URL: z.string().optional().default(""),
  RPC_TESTNET_URLS: csvUrls,
  RPC_MAINNET_URLS: csvUrls,
  RPC_FUTURENET_URLS: csvUrls,
  POLL_INTERVAL_MS: z.coerce.number().int().min(1000).default(60000),
  FOOTPRINT_ENGINE_URL: z.string().optional().default(""),
  FOOTPRINT_ENGINE_API_KEY: z.string().optional().default(""),
  AUTO_SIGN_ENABLED: booleanString(false),
  DRY_RUN: booleanString(true),
  SIGNER_TYPE: z.enum(["env", "webhook"]).default("env"),
  SIGNER_SECRET_KEY: z.string().optional().default(""),
  SIGNER_WEBHOOK_URL: z.string().optional().default(""),
  SIGNER_WEBHOOK_SECRET: z.string().optional().default(""),
  SIGNER_PUBLIC_KEY: z.string().optional().default(""),
  MAX_FEE_STROOPS_PER_TX: z.coerce.number().int().positive().default(1_000_000),
  DAILY_XLM_SPEND_CAP: z.coerce.number().positive().default(10),
  SMTP_HOST: z.string().optional().default(""),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: booleanString(false),
  SMTP_USER: z.string().optional().default(""),
  SMTP_PASS: z.string().optional().default(""),
  SMTP_FROM: z.string().optional().default("alerts@stellar-ttl-autopilot.local"),
  RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(60_000),
  RATE_LIMIT_MAX_REQUESTS: z.coerce.number().int().min(0).default(120),
});

export type EnvConfig = z.infer<typeof envSchema>;

export function loadEnv(raw: NodeJS.ProcessEnv = process.env): EnvConfig {
  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return parsed.data;
}

export const env = loadEnv();
