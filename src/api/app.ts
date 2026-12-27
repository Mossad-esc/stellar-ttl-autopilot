import crypto from "node:crypto";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import pinoHttp from "pino-http";
import client from "prom-client";
import { z } from "zod";
import type { EnvConfig } from "../config/env";
import type { AutopilotRepository } from "../db/types";
import { StrKey } from "@stellar/stellar-sdk";
import {
  buildContractInstanceKeyXdr,
  isValidContractId,
  isValidLedgerKeyXdr,
} from "../rpc/keyResolver";
import type { RpcPool } from "../rpc/pool";
import { buildExtendFootprintTx, buildRestoreFootprintTx } from "../tx/builder";
import { AlertDispatcher } from "../notifications/dispatcher";
import { logger } from "../utils/logger";
import { TtlPoller } from "../worker/poller";

const networkSchema = z.enum(["testnet", "mainnet", "futurenet"]);
const statusSchema = z.enum(["unknown", "ok", "warn", "critical", "archived"]);

const createPolicySchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    warnLedgers: z.number().int().positive(),
    criticalLedgers: z.number().int().positive(),
    autoExtendLedgers: z.number().int().positive(),
    targetTtlLedgers: z.number().int().positive(),
    autoExtendEnabled: z.boolean().optional(),
    autoRestoreEnabled: z.boolean().optional(),
    maxBatchKeys: z.number().int().min(1).max(100).optional(),
    cooldownSeconds: z.number().int().min(0).optional(),
  })
  .refine((p) => p.criticalLedgers <= p.warnLedgers, {
    message: "criticalLedgers must be less than or equal to warnLedgers",
    path: ["criticalLedgers"],
  })
  .refine((p) => p.autoExtendLedgers < p.targetTtlLedgers, {
    message: "autoExtendLedgers must be less than targetTtlLedgers",
    path: ["autoExtendLedgers"],
  });

const updatePolicySchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    warnLedgers: z.number().int().positive().optional(),
    criticalLedgers: z.number().int().positive().optional(),
    autoExtendLedgers: z.number().int().positive().optional(),
    targetTtlLedgers: z.number().int().positive().optional(),
    autoExtendEnabled: z.boolean().optional(),
    autoRestoreEnabled: z.boolean().optional(),
    maxBatchKeys: z.number().int().min(1).max(100).optional(),
    cooldownSeconds: z.number().int().min(0).optional(),
  })
  .strict();

const createTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    network: networkSchema,
    kind: z.literal("contract_instance"),
    contractId: z.string().refine(isValidContractId, { message: "Invalid Soroban contract ID" }),
    label: z.string().trim().max(120).optional(),
    policyId: z.string().uuid().optional(),
  }),
  z.object({
    network: networkSchema,
    kind: z.literal("contract_code"),
    contractId: z
      .string()
      .refine(isValidContractId, { message: "Invalid Soroban contract ID" })
      .optional(),
    keyXdr: z.string().refine(isValidLedgerKeyXdr, { message: "Invalid base64 LedgerKey XDR" }),
    label: z.string().trim().max(120).optional(),
    policyId: z.string().uuid().optional(),
  }),
  z.object({
    network: networkSchema,
    kind: z.literal("ledger_key"),
    contractId: z
      .string()
      .refine(isValidContractId, { message: "Invalid Soroban contract ID" })
      .optional(),
    keyXdr: z.string().refine(isValidLedgerKeyXdr, { message: "Invalid base64 LedgerKey XDR" }),
    label: z.string().trim().max(120).optional(),
    policyId: z.string().uuid().optional(),
  }),
]);

const runCheckSchema = z
  .object({
    network: networkSchema.optional(),
    policyId: z.string().uuid().optional(),
  })
  .strict();

const buildExtendSchema = z
  .object({
    network: networkSchema,
    sourcePublicKey: z.string().refine((k) => StrKey.isValidEd25519PublicKey(k), {
      message: "Invalid Stellar Ed25519 public key",
    }),
    sequence: z.string().regex(/^\d+$/, "Sequence must be a numeric string"),
    keyXdrs: z
      .array(z.string().refine(isValidLedgerKeyXdr, "Invalid LedgerKey XDR"))
      .min(1)
      .max(100),
    extendToLedgers: z.number().int().positive(),
    feeStroops: z.string().regex(/^\d+$/).optional(),
    timeoutSeconds: z.number().int().positive().max(3600).optional(),
  })
  .strict();

