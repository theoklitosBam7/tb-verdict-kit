import { addAbortListener } from "node:events";
import { DecisionError } from "../errors.js";
import { DecisionProviderError } from "../http.js";

const TRANSIENT_HTTP_STATUS = new Set([429, 502, 503, 504]);
const BASE_DELAY_MS = 200;
const MAX_DELAY_MS = 2_000;
const MAX_RETRY_AFTER_MS = 30_000;

// Only failures that a later attempt can plausibly avoid are retried or sent to a fallback.
export function isTransient(error: unknown): boolean {
  if (!(error instanceof DecisionError)) return false;
  if (error.code === "transport" || error.code === "overload") return true;
  return (
    error.code === "http" &&
    error instanceof DecisionProviderError &&
    error.status !== undefined &&
    TRANSIENT_HTTP_STATUS.has(error.status)
  );
}

// Returns undefined when the provider asks for a longer wait than the router accepts.
export function retryDelayMs(retry: number, error: unknown, random: () => number) {
  const backoff = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** retry);
  const jittered = backoff * (0.5 + random() / 2);
  const retryAfter = error instanceof DecisionProviderError ? error.retryAfterMs : undefined;
  if (retryAfter === undefined) return jittered;
  if (retryAfter > MAX_RETRY_AFTER_MS) return undefined;
  return Math.max(jittered, retryAfter);
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  const cancelled = () => new DecisionError("cancelled", "Decision request was cancelled.");
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelled());
      return;
    }
    const listener =
      signal &&
      addAbortListener(signal, () => {
        clearTimeout(timer);
        reject(cancelled());
      });
    const timer = setTimeout(() => {
      listener?.[Symbol.dispose]();
      resolve();
    }, ms);
  });
}
