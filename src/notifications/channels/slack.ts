import type { AlertEvent, Notifier } from "../types";

export interface SlackNotifierConfig {
  webhookUrl: string;
  timeoutMs?: number;
}

/**
 * Sends formatted TTL alerts to Slack or Discord incoming webhooks.
 */
export class SlackNotifier implements Notifier {
  readonly channel = "slack" as const;

  constructor(private readonly config: SlackNotifierConfig) {}

  async send(event: AlertEvent): Promise<void> {
    const text = [
      `*[${event.severity.toUpperCase()}] Soroban TTL Alert (${event.network})*`,
      event.message,
      `Status: \`${event.status}\` | Remaining ledgers: \`${event.ledgersRemaining ?? "unknown"}\``,
      event.contractId ? `Contract: \`${event.contractId}\`` : null,
      event.estimatedExpiresAt ? `Est. expiry: ${event.estimatedExpiresAt}` : null,
    ]
      .filter(Boolean)
      .join("\n");

    const res = await fetch(this.config.webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, content: text }),
      signal: AbortSignal.timeout(this.config.timeoutMs ?? 10_000),
    });

    if (!res.ok) {
      throw new Error(`Slack/Discord webhook failed with HTTP ${res.status}`);
    }
  }
}
