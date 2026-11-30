import assert from "node:assert/strict";
import test from "node:test";
import { createDecisionCache } from "../src/cache.js";
import { readProviderConfig } from "../src/config.js";
import { DecisionProviderError } from "../src/http.js";
import { createProviderRegistry } from "../src/providers/index.js";
import type { DecisionProvider, DecisionQuestions, DecisionRequest } from "../src/types.js";

const questions: DecisionQuestions = {
  route: { type: "choice", instructions: "Pick one.", criteria: { a: null, b: null } },
  risky: { type: "noul", instructions: "Is it risky?" },
};

function setup(
  cacheConfig: { ttlMs: number; maxEntries: number; maxBytes?: number },
  fallback = false,
) {
  const calls: DecisionRequest[] = [];
  const pending: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];
  let deferred = false;
  let fail = false;
  const provider: DecisionProvider = {
    id: "ollama",
    description: "fixture",
    available: async () => ({ ok: true }),
    async decide(request) {
      calls.push(request);
      if (deferred) {
        await new Promise<void>((resolve, reject) => {
          pending.push({ resolve, reject });
          request.context?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        });
      }
      if (fail) throw new Error("upstream failure");
      if (fallback && request.model === "small") {
        throw new DecisionProviderError("http", "busy", "ollama", 503);
      }
      return {
        provider: "ollama",
        model: request.model,
        answers: {
          route: { type: "choice", choice: "a" },
          risky: { type: "noul", noul: 0.2 },
          ...(request.state === "echo credential"
            ? { fixture: { type: "choice" as const, choice: "Bearer sample-fixture" } }
            : {}),
        },
      };
    },
  };
  const registry = {
    ...createProviderRegistry({
      OLLAMA_DECISION_MODEL: "small",
      OLLAMA_ALLOWED_MODELS: "small,large",
      DECISION_FALLBACK: fallback ? "ollama:large" : undefined,
    }),
    getProvider: () => provider,
  };
  let time = 1_000;
  const cache = createDecisionCache({ maxBytes: 1_048_576, ...cacheConfig }, () => time);
  const run = (request: Partial<DecisionRequest> = {}, scope?: string) =>
    cache.decide({ state: { task: "x", n: 1 }, questions, ...request }, registry, scope);
  return {
    calls,
    pending,
    run,
    advance: (ms: number) => (time += ms),
    setDeferred: (value: boolean) => (deferred = value),
    setFail: (value: boolean) => (fail = value),
  };
}

void test("identical eligible requests share one inference and changed inputs miss", async () => {
  const { calls, run } = setup({ ttlMs: 60_000, maxEntries: 16 });
  assert.equal((await run()).cache, "miss");
  // The same state with another key order and an explicit default model is identical.
  const hit = await run({ state: { n: 1, task: "x" }, model: "small" });
  assert.equal(hit.cache, "hit");
  assert.equal(hit.result.answers.route.type, "choice");
  assert.equal(calls.length, 1);

  const reordered = { risky: questions.risky, route: questions.route };
  for (const change of [
    () => run({ model: "large" }),
    () => run({ state: { task: "x", n: 2 } }),
    () => run({ questions: reordered }),
    () => run({}, "engineering.task-route@1"),
  ]) {
    assert.equal((await change()).cache, "miss");
  }
  assert.equal(calls.length, 5);
});

void test("an explicitly selected model cannot join a fallback-eligible flight", async () => {
  const { calls, run } = setup({ ttlMs: 60_000, maxEntries: 16 }, true);
  const implicit = run();
  const explicit = run({ model: "small" });
  await assert.rejects(explicit, { code: "http" });
  assert.equal((await implicit).result.model, "large");
  assert.deepEqual(
    calls.map(({ model }) => model),
    ["small", "small", "large"],
  );
});

void test("entries expire after the TTL and the least recently used entry is evicted", async () => {
  const { calls, run, advance } = setup({ ttlMs: 1_000, maxEntries: 2 });
  await run({ state: "a" });
  advance(999);
  assert.equal((await run({ state: "a" })).cache, "hit");
  advance(1);
  assert.equal((await run({ state: "a" })).cache, "miss");

  await run({ state: "b" });
  assert.equal((await run({ state: "a" })).cache, "hit");
  await run({ state: "c" });
  assert.equal((await run({ state: "a" })).cache, "hit");
  assert.equal((await run({ state: "b" })).cache, "miss");
  assert.equal(calls.length, 5);
});

