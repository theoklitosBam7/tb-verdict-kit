import { addAbortListener } from "node:events";
import { DecisionError } from "./errors.js";
import type { DecisionContext } from "./types.js";

export function decisionStopError(context: DecisionContext): DecisionError | undefined {
  if (context.signal?.aborted) {
    return new DecisionError("cancelled", "Decision request was cancelled.");
  }
  if (context.deadlineAt !== undefined && !(performance.now() < context.deadlineAt)) {
    return new DecisionError("timeout", "Decision request timed out.");
  }
}

type QueuedWork = { start(): void; discardIfStopped(): boolean };

export class ProviderQueue {
  private active = 0;
  private readonly waiting: QueuedWork[] = [];

  constructor(
    private readonly maxActive: number,
    private readonly maxQueued: number,
  ) {}

  run<T>(
    context: DecisionContext,
    work: (signal: AbortSignal) => Promise<T>,
    onFailure?: (error: unknown) => void,
  ): Promise<T> {
    if (this.waiting.length === this.maxQueued) {
      for (const job of this.waiting.slice()) job.discardIfStopped();
    }
    const stopped = decisionStopError(context);
    if (stopped) {
      onFailure?.(stopped);
      return Promise.reject(stopped);
    }
    if (this.active >= this.maxActive && this.waiting.length >= this.maxQueued) {
      const error = new DecisionError("overload", "Provider decision queue is full (overload).");
      onFailure?.(error);
      return Promise.reject(error);
    }

    return new Promise<T>((resolve, reject) => {
      let started = false;
      const controller = new AbortController();
      const cancel = () => stop(new DecisionError("cancelled", "Decision request was cancelled."));
      const timeout = () => stop(new DecisionError("timeout", "Decision request timed out."));
      const listener = context.signal && addAbortListener(context.signal, cancel);
      const timer =
        context.deadlineAt === undefined
          ? undefined
          : setTimeout(timeout, Math.max(1, Math.ceil(context.deadlineAt - performance.now())));

      function cleanup() {
        clearTimeout(timer);
        listener?.[Symbol.dispose]();
      }

      const fail = (error: unknown) => {
        reject(error);
        // Stop a failing batch before a freed slot can dispatch one of its queued items.
        onFailure?.(error);
      };

      const stop = (error: DecisionError) => {
        if (controller.signal.aborted) return;
        controller.abort(error);
        cleanup();
        if (!started) {
          const index = this.waiting.indexOf(job);
          if (index !== -1) this.waiting.splice(index, 1);
        }
        fail(error);
      };

      const discardIfStopped = () => {
        const error = decisionStopError(context);
        if (!error) return false;
        stop(error);
        return true;
      };

      const start = () => {
        if (discardIfStopped()) return;

        started = true;
        this.active++;
        void (async () => {
          try {
            const result = await work(controller.signal);
            const stopped = decisionStopError(context);
            if (stopped) stop(stopped);
            else resolve(result);
          } catch (error) {
            if (!controller.signal.aborted) fail(decisionStopError(context) ?? error);
          } finally {
            // A provider keeps its slot until it settles, even after cancellation.
            cleanup();
            this.active--;
            this.drain();
          }
        })();
      };

      const job = { start, discardIfStopped };
      if (this.active < this.maxActive) start();
      else this.waiting.push(job);
    });
  }

  private drain() {
    while (this.active < this.maxActive && this.waiting.length > 0) {
      this.waiting.shift()?.start();
    }
  }
}
