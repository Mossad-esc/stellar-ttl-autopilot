import type { AlertDispatcher } from "../notifications/dispatcher";
import { logger } from "../utils/logger";

export interface OutboxWorkerOptions {
  intervalMs?: number;
  batchSize?: number;
}

/**
 * Periodically flushes due alerts from the SQLite outbox queue.
 */
export class OutboxWorker {
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private inFlightPromise: Promise<void> | null = null;
  private readonly intervalMs: number;
  private readonly batchSize: number;

  constructor(
    private readonly dispatcher: AlertDispatcher,
    options: OutboxWorkerOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? 15_000;
    this.batchSize = options.batchSize ?? 50;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async drain(): Promise<void> {
    this.stop();
    if (this.inFlightPromise) {
      await this.inFlightPromise;
    }
  }

  async tick(): Promise<void> {
    if (this.inFlight) return;
    this.inFlight = true;
    const run = (async () => {
      try {
        const summary = await this.dispatcher.flushDue(this.batchSize);
        if (summary.attempted > 0) {
          logger.info(summary, "Flushed alert outbox");
        }
      } catch (err) {
        logger.error({ err }, "Alert outbox flush failed");
      } finally {
        this.inFlight = false;
        this.inFlightPromise = null;
      }
    })();
    this.inFlightPromise = run;
    await run;
  }
}
