import crypto from "node:crypto";
import cors from "cors";
import express, { type NextFunction, type Request, type Response } from "express";
import helmet from "helmet";
import pinoHttp from "pino-http";
import client from "prom-client";
import { z } from "zod";
import type { EnvConfig } from "../config/env";
import { rpc, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { NETWORK_PASSPHRASES } from "../config/networks";
import type { AutopilotRepository, WatchTarget } from "../db/types";
import type { FootprintEngineAdapter } from "../integrations/footprintEngine";
import {
  buildContractCodeKeyXdr,
  buildContractInstanceKeyXdr,
  isValidContractId,
  isValidLedgerKeyXdr,
  isValidWasmHashHex,
  resolveContractWasmKeyXdr,
} from "../rpc/keyResolver";
import type { RpcPool } from "../rpc/pool";
import {
  buildExtendFootprintTx,
  buildRestoreFootprintTx,
  simulateAndAssembleTx,
} from "../tx/builder";
import { AlertDispatcher } from "../notifications/dispatcher";
import { logger } from "../utils/logger";
import { TtlPoller } from "../worker/poller";

const networkSchema = z.enum(["testnet", "mainnet", "futurenet"]);
const statusSchema = z.enum(["unknown", "ok", "warn", "critical", "archived", "expired_temporary"]);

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
    includeWasmCode: z.boolean().optional().default(false),
  }),
  z
    .object({
      network: networkSchema,
      kind: z.literal("contract_code"),
      contractId: z
        .string()
        .refine(isValidContractId, { message: "Invalid Soroban contract ID" })
        .optional(),
      keyXdr: z
        .string()
        .refine(isValidLedgerKeyXdr, { message: "Invalid base64 LedgerKey XDR" })
        .optional(),
      wasmHash: z
        .string()
        .refine(isValidWasmHashHex, { message: "wasmHash must be a 64-character hex string" })
        .optional(),
      label: z.string().trim().max(120).optional(),
      policyId: z.string().uuid().optional(),
    })
    .refine((t) => Boolean(t.keyXdr || t.wasmHash), {
      message: "Either keyXdr or wasmHash is required for contract_code targets",
      path: ["keyXdr"],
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

const importFootprintSchema = z
  .object({
    network: networkSchema,
    txXdr: z.string().min(1),
    policyId: z.string().uuid().optional(),
    labelPrefix: z.string().trim().max(80).optional(),
    includeReadOnly: z.boolean().optional().default(true),
    includeReadWrite: z.boolean().optional().default(true),
  })
  .strict();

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
    simulate: z.boolean().optional().default(false),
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
    simulate: z.boolean().optional().default(false),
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
  footprintEngine?: FootprintEngineAdapter;
}

function isUniqueConstraintError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const record = err as { message?: unknown; code?: unknown };
  if (typeof record.message === "string" && record.message.includes("UNIQUE constraint failed")) {
    return true;
  }
  return record.code === "23505" || record.code === "SQLITE_CONSTRAINT_UNIQUE";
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
  footprintEngine,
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

  const dlqGauge = new client.Gauge({
    name: "ttl_autopilot_alerts_dlq_total",
    help: "Number of dead-lettered alerts awaiting retry",
    registers: [registry],
  });

  const pendingAlertsGauge = new client.Gauge({
    name: "ttl_autopilot_alerts_pending_total",
    help: "Number of due pending alerts in outbox",
    registers: [registry],
  });

  const dailySpendGauge = new client.Gauge({
    name: "ttl_autopilot_daily_spend_stroops",
    help: "UTC daily fee spend in stroops per network",
    labelNames: ["network"] as const,
    registers: [registry],
  });

  const actionsGauge = new client.Gauge({
    name: "ttl_autopilot_actions_recent_total",
    help: "Count of recent extend/restore actions by network, kind, and status",
    labelNames: ["network", "kind", "status"] as const,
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

  const rateBuckets = new Map<string, { count: number; resetAtMs: number }>();
  const rateLimitMutating = (req: Request, res: Response, next: NextFunction): void => {
    if (
      config.RATE_LIMIT_MAX_REQUESTS <= 0 ||
      req.method === "GET" ||
      req.method === "HEAD" ||
      req.method === "OPTIONS"
    ) {
      next();
      return;
    }
    const clientKey = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    const existing = rateBuckets.get(clientKey);
    if (!existing || existing.resetAtMs <= now) {
      rateBuckets.set(clientKey, { count: 1, resetAtMs: now + config.RATE_LIMIT_WINDOW_MS });
      next();
      return;
    }
    existing.count += 1;
    if (existing.count > config.RATE_LIMIT_MAX_REQUESTS) {
      const retryAfterSec = Math.max(1, Math.ceil((existing.resetAtMs - now) / 1000));
      res.set("Retry-After", String(retryAfterSec));
      res.status(429).json({ success: false, error: "Too many requests" });
      return;
    }
    next();
  };
  app.use("/api/v1", rateLimitMutating);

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

  app.get("/api/v1/health/ready", async (_req, res) => {
    try {
      const dbOk = await repo.ping();
      res.status(dbOk ? 200 : 503).json({
        status: dbOk ? "ready" : "degraded",
        checks: { database: dbOk ? "ok" : "error" },
        timestamp: new Date().toISOString(),
      });
    } catch {
      res.status(503).json({
        status: "degraded",
        checks: { database: "error" },
        timestamp: new Date().toISOString(),
      });
    }
  });

  app.get("/metrics", async (_req, res, next) => {
    try {
      targetsGauge.reset();
      ledgersRemainingGauge.reset();
      const targets = await repo.listTargets();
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

      const [dlqAlerts, dueAlerts, recentActions] = await Promise.all([
        repo.listDeadLetterAlerts(200),
        repo.listDueAlerts(200),
        repo.listActions(200),
      ]);
      dlqGauge.set(dlqAlerts.length);
      pendingAlertsGauge.set(dueAlerts.length);

      dailySpendGauge.reset();
      for (const network of ["testnet", "mainnet", "futurenet"] as const) {
        dailySpendGauge.set({ network }, await repo.getDailySpendStroops(network));
      }

      actionsGauge.reset();
      const actionCounts = new Map<string, number>();
      for (const action of recentActions) {
        const key = `${action.network}:${action.kind}:${action.status}`;
        actionCounts.set(key, (actionCounts.get(key) ?? 0) + 1);
      }
      for (const [key, count] of actionCounts) {
        const [network = "unknown", kind = "unknown", status = "unknown"] = key.split(":");
        actionsGauge.set({ network, kind, status }, count);
      }

      res.set("Content-Type", registry.contentType);
      res.send(await registry.metrics());
    } catch (err) {
      next(err);
    }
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
  app.get("/api/v1/policies", async (_req, res, next) => {
    try {
      res.json({ success: true, data: await repo.listPolicies() });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/policies", requireApiKey, async (req, res, next) => {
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
      const policy = await repo.createPolicy(parsed.data);
      res.status(201).json({ success: true, data: policy });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/policies/:id", async (req, res, next) => {
    try {
      const policy = await repo.getPolicy(String(req.params.id));
      if (!policy) {
        res.status(404).json({ success: false, error: "Policy not found" });
        return;
      }
      res.json({ success: true, data: policy });
    } catch (err) {
      next(err);
    }
  });

  app.patch("/api/v1/policies/:id", requireApiKey, async (req, res, next) => {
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
      const updated = await repo.updatePolicy(String(req.params.id), parsed.data);
      if (!updated) {
        res.status(404).json({ success: false, error: "Policy not found" });
        return;
      }
      res.json({ success: true, data: updated });
    } catch (err) {
      next(err);
    }
  });

  app.delete("/api/v1/policies/:id", requireApiKey, async (req, res, next) => {
    try {
      const deleted = await repo.deletePolicy(String(req.params.id));
      if (!deleted) {
        res.status(404).json({ success: false, error: "Policy not found" });
        return;
      }
      res.status(204).send();
    } catch (err) {
      next(err);
    }
  });

  // Watchlist Targets
  app.get("/api/v1/targets", async (req, res, next) => {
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

    try {
      const targets = await repo.listTargets({
        network: netResult?.data,
        status: statusResult?.data,
        policyId,
      });
      res.json({ success: true, data: targets });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/targets", requireApiKey, async (req, res, next) => {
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
    try {
      if (input.policyId && !(await repo.getPolicy(input.policyId))) {
        res.status(404).json({ success: false, error: "Referenced policy not found" });
        return;
      }
      let keyXdr: string;
      let source: WatchTarget["source"] = "manual";
      if (input.kind === "contract_instance") {
        keyXdr = buildContractInstanceKeyXdr(input.contractId);
        source = "auto_resolved";
      } else if (input.kind === "contract_code") {
        if (input.keyXdr) {
          keyXdr = input.keyXdr;
        } else if (input.wasmHash) {
          keyXdr = buildContractCodeKeyXdr(input.wasmHash);
          source = "auto_resolved";
        } else {
          res.status(400).json({ success: false, error: "keyXdr or wasmHash is required" });
          return;
        }
      } else {
        keyXdr = input.keyXdr;
      }

      const target = await repo.createTarget({
        network: input.network,
        kind: input.kind,
        contractId: input.contractId ?? null,
        keyXdr,
        label: input.label ?? null,
        policyId: input.policyId ?? null,
        source,
      });

      const relatedTargets: WatchTarget[] = [];
      if (input.kind === "contract_instance" && input.includeWasmCode) {
        try {
          const resolved = await resolveContractWasmKeyXdr(
            rpcPool,
            input.network,
            input.contractId,
          );
          if (resolved) {
            try {
              const codeTarget = await repo.createTarget({
                network: input.network,
                kind: "contract_code",
                contractId: input.contractId,
                keyXdr: resolved.keyXdr,
                label: input.label ? `${input.label}:wasm` : null,
                policyId: input.policyId ?? null,
                source: "auto_resolved",
              });
              relatedTargets.push(codeTarget);
            } catch (err) {
              if (!isUniqueConstraintError(err)) throw err;
            }
          }
        } catch (err) {
          logger.warn(
            { err, contractId: input.contractId, network: input.network },
            "Failed to auto-discover Wasm code key for contract",
          );
        }
      }

      res.status(201).json({
        success: true,
        data: target,
        ...(relatedTargets.length > 0 ? { relatedTargets } : {}),
      });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/targets/import-footprint", requireApiKey, async (req, res, next) => {
    const parsed = importFootprintSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        success: false,
        error: "Invalid import-footprint payload",
        details: parsed.error.issues,
      });
      return;
    }
    const { network, txXdr, policyId, labelPrefix, includeReadOnly, includeReadWrite } =
      parsed.data;

    try {
      if (policyId && !(await repo.getPolicy(policyId))) {
        res.status(404).json({ success: false, error: "Referenced policy not found" });
        return;
      }

      let readOnly: string[] = [];
      let readWrite: string[] = [];

      if (footprintEngine) {
        const fp = await footprintEngine.extractFootprintFromTx(txXdr, network);
        readOnly = fp.readOnly;
        readWrite = fp.readWrite;
      } else {
        const tx = TransactionBuilder.fromXDR(txXdr, NETWORK_PASSPHRASES[network]);
        const simResult = await rpcPool.execute(network, (server) =>
          server.simulateTransaction(tx),
        );
        if (rpc.Api.isSimulationError(simResult)) {
          res.status(422).json({
            success: false,
            error: `Transaction simulation failed: ${simResult.error}`,
          });
          return;
        }
        const td = simResult.transactionData;
        readOnly = (td?.getReadOnly() ?? []).map((k) => k.toXDR("base64"));
        readWrite = (td?.getReadWrite() ?? []).map((k) => k.toXDR("base64"));
      }

      const uniqueKeys = Array.from(
        new Set([...(includeReadOnly ? readOnly : []), ...(includeReadWrite ? readWrite : [])]),
      );

      const imported: WatchTarget[] = [];
      let skipped = 0;

      for (const [idx, keyXdr] of uniqueKeys.entries()) {
        const parsedKey = xdr.LedgerKey.fromXDR(keyXdr, "base64");
        const kind = parsedKey.type === "contractCode" ? "contract_code" : "ledger_key";
        try {
          const created = await repo.createTarget({
            network,
            kind,
            keyXdr,
            label: labelPrefix ? `${labelPrefix}:${idx + 1}` : null,
            policyId: policyId ?? null,
            source: "tx_import",
          });
          imported.push(created);
        } catch (err) {
          if (isUniqueConstraintError(err)) {
            skipped += 1;
          } else {
            throw err;
          }
        }
      }

      res.status(201).json({ success: true, data: { imported, skipped } });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/targets/:id", async (req, res, next) => {
    try {
      const target = await repo.getTarget(String(req.params.id));
      if (!target) {
        res.status(404).json({ success: false, error: "Target not found" });
        return;
      }
      const snapshots = await repo.listSnapshots(target.id, 20);
      res.json({ success: true, data: { ...target, snapshots } });
    } catch (err) {
      next(err);
    }
  });

  app.delete("/api/v1/targets/:id", requireApiKey, async (req, res, next) => {
    try {
      const deleted = await repo.deleteTarget(String(req.params.id));
      if (!deleted) {
        res.status(404).json({ success: false, error: "Target not found" });
        return;
      }
      res.status(204).send();
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/tx/build-extend", requireApiKey, async (req, res, next) => {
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
      let built = buildExtendFootprintTx(parsed.data);
      let simulated = false;
      if (parsed.data.simulate) {
        try {
          const sim = await simulateAndAssembleTx(rpcPool, parsed.data.network, built.txXdr);
          built = {
            ...built,
            txXdr: sim.txXdr,
            estimatedFeeStroops: sim.estimatedFeeStroops,
          };
          simulated = true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Simulation failed";
          res.status(422).json({ success: false, error: msg });
          return;
        }
      }
      const action = await repo.recordAction({
        network: parsed.data.network,
        kind: "extend",
        status: "unsigned_built",
        keyCount: built.keyCount,
        targetIds: [],
        feeStroops: built.estimatedFeeStroops,
      });
      res.json({ success: true, data: { ...built, simulated, actionId: action.id } });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/tx/build-restore", requireApiKey, async (req, res, next) => {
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
      let built = buildRestoreFootprintTx(parsed.data);
      let simulated = false;
      if (parsed.data.simulate) {
        try {
          const sim = await simulateAndAssembleTx(rpcPool, parsed.data.network, built.txXdr);
          built = {
            ...built,
            txXdr: sim.txXdr,
            estimatedFeeStroops: sim.estimatedFeeStroops,
          };
          simulated = true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : "Simulation failed";
          res.status(422).json({ success: false, error: msg });
          return;
        }
      }
      const action = await repo.recordAction({
        network: parsed.data.network,
        kind: "restore",
        status: "unsigned_built",
        keyCount: built.keyCount,
        targetIds: [],
        feeStroops: built.estimatedFeeStroops,
      });
      res.json({ success: true, data: { ...built, simulated, actionId: action.id } });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/actions", async (req, res, next) => {
    const limitRaw = req.query.limit ? Number(req.query.limit) : 50;
    const limit =
      Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(200, Math.floor(limitRaw)) : 50;
    try {
      res.json({ success: true, data: await repo.listActions(limit) });
    } catch (err) {
      next(err);
    }
  });

  app.get("/api/v1/spend", async (_req, res, next) => {
    try {
      const dailyCapStroops = Math.floor(config.DAILY_XLM_SPEND_CAP * 10_000_000);
      const utcDate = new Date().toISOString().slice(0, 10);
      const networks = ["testnet", "mainnet", "futurenet"] as const;
      const entries = await Promise.all(
        networks.map(async (net) => {
          const spentStroops = await repo.getDailySpendStroops(net, utcDate);
          return [
            net,
            {
              spentStroops,
              dailyCapStroops,
              remainingStroops: Math.max(0, dailyCapStroops - spentStroops),
            },
          ] as const;
        }),
      );
      const byNetwork = Object.fromEntries(entries);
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
    } catch (err) {
      next(err);
    }
  });

  // Notification channels & alert DLQ
  app.get("/api/v1/channels", async (_req, res, next) => {
    try {
      const channels = (await repo.listChannels()).map((ch) => ({
        ...ch,
        config: redactChannelConfig(ch.config),
      }));
      res.json({ success: true, data: channels });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/channels", requireApiKey, async (req, res, next) => {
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
      const channel = await repo.createChannel(parsed.data);
      res.status(201).json({
        success: true,
        data: { ...channel, config: redactChannelConfig(channel.config) },
      });
    } catch (err) {
      next(err);
    }
  });

  app.delete("/api/v1/channels/:id", requireApiKey, async (req, res, next) => {
    try {
      const deleted = await repo.deleteChannel(String(req.params.id));
      if (!deleted) {
        res.status(404).json({ success: false, error: "Channel not found" });
        return;
      }
      res.status(204).send();
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/channels/:id/test", requireApiKey, async (req, res, next) => {
    try {
      const channel = await repo.getChannel(String(req.params.id));
      if (!channel) {
        res.status(404).json({ success: false, error: "Channel not found" });
        return;
      }
      await repo.enqueueAlert({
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

  app.get("/api/v1/alerts/dlq", async (_req, res, next) => {
    try {
      res.json({ success: true, data: await repo.listDeadLetterAlerts(50) });
    } catch (err) {
      next(err);
    }
  });

  app.post("/api/v1/alerts/dlq/:id/retry", requireApiKey, async (req, res, next) => {
    try {
      const entry = await repo.retryDeadLetterAlert(String(req.params.id));
      if (!entry) {
        res.status(404).json({ success: false, error: "Dead-letter alert not found" });
        return;
      }
      res.json({ success: true, data: entry });
    } catch (err) {
      next(err);
    }
  });

  // Error handler
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (isUniqueConstraintError(err)) {
      res.status(409).json({ success: false, error: "Resource already exists" });
      return;
    }
    logger.error({ err }, "Unhandled API error");
    res.status(500).json({ success: false, error: "Internal server error" });
  });

  return app;
}
