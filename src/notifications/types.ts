import type { StellarNetwork } from "../config/networks";
import type { TtlStatus } from "../db/types";

export interface AlertEvent {
  id: string;
  severity: "info" | "warn" | "critical";
  network: StellarNetwork;
  targetId: string;
  contractId: string | null;
  status: TtlStatus;
  ledgersRemaining: number | null;
  estimatedExpiresAt: string | null;
  message: string;
  occurredAt: string;
}

export interface Notifier {
  readonly channel: "webhook" | "slack" | "email" | "pagerduty";
  send(event: AlertEvent): Promise<void>;
}