void test("a result larger than the memory limit is returned but not stored", async () => {
  const { calls, run } = setup({ ttlMs: 60_000, maxEntries: 16, maxBytes: 32 });
  assert.equal((await run()).cache, "miss");
  assert.equal((await run()).cache, "miss");
  assert.equal(calls.length, 2);
});

void test("errors are not cached", async () => {
  const { calls, run, setFail } = setup({ ttlMs: 60_000, maxEntries: 16 });
  setFail(true);
  await assert.rejects(run());
  setFail(false);
  assert.equal((await run()).cache, "miss");
  assert.equal((await run()).cache, "hit");
  assert.equal(calls.length, 2);
});

void test("concurrent duplicates share inference and one cancelled waiter does not cancel others", async () => {
  const { calls, pending, run, setDeferred } = setup({ ttlMs: 60_000, maxEntries: 16 });
  setDeferred(true);
  const first = new AbortController();
  const firstCall = run({ context: { signal: first.signal } });
  const secondCall = run();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 1);

  first.abort();
  await assert.rejects(firstCall, { code: "cancelled" });
  assert.equal(calls[0].context?.signal?.aborted, false);
  pending[0].resolve();
  assert.equal((await secondCall).cache, "shared");
  setDeferred(false);
  assert.equal((await run()).cache, "hit");
  assert.equal(calls.length, 1);
});

void test("the shared inference stops when every waiter cancels", async () => {
  const { calls, run, setDeferred } = setup({ ttlMs: 60_000, maxEntries: 16 });
  setDeferred(true);
  const controllers = [new AbortController(), new AbortController()];
  const waiters = controllers.map((controller) => run({ context: { signal: controller.signal } }));
  await new Promise((resolve) => setImmediate(resolve));
  for (const controller of controllers) controller.abort();
  for (const waiter of waiters) await assert.rejects(waiter, { code: "cancelled" });
  assert.equal(calls[0].context?.signal?.aborted, true);
  setDeferred(false);
  assert.equal((await run()).cache, "miss");
});

void test("disabled caching and requests with recognizable secrets bypass the cache", async () => {
  const disabled = setup({ ttlMs: 0, maxEntries: 16 });
  assert.equal((await disabled.run()).cache, "bypass");
  assert.equal((await disabled.run()).cache, "bypass");
  assert.equal(disabled.calls.length, 2);

  const enabled = setup({ ttlMs: 60_000, maxEntries: 16 });
  const secret = { state: { note: "deploy with password=hunter2" } };
  assert.equal((await enabled.run(secret)).cache, "bypass");
  assert.equal((await enabled.run(secret)).cache, "bypass");
  assert.equal(enabled.calls.length, 2);
});

void test("a warm entry does not return a result to a stopped caller", async () => {
  const { calls, run } = setup({ ttlMs: 60_000, maxEntries: 16 });
  await run();
  await assert.rejects(run({ context: { signal: AbortSignal.abort() } }), { code: "cancelled" });
  await assert.rejects(run({ context: { deadlineAt: performance.now() - 1 } }), {
    code: "timeout",
  });
  assert.equal(calls.length, 1);
});

void test("question credentials bypass caching and response credentials are not retained", async () => {
  const { calls, run } = setup({ ttlMs: 60_000, maxEntries: 16 });
  const credentials: DecisionQuestions = {
    secret_check: { type: "noul", instructions: "Bearer sample-fixture" },
  };
  assert.equal((await run({ questions: credentials })).cache, "bypass");
  assert.equal((await run({ state: "echo credential" })).cache, "miss");
  assert.equal((await run({ state: "echo credential" })).cache, "miss");
  assert.equal(calls.length, 3);
});

void test("cache settings are opt-in and bounded", () => {
  assert.deepEqual(readProviderConfig({}).cache, {
    ttlMs: 0,
    maxEntries: 256,
    maxBytes: 8_388_608,
  });
  assert.equal(readProviderConfig({ DECISION_CACHE_TTL_MS: "300000" }).cache.ttlMs, 300_000);
  for (const env of [
    { DECISION_CACHE_TTL_MS: "300001" },
    { DECISION_CACHE_TTL_MS: "-1" },
    { DECISION_CACHE_TTL_MS: "soon" },
    { DECISION_CACHE_MAX_ENTRIES: "0" },
    { DECISION_CACHE_MAX_ENTRIES: "10001" },
  ]) {
    assert.throws(() => readProviderConfig(env), { code: "configuration" }, JSON.stringify(env));
  }
});
