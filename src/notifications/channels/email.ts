import type { AlertEvent, Notifier } from "../types";

export interface EmailMessage {
  from: string;
  to: string[];
  subject: string;
  text: string;
}

export interface EmailTransport {
  sendMail(message: EmailMessage): Promise<void>;
}

export interface EmailNotifierConfig {
  from: string;
  to: string[];
  transport: EmailTransport;
}

export class EmailNotifier implements Notifier {
  readonly channel = "email" as const;

  constructor(private readonly config: EmailNotifierConfig) {}

  async send(event: AlertEvent): Promise<void> {
    const subject = `[${event.severity.toUpperCase()}] Soroban TTL Alert (${event.network}): ${event.status}`;
    const text = [
      event.message,
      "",
      `Target ID: ${event.targetId}`,
      `Network: ${event.network}`,
      `Status: ${event.status}`,
      `Remaining ledgers: ${event.ledgersRemaining ?? "unknown"}`,
      event.contractId ? `Contract ID: ${event.contractId}` : null,
      event.estimatedExpiresAt ? `Estimated expiry: ${event.estimatedExpiresAt}` : null,
      `Occurred at: ${event.occurredAt}`,
    ]
      .filter((line) => line !== null)
      .join("\n");

    await this.config.transport.sendMail({
      from: this.config.from,
      to: this.config.to,
      subject,
      text,
    });
  }
}
