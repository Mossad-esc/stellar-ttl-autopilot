import type { AlertEvent, Notifier } from "../types";

export interface PagerDutyNotifierConfig {
  routingKey: string;
  eventsUrl?: string;
  timeoutMs?: number;
}

const DEFAULT_PD_EVENTS_URL = "https://events.pagerduty.com/v2/enqueue";

export class PagerDutyNotifier implements Notifier {
  readonly channel = "pagerduty" as const;

  constructor(private readonly config: PagerDutyNotifierConfig) {}

  async send(event: AlertEvent): Promise<void> {
    const pdSeverity =
      event.severity === "critical" ? "critical" : event.severity === "warn" ? "warning" : "info";

    const payload = {
      routing_key: this.config.routingKey,
      event_action: "trigger",
      dedup_key: `ttl-${event.network}-${event.targetId}-${event.status}`,
      payload: {
        summary: event.message,
        severity: pdSeverity,
        source: "stellar-ttl-autopilot",
        timestamp: event.occurredAt,
        custom_details: {
          network: event.network,
          targetId: event.targetId,
          contractId: event.contractId,
          status: event.status,
          ledgersRemaining: event.ledgersRemaining,
          estimatedExpiresAt: event.estimatedExpiresAt,
        },
      },
    };

    const res = await fetch(this.config.eventsUrl ?? DEFAULT_PD_EVENTS_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.config.timeoutMs ?? 10_000),
    });

    if (!res.ok) {
      throw new Error(`PagerDuty Events API failed with HTTP ${res.status}`);
    }
  }
}
