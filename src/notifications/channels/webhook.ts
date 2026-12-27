import crypto from "node:crypto";
import type { AlertEvent, Notifier } from "../types";

export interface WebhookNotifierConfig {
  url: string;
  secret?: string;
  timeoutMs?: number;
}

export function signWebhookPayload(payload: string, secret: string, timestamp: string): string {
  return crypto.createHmac("sha256", secret).update(`${timestamp}.${payload}`).digest("hex");
}

export class WebhookNotifier implements Notifier {
  readonly channel = "webhook" as const;

  constructor(private readonly config: WebhookNotifierConfig) {}

  async send(event: AlertEvent): Promise<void> {
    const body = JSON.stringify(event);
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "X-TTL-Event-Id": event.id,
      "X-TTL-Timestamp": timestamp,
    };
    if (this.config.secret) {
      headers["X-TTL-Signature"] =
        `sha256=${signWebhookPayload(body, this.config.secret, timestamp)}`;
    }

    const res = await fetch(this.config.url, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(this.config.timeoutMs ?? 10_000),
    });

    if (!res.ok) {
      throw new Error(`Webhook delivery failed with HTTP ${res.status}`);
    }
  }
}