const buildRestoreSchema = z
  .object({
    network: networkSchema,
    sourcePublicKey: z.string().refine((k) => StrKey.isValidEd25519PublicKey(k), {
      message: "Invalid Stellar Ed25519 public key",
    }),
    sequence: z.string().regex(/^\d+$/, "Sequence must be a numeric string"),
    keyXdrs: z
      .array(z.string().refine(isValidLedgerKeyXdr, "Invalid LedgerKey XDR"))
      .min(1)
      .max(100),
    feeStroops: z.string().regex(/^\d+$/).optional(),
    timeoutSeconds: z.number().int().positive().max(3600).optional(),
  })
  .strict();

const createChannelSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    type: z.enum(["webhook", "slack", "email", "pagerduty"]),
    config: z.record(z.string(), z.unknown()),
    enabled: z.boolean().optional(),
  })
  .strict();

function redactChannelConfig(config: Record<string, unknown>): Record<string, unknown> {
  const redacted: Record<string, unknown> = { ...config };
  for (const sensitive of ["secret", "routingKey", "password"]) {
    if (sensitive in redacted && redacted[sensitive]) {
      redacted[sensitive] = "[REDACTED]";
    }
  }
  return redacted;
}

export interface AppDependencies {
  config: EnvConfig;
  repo: AutopilotRepository;
  rpcPool: RpcPool;
  poller?: TtlPoller;
  dispatcher?: AlertDispatcher;
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createApp({
  config,
  repo,
  rpcPool,
  poller,
  dispatcher,
}: AppDependencies): express.Express {
  const activeDispatcher = dispatcher ?? new AlertDispatcher(repo);
  const activePoller =
    poller ??
    new TtlPoller(repo, rpcPool, { intervalMs: config.POLL_INTERVAL_MS }, activeDispatcher);
  const app = express();
  const registry = new client.Registry();
  client.collectDefaultMetrics({ register: registry });

  const targetsGauge = new client.Gauge({
    name: "ttl_autopilot_targets_total",
    help: "Number of watched TTL targets by network and status",
    labelNames: ["network", "status"] as const,
    registers: [registry],
  });

  const ledgersRemainingGauge = new client.Gauge({
    name: "ttl_autopilot_ledgers_remaining",
    help: "Remaining ledgers before expiration for checked targets",
    labelNames: ["network", "target_id", "kind"] as const,
    registers: [registry],
  });

  app.disable("x-powered-by");
  app.use(helmet());
  app.use(cors());
  app.use(express.json({ limit: "256kb" }));
  app.use(
    pinoHttp({
      logger,
      autoLogging: config.NODE_ENV !== "test",
    }),
  );

  const requireApiKey = (req: Request, res: Response, next: NextFunction): void => {
    if (!config.API_KEY) {
      next();
      return;
    }
    const headerKey = req.header("x-api-key") ?? "";
    if (!headerKey || !safeEqual(headerKey, config.API_KEY)) {
      res.status(401).json({ success: false, error: "Unauthorized" });
      return;
    }
    next();
  };

  app.get("/api/v1/health/live", (_req, res) => {
    res.json({ status: "ok", timestamp: new Date().toISOString() });
  });

  app.get("/api/v1/health/ready", (_req, res) => {
    const dbOk = repo.ping();
    res.status(dbOk ? 200 : 503).json({
      status: dbOk ? "ready" : "degraded",
      checks: { database: dbOk ? "ok" : "error" },
      timestamp: new Date().toISOString(),
    });
  });

  app.get("/metrics", async (_req, res) => {
    targetsGauge.reset();
    ledgersRemainingGauge.reset();
    const targets = repo.listTargets();
    const counts = new Map<string, number>();
    for (const target of targets) {
      const key = `${target.network}:${target.status}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (target.lastLedgerChecked !== null) {
        const remaining =
          target.liveUntilLedger !== null
            ? Math.max(0, target.liveUntilLedger - target.lastLedgerChecked)
            : 0;
        ledgersRemainingGauge.set(
          { network: target.network, target_id: target.id, kind: target.kind },
          remaining,
        );
      }
    }
    for (const [key, count] of counts) {
      const [network = "unknown", status = "unknown"] = key.split(":");
      targetsGauge.set({ network, status }, count);
    }
    res.set("Content-Type", registry.contentType);
    res.send(await registry.metrics());
  });

  app.post("/api/v1/checks/run", requireApiKey, async (req, res, next) => {
    const parsed = runCheckSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: "Invalid check filter payload",
        details: parsed.error.issues,
      });
      return;
    }
    try {
      const summary = await activePoller.runOnce(parsed.data);
      res.json({ success: true, data: summary });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/rpc/status", (_req, res) => {
    res.json({ success: true, data: rpcPool.getStatus() });
  });

  // Policies
  app.get("/api/v1/policies", (_req, res) => {
    res.json({ success: true, data: repo.listPolicies() });
  });

  app.post("/api/v1/policies", requireApiKey, (req, res, next) => {
    const parsed = createPolicySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: "Invalid policy payload",
        details: parsed.error.issues,
      });
      return;
    }
    try {
      const policy = repo.createPolicy(parsed.data);
      res.status(201).json({ success: true, data: policy });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/policies/:id", (req, res) => {
    const policy = repo.getPolicy(String(req.params.id));
    if (!policy) {
      res.status(404).json({ success: false, error: "Policy not found" });
      return;
    }
    res.json({ success: true, data: policy });
  });

  app.patch("/api/v1/policies/:id", requireApiKey, (req, res, next) => {
    const parsed = updatePolicySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: "Invalid policy update payload",
        details: parsed.error.issues,
      });
      return;
    }
    try {
      const updated = repo.updatePolicy(String(req.params.id), parsed.data);
      if (!updated) {
        res.status(404).json({ success: false, error: "Policy not found" });
        return;
      }
      res.json({ success: true, data: updated });
    } catch (err) {
      next(err);
    }
  });

  app.delete("/api/v1/policies/:id", requireApiKey, (req, res) => {
    const deleted = repo.deletePolicy(String(req.params.id));
    if (!deleted) {
      res.status(404).json({ success: false, error: "Policy not found" });
      return;
    }
    res.status(204).send();
  });

  // Watchlist Targets
  app.get("/api/v1/targets", (req, res) => {
    const netResult = req.query.network ? networkSchema.safeParse(req.query.network) : null;
    if (netResult && !netResult.success) {
      res.status(400).json({ success: false, error: "Invalid network filter" });
      return;
    }
    const statusResult = req.query.status ? statusSchema.safeParse(req.query.status) : null;
    if (statusResult && !statusResult.success) {
      res.status(400).json({ success: false, error: "Invalid status filter" });
      return;
    }
    const policyId = typeof req.query.policyId === "string" ? req.query.policyId : undefined;

    const targets = repo.listTargets({
      network: netResult?.data,
      status: statusResult?.data,
      policyId,
    });
    res.json({ success: true, data: targets });
  });

  app.post("/api/v1/targets", requireApiKey, (req, res, next) => {
    const parsed = createTargetSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: "Invalid target payload",
        details: parsed.error.issues,
      });
      return;
    }
    const input = parsed.data;
    if (input.policyId && !repo.getPolicy(input.policyId)) {
      res.status(404).json({ success: false, error: "Referenced policy not found" });
      return;
    }
    try {
      const keyXdr =
        input.kind === "contract_instance"
          ? buildContractInstanceKeyXdr(input.contractId)
          : input.keyXdr;
      const target = repo.createTarget({
        network: input.network,
        kind: input.kind,
        contractId: input.contractId ?? null,
        keyXdr,
        label: input.label ?? null,
        policyId: input.policyId ?? null,
        source: input.kind === "contract_instance" ? "auto_resolved" : "manual",
      });
      res.status(201).json({ success: true, data: target });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/targets/:id", (req, res) => {
    const target = repo.getTarget(String(req.params.id));
    if (!target) {
      res.status(404).json({ success: false, error: "Target not found" });
      return;
    }
    const snapshots = repo.listSnapshots(target.id, 20);
    res.json({ success: true, data: { ...target, snapshots } });
  });

  app.delete("/api/v1/targets/:id", requireApiKey, (req, res) => {
    const deleted = repo.deleteTarget(String(req.params.id));
    if (!deleted) {
      res.status(404).json({ success: false, error: "Target not found" });
      return;
    }
    res.status(204).send();
  });

  app.post("/api/v1/tx/build-extend", requireApiKey, (req, res, next) => {
    const parsed = buildExtendSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: "Invalid build-extend payload",
        details: parsed.error.issues,
      });
      return;
    }
    try {
      const built = buildExtendFootprintTx(parsed.data);
      const action = repo.recordAction({
        network: parsed.data.network,
        kind: "extend",
        status: "unsigned_built",
        keyCount: built.keyCount,
        targetIds: [],
        feeStroops: built.estimatedFeeStroops,
      });
      res.json({ success: true, data: { ...built, actionId: action.id } });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/tx/build-restore", requireApiKey, (req, res, next) => {
    const parsed = buildRestoreSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: "Invalid build-restore payload",
        details: parsed.error.issues,
      });
      return;
    }
    try {
      const built = buildRestoreFootprintTx(parsed.data);
      const action = repo.recordAction({
        network: parsed.data.network,
        kind: "restore",
        status: "unsigned_built",
        keyCount: built.keyCount,
        targetIds: [],
        feeStroops: built.estimatedFeeStroops,
      });
      res.json({ success: true, data: { ...built, actionId: action.id } });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/actions", (req, res) => {
    const limitRaw = req.query.limit ? Number(req.query.limit) : 50;
    const limit =
      Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.floor(limitRaw)) : 50;
    res.json({ success: true, data: repo.listActions(limit) });
  });

  app.get("/api/v1/spend", (_req, res) => {
    const dailyCapStroops = Math.floor(config.DAILY_XLM_SPEND_CAP * 10_000_000);
    const utcDate = new Date().toISOString().slice(0, 10);
    const networks = ["testnet", "mainnet", "futurenet"] as const;
    const byNetwork = Object.fromEntries(
      networks.map((net) => {
        const spentStroops = repo.getDailySpendStroops(net, utcDate);
        return [
          net,
          {
            spentStroops,
            dailyCapStroops,
            remainingStroops: Math.max(0, dailyCapStroops - spentStroops),
          },
        ];
      }),
    );
    res.json({
      success: true,
      data: {
        utcDate,
        autoSignEnabled: config.AUTO_SIGN_ENABLED,
        dryRun: config.DRY_RUN,
        dailyXlmSpendCap: config.DAILY_XLM_SPEND_CAP,
        maxFeeStroopsPerTx: config.MAX_FEE_STROOPS_PER_TX,
        networks: byNetwork,
      },
    });
  });

  // Notification channels & alert DLQ
  app.get("/api/v1/channels", (_req, res) => {
    const channels = repo.listChannels().map((ch) => ({
      ...ch,
      config: redactChannelConfig(ch.config),
    }));
    res.json({ success: true, data: channels });
  });

  app.post("/api/v1/channels", requireApiKey, (req, res, next) => {
    const parsed = createChannelSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: "Invalid channel payload",
        details: parsed.error.issues,
      });
      return;
    }
    try {
      const channel = repo.createChannel(parsed.data);
      res.status(201).json({
        success: true,
        data: { ...channel, config: redactChannelConfig(channel.config) },
      });
    } catch (err) {
      next(err);
    }
  });

  app.delete("/api/v1/channels/:id", requireApiKey, (req, res) => {
    const deleted = repo.deleteChannel(String(req.params.id));
    if (!deleted) {
      res.status(404).json({ success: false, error: "Channel not found" });
      return;
    }
    res.status(204).send();
  });

  app.post("/api/v1/channels/:id/test", requireApiKey, async (req, res, next) => {
    const channel = repo.getChannel(String(req.params.id));
    if (!channel) {
      res.status(404).json({ success: false, error: "Channel not found" });
      return;
    }
    try {
      repo.enqueueAlert({
        channelId: channel.id,
        dedupKey: `test:${channel.id}:${Date.now()}`,
        maxRetries: 1,
        cooldownSeconds: 0,
        payload: {
          id: crypto.randomUUID(),
          severity: "info",
          network: "testnet",
          targetId: "synthetic-test",
          contractId: null,
          status: "ok",
          ledgersRemaining: 1000,
          estimatedExpiresAt: new Date(Date.now() + 5_500_000).toISOString(),
          message: `Test alert from stellar-ttl-autopilot for channel "${channel.name}"`,
          occurredAt: new Date().toISOString(),
        },
      });
      const summary = await activeDispatcher.flushDue(10);
      res.json({ success: true, data: summary });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/alerts/dlq", (_req, res) => {
    res.json({ success: true, data: repo.listDeadLetterAlerts(50) });
  });

  app.post("/api/v1/alerts/dlq/:id/retry", requireApiKey, (req, res) => {
    const entry = repo.retryDeadLetterAlert(String(req.params.id));
    if (!entry) {
      res.status(404).json({ success: false, error: "Dead-letter alert not found" });
      return;
    }
    res.json({ success: true, data: entry });
  });

  // Error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : "Internal server error";
    if (message.includes("UNIQUE constraint failed")) {
      res.status(409).json({ success: false, error: "Resource already exists" });
      return;
    }
    logger.error({ err }, "Unhandled API error");
    res.status(500).json({ success: false, error: "Internal server error" });
  });

  return app;
}
