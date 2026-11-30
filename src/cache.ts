import { createHash } from "node:crypto";
import { addAbortListener } from "node:events";
import { decisionStopError } from "./concurrency.js";
import type { CacheConfig } from "./config.js";
import { routeDecision } from "./decision.js";
import { DecisionError } from "./errors.js";
import { containsRecognizedSecret } from "./policy/payload.js";
import type { ProviderRegistry } from "./providers/index.js";
import { planTargets, type RouteAttempt } from "./routing/router.js";
import type { DecisionContext, DecisionRequest, DecisionResponse, JsonValue } from "./types.js";

export type CacheStatus = "hit" | "miss" | "shared" | "bypass";
type Routed = { result: DecisionResponse; attempts: RouteAttempt[] };
export type CachedDecision = Routed & { cache: CacheStatus };

type Entry = { result: DecisionResponse; bytes: number; expiresAt: number };
type Flight = { promise: Promise<Routed>; controller: AbortController; waiters: number };

// Object key order in state carries no meaning; question order and array order can.
function canonicalState(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(canonicalState);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, canonicalState(value[key])]),
  );
}

function waitFor(flight: Flight, context: DecisionContext | undefined, release: () => void) {
  flight.waiters++;
  return new Promise<Routed>((resolve, reject) => {
    let done = false;
    const finish = (settle: () => void) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      listener?.[Symbol.dispose]();
      if (--flight.waiters === 0) release();
      settle();
    };
    const leave = (error: DecisionError) => finish(() => reject(error));
    const listener =
      context?.signal &&
      addAbortListener(context.signal, () =>
        leave(new DecisionError("cancelled", "Decision request was cancelled.")),
      );
    const timer =
      context?.deadlineAt === undefined
        ? undefined
        : setTimeout(
            () => leave(new DecisionError("timeout", "Decision request timed out.")),
            Math.max(1, Math.ceil(context.deadlineAt - performance.now())),
          );
    if (context?.signal?.aborted) {
      leave(new DecisionError("cancelled", "Decision request was cancelled."));
      return;
    }
    flight.promise.then(
      (routed) => finish(() => resolve(structuredClone(routed))),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

export function createDecisionCache(config: CacheConfig, now: () => number = Date.now) {
  const entries = new Map<string, Entry>();
  const flights = new Map<string, Flight>();
  let bytesUsed = 0;

  function remove(key: string) {
    const entry = entries.get(key);
    if (!entry) return;
    entries.delete(key);
    bytesUsed -= entry.bytes;
  }

  function store(key: string, result: DecisionResponse) {
    if (containsRecognizedSecret(result)) return;
    const bytes = Buffer.byteLength(JSON.stringify(result));
    if (bytes > config.maxBytes) return;
    remove(key);
    entries.set(key, { result, bytes, expiresAt: now() + config.ttlMs });
    bytesUsed += bytes;
    for (const oldest of entries.keys()) {
      if (entries.size <= config.maxEntries && bytesUsed <= config.maxBytes) break;
      remove(oldest);
    }
  }

  function cacheKey(request: DecisionRequest, registry: ProviderRegistry, scope?: string) {
    if (
      config.ttlMs === 0 ||
      containsRecognizedSecret(request.state) ||
      containsRecognizedSecret(request.questions)
    )
      return undefined;
    try {
      const targets = planTargets(registry, request.provider, request.model);
      const { provider, model } = targets[0];
      const material = [targets, scope ?? null, canonicalState(request.state)];
      const key = createHash("sha256")
        .update(JSON.stringify([...material, request.questions]))
        .digest("hex");
      return { key, provider, model };
    } catch {
      // Let the normal decision path report configuration errors.
      return undefined;
    }
  }

  return {
    async decide(
      request: DecisionRequest,
      registry: ProviderRegistry,
      scope?: string,
    ): Promise<CachedDecision> {
      const stopped = decisionStopError(request.context ?? {});
      if (stopped) throw stopped;
      const target = cacheKey(request, registry, scope);
      if (target === undefined) {
        return { ...(await routeDecision(request, registry)), cache: "bypass" };
      }
      const { key } = target;

      const entry = entries.get(key);
      if (entry && now() < entry.expiresAt) {
        entries.delete(key);
        entries.set(key, entry);
        return { result: structuredClone(entry.result), attempts: [], cache: "hit" };
      }
      remove(key);

      let flight = flights.get(key);
      const cache: CacheStatus = flight ? "shared" : "miss";
      if (!flight) {
        const controller = new AbortController();
        const promise = routeDecision(
          { ...request, context: { signal: controller.signal } },
          registry,
        ).then((routed) => {
          // A fallback answer belongs to another model, so it is not stored under this key.
          const last = routed.attempts.at(-1);
          if (last?.provider === target.provider && last.model === target.model) {
            store(key, routed.result);
          }
          return routed;
        });
        const created: Flight = { promise, controller, waiters: 0 };
        // A cancelled flight may reject after every waiter has left.
        promise
          .catch(() => undefined)
          .finally(() => {
            if (flights.get(key) === created) flights.delete(key);
          });
        flights.set(key, created);
        flight = created;
      }

      const current = flight;
      const release = () => {
        if (flights.get(key) === current) flights.delete(key);
        current.controller.abort();
      };
      return { ...(await waitFor(current, request.context, release)), cache };
    },
  };
}

export type DecisionCache = ReturnType<typeof createDecisionCache>;
