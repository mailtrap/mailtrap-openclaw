import type { Ledger } from "./ledger.js";
import { pollOnce } from "./poller.js";
import { MAX_ERROR_ATTEMPTS, TURN_BACKOFF_MS, type Processor } from "./processor.js";
import type { InboundApi, Logger } from "./types.js";

export interface RuntimeDeps {
  api: InboundApi;
  inboxId: number;
  ledger: Ledger;
  processor: Processor;
  pollIntervalMs: number;
  /** With a webhook secret stored, polling only reconciles this often. Default 10 minutes. */
  reconcileIntervalMs?: number;
  now?: () => number;
  log: Logger;
}

export const DEFAULT_RECONCILE_MS = 10 * 60 * 1000;

/** Per-account engine: owns the poll timer and runs ledger items one at a time. */
export class AccountRuntime {
  private running = false;
  private again = false;
  private stopped = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private current: Promise<void> = Promise.resolve();
  private lastPollAt: number | undefined;
  /** Ends a turn's wait for a queued follow-up, so `stop()` does not hang on it. */
  private abort = new AbortController();

  constructor(private d: RuntimeDeps) {}

  /** Starts polling until `signal` aborts. Resolves once the first pass has been scheduled. */
  async start(signal?: AbortSignal): Promise<void> {
    signal?.addEventListener("abort", () => void this.stop(), { once: true });
    await this.cycle();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.abort.abort();
    if (this.timer) clearTimeout(this.timer);
    await this.current;
  }

  /**
   * One timer tick. Without a webhook secret every tick polls.
   * With one, the first tick after start polls as the catch-up for mail that
   * arrived while the gateway was down, then polling only reconciles every
   * `reconcileIntervalMs`; webhook-delivered ids are drained on every tick.
   */
  async tick(): Promise<void> {
    const now = (this.d.now ?? Date.now)();
    let due = true;
    try {
      const hook = await this.d.ledger.getWebhook();
      due = !hook || this.lastPollAt === undefined || now - this.lastPollAt >= (this.d.reconcileIntervalMs ?? DEFAULT_RECONCILE_MS);
    } catch (err) {
      this.d.log.warn("mailtrap: could not read webhook state; polling", { error: String(err) });
    }
    if (due) {
      this.lastPollAt = now;
      try {
        await pollOnce(this.d.api, this.d.inboxId, this.d.ledger, "poll", this.d.log);
      } catch (err) {
        this.d.log.warn("mailtrap: poll failed", { error: String(err) });
      }
    }
    await this.drain();
  }

  private async cycle(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.tick();
    } catch (err) {
      // A store or network failure must not end polling: log it and try again next interval.
      this.d.log.error("mailtrap: poll cycle failed; will retry", { error: String(err) });
    } finally {
      if (!this.stopped) {
        this.timer = setTimeout(() => void this.cycle(), this.d.pollIntervalMs);
        this.timer.unref?.();
      }
    }
  }

  /**
   * Counts a throw from `process()`, so the item backs off and ends instead of being fetched again on
   * every drain. An item already `sending` is left to `reconcile`: changing its state could lose or
   * duplicate the reply.
   */
  private async recordItemError(id: string): Promise<void> {
    try {
      const item = await this.d.ledger.get(id);
      if (!item || (item.state !== "queued" && item.state !== "processing")) return;
      const errorAttempts = (item.errorAttempts ?? 0) + 1;
      await this.d.ledger.update(
        id,
        errorAttempts >= MAX_ERROR_ATTEMPTS
          ? { state: "failed", reason: "processing-error", errorAttempts }
          : { errorAttempts, retryAt: (this.d.now ?? Date.now)() + TURN_BACKOFF_MS * 2 ** (errorAttempts - 1) }
      );
    } catch (err) {
      this.d.log.error("mailtrap: could not record the item failure", { id, error: String(err) });
    }
  }

  /** Processes queued items serially; calls arriving meanwhile cause one more pass. */
  async drain(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.current;
    }
    this.running = true;
    this.current = (async () => {
      try {
        do {
          this.again = false;
          for (const item of await this.d.ledger.inStates("sending")) {
            if (this.stopped) return;
            try {
              await this.d.processor.reconcile(item.id);
            } catch (err) {
              this.d.log.error("mailtrap: recovery failed", { id: item.id, error: String(err) });
            }
          }
          const pending = await this.d.ledger.inStates("queued", "processing");
          for (const item of pending) {
            if (this.stopped) return;
            try {
              await this.d.processor.process(item.id, this.abort.signal);
            } catch (err) {
              this.d.log.error("mailtrap: item failed", { id: item.id, error: String(err) });
              await this.recordItemError(item.id);
            }
          }
        } while (this.again && !this.stopped);
      } catch (err) {
        this.d.log.error("mailtrap: could not read the ledger", { error: String(err) });
      } finally {
        this.running = false;
      }
    })();
    return this.current;
  }
}
