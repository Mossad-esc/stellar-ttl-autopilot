import request from "supertest";
import { createApp } from "../api/app";
import { loadEnv } from "../config/env";
import { SqliteRepository } from "../db/sqlite";
import { EmailNotifier } from "../notifications/channels/email";
import { PagerDutyNotifier } from "../notifications/channels/pagerduty";
import { SlackNotifier } from "../notifications/channels/slack";
import { signWebhookPayload, WebhookNotifier } from "../notifications/channels/webhook";
import { AlertDispatcher } from "../notifications/dispatcher";
import type { AlertEvent } from "../notifications/types";
import { RpcPool } from "../rpc/pool";
import { OutboxWorker } from "../worker/outbox";

const sampleEvent: AlertEvent = {
  id: "evt-1",
  severity: "critical",
  network: "testnet",
  targetId: "target-1",
  contractId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
  status: "critical",
  ledgersRemaining: 120,
  estimatedExpiresAt: "2026-12-27T13:00:00.000Z",
  message: "Contract instance expires soon",
  occurredAt: "2026-12-27T12:00:00.000Z",
};

describe("notification channels", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("signs webhook payloads with HMAC-SHA256", async () => {
    const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({ ok: true } as Response);
    const notifier = new WebhookNotifier({ url: "https://hooks.example/ttl", secret: "shh" });

    await notifier.send(sampleEvent);

    const call = fetchSpy.mock.calls[0];
    const headers = call?.[1]?.headers as Record<string, string>;
    const body = call?.[1]?.body as string;
    expect(headers["X-TTL-Event-Id"]).toBe("evt-1");
    expect(headers["X-TTL-Signature"]).toBe(
      `sha256=${signWebhookPayload(body, "shh", headers["X-TTL-Timestamp"] ?? "")}`,
    );
  });

  it("formats Slack/Discord and PagerDuty payloads", async () => {
    const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({ ok: true } as Response);

    await new SlackNotifier({ webhookUrl: "https://slack.example/hook" }).send(sampleEvent);
    expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://slack.example/hook");

    await new PagerDutyNotifier({ routingKey: "pd-key" }).send(sampleEvent);
    const pdBody = JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body));
    expect(pdBody.routing_key).toBe("pd-key");
    expect(pdBody.payload.severity).toBe("critical");
  });

  it("sends email via pluggable EmailTransport", async () => {
    const sendMail = jest.fn().mockResolvedValue(undefined);
    const notifier = new EmailNotifier({
      from: "alerts@example.com",
      to: ["ops@example.com"],
      transport: { sendMail },
    });

    await notifier.send(sampleEvent);
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(sendMail.mock.calls[0]?.[0].subject).toContain("[CRITICAL]");
  });
});

describe("AlertDispatcher, outbox dedup, DLQ, and API", () => {
  it("deduplicates within cooldown, retries then dead-letters failures, and supports DLQ retry", async () => {
    const repo = new SqliteRepository(":memory:");
    try {
      const ch = repo.createChannel({
        name: "ops-webhook",
        type: "webhook",
        config: { url: "https://hooks.example/ttl", secret: "top-secret" },
      });

      const failingNotifier = {
        channel: "webhook" as const,
        send: jest.fn().mockRejectedValue(new Error("downstream 503")),
      };

      const dispatcher = new AlertDispatcher(repo, {
        maxRetries: 2,
        baseBackoffMs: 0,
        customNotifiers: new Map([[ch.id, failingNotifier]]),
      });

      // Enqueue twice with cooldown -> second is deduplicated
      expect(await dispatcher.enqueueForAllChannels(sampleEvent, 3600)).toHaveLength(1);
      expect(await dispatcher.enqueueForAllChannels(sampleEvent, 3600)).toHaveLength(0);

      // Attempt 1 -> retry
      const r1 = await dispatcher.flushDue();
      expect(r1).toEqual({ attempted: 1, delivered: 0, retried: 1, deadLettered: 0 });

      // Attempt 2 -> dead_letter
      const r2 = await dispatcher.flushDue();
      expect(r2).toEqual({ attempted: 1, delivered: 0, retried: 0, deadLettered: 1 });

      const config = loadEnv({ NODE_ENV: "test", SQLITE_PATH: ":memory:" });
      const rpcPool = new RpcPool({
        testnet: ["https://soroban-testnet.stellar.org"],
        mainnet: ["https://soroban.stellar.org"],
        futurenet: ["https://rpc-futurenet.stellar.org"],
      });
      const app = createApp({ config, repo, rpcPool, dispatcher });

      // Secrets redacted on GET
      const chRes = await request(app).get("/api/v1/channels");
      expect(chRes.status).toBe(200);
      expect(chRes.body.data[0].config.secret).toBe("[REDACTED]");

      // DLQ lists dead-lettered alert and allows manual retry
      const dlqRes = await request(app).get("/api/v1/alerts/dlq");
      expect(dlqRes.status).toBe(200);
      expect(dlqRes.body.data).toHaveLength(1);
      const alertId = dlqRes.body.data[0].id as string;

      const retryRes = await request(app).post(`/api/v1/alerts/dlq/${alertId}/retry`);
      expect(retryRes.status).toBe(200);
      expect(retryRes.body.data.status).toBe("pending");
      expect(retryRes.body.data.attempts).toBe(0);

      // OutboxWorker ticks and drains cleanly
      const worker = new OutboxWorker(dispatcher, { intervalMs: 60_000, batchSize: 10 });
      worker.start();
      await worker.tick();
      await worker.drain();
    } finally {
      repo.close();
    }
  });
});
