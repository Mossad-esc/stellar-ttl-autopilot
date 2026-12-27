import type { AlertOutboxEntry, AutopilotRepository, NotificationChannel } from "../db/types";
import { logger } from "../utils/logger";
import { PagerDutyNotifier } from "./channels/pagerduty";
import { SlackNotifier } from "./channels/slack";
import { WebhookNotifier } from "./channels/webhook";
import type { AlertEvent, Notifier } from "./types";

export interface DispatchSummary {
  attempted: number;
  delivered: number;
  retried: number;
  deadLettered: number;
}

export interface AlertDispatcherOptions {
  maxRetries?: number;
  baseBackoffMs?: number;
  customNotifiers?: Map<string, Notifier>;
}

function buildNotifier(channel: NotificationChannel): Notifier {
  switch (channel.type) {
    case "webhook":
      return new WebhookNotifier({
        url: String(channel.config.url ?? ""),
        secret: typeof channel.config.secret === "string" ? channel.config.secret : undefined,
      });
    case "slack":
      return new SlackNotifier({
        webhookUrl: String(channel.config.webhookUrl ?? ""),
      });
    case "pagerduty":
      return new PagerDutyNotifier({
        routingKey: String(channel.config.routingKey ?? ""),
        eventsUrl:
          typeof channel.config.eventsUrl === "string" ? channel.config.eventsUrl : undefined,
      });
    case "email":
      throw new Error(
        "Email channel requires a configured EmailTransport registered via customNotifiers",
      );
  }
}

export class AlertDispatcher {
  private readonly maxRetries: number;
  private readonly baseBackoffMs: number;
  private readonly customNotifiers: Map<string, Notifier>;

  constructor(
    private readonly repo: AutopilotRepository,
    options: AlertDispatcherOptions = {},
  ) {
    this.maxRetries = options.maxRetries ?? 3;
    this.baseBackoffMs = options.baseBackoffMs ?? 5_000;
    this.customNotifiers = options.customNotifiers ?? new Map();
  }

  enqueueForAllChannels(event: AlertEvent, cooldownSeconds = 3600): AlertOutboxEntry[] {
    const channels = this.repo.listChannels().filter((c) => c.enabled);
    const created: AlertOutboxEntry[] = [];
    for (const channel of channels) {
      const dedupKey = `${channel.id}:${event.network}:${event.targetId}:${event.status}`;
      const entry = this.repo.enqueueAlert({
        channelId: channel.id,
        dedupKey,
        payload: event,
        maxRetries: this.maxRetries,
        cooldownSeconds,
      });
      if (entry) created.push(entry);
    }
    return created;
  }

  async flushDue(limit = 50): Promise<DispatchSummary> {
    const summary: DispatchSummary = { attempted: 0, delivered: 0, retried: 0, deadLettered: 0 };
    const due = this.repo.listDueAlerts(limit);

    for (const item of due) {
      summary.attempted += 1;
      const channel = this.repo.getChannel(item.channelId);
      if (!channel) {
        this.repo.markAlertFailure(item.id, "Channel no longer exists", 0, true);
        summary.deadLettered += 1;
        continue;
      }

      try {
        const notifier = this.customNotifiers.get(channel.id) ?? buildNotifier(channel);
        await notifier.send(item.payload);
        this.repo.markAlertDelivered(item.id);
        summary.delivered += 1;
      } catch (err) {
        const message = err instanceof Error ? err.message : "Delivery failed";
        const nextAttempt = item.attempts + 1;
        const deadLetter = nextAttempt >= item.maxRetries;
        const backoffMs = this.baseBackoffMs * 2 ** item.attempts;
        this.repo.markAlertFailure(item.id, message, backoffMs, deadLetter);
        if (deadLetter) {
          summary.deadLettered += 1;
          logger.error({ alertId: item.id, channelId: channel.id, message }, "Alert dead-lettered");
        } else {
          summary.retried += 1;
        }
      }
    }

    return summary;
  }
}
