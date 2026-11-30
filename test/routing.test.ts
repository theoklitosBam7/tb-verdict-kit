import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { readProviderConfig } from "../src/config.js";
import { routeDecision } from "../src/decision.js";
import { DecisionError } from "../src/errors.js";
import { DecisionProviderError } from "../src/http.js";
import { createProviderRegistry } from "../src/providers/index.js";
import { sleep } from "../src/routing/retry.js";
import type {
  DecisionProvider,
  DecisionQuestions,
  DecisionRequest,
  ProviderStatus,
} from "../src/types.js";

const questions: DecisionQuestions = {
  route: { type: "choice", instructions: "Pick one.", criteria: { a: null, b: null } },
};
const local = { OLLAMA_DECISION_MODEL: "small", OLLAMA_ALLOWED_MODELS: "small,large" };

const busy = (retryAfterMs?: number) =>
  new DecisionProviderError("http", "busy", "ollama", retryAfterMs ? 429 : 503, retryAfterMs);
const unreachable = () => new DecisionProviderError("transport", "down", "ollama");

function setup(
  t: TestContext,
  env: NodeJS.ProcessEnv,
  script: Record<string, Error[]> = {},
  status: ProviderStatus = { ok: true },
) {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const calls: string[] = [];
  const delays: number[] = [];
  const fake = (id: string): DecisionProvider => ({
    id,
    description: "fixture",
    timeoutMs: 10_000,
    available: async () => status,
    async decide(request) {
      const key = `${id}:${request.model}`;
      calls.push(key);
      const failure = script[key]?.shift();
      if (failure) throw failure;
      return {
        provider: id,
        model: request.model,
        answers: { route: { type: "choice", choice: "a" } },
      };
    },
  });
  const providers = new Map([
    ["ollama", fake("ollama")],
    ["typesafe", fake("typesafe")],
  ]);
  const base = createProviderRegistry(env);
  const registry = {
    ...base,
    getProvider(id?: string) {
      const checked = base.getProvider(id);
      return providers.get(checked.id) ?? assert.fail("unknown fixture provider");
    },
  };
  const deps = {
    random: () => 1,
    sleep: async (ms: number) => {
      delays.push(ms);
      now += ms;
    },
  };
  const run = (request: Partial<DecisionRequest> = {}, routeDeps = deps) =>
    routeDecision({ state: "private-state", questions, ...request }, registry, routeDeps);
  return { calls, delays, run };
}

void test("fixed routing makes one attempt and returns the original error", async (t) => {
  const { calls, run } = setup(t, local, { "ollama:small": [busy()] });
  await assert.rejects(run(), { code: "http" });
  assert.deepEqual(calls, ["ollama:small"]);
});

void test("transient failures retry with bounded backoff and honor Retry-After", async (t) => {
  const { calls, delays, run } = setup(
    t,
    { ...local, DECISION_RETRY_ATTEMPTS: "3" },
    { "ollama:small": [unreachable(), busy(1_500)] },
  );
  const { result, attempts } = await run();
  assert.equal(result.model, "small");
  assert.deepEqual(delays, [200, 1_500]);
  assert.deepEqual(attempts, [
    { provider: "ollama", model: "small", outcome: "transport" },
    { provider: "ollama", model: "small", outcome: "http" },
    { provider: "ollama", model: "small", outcome: "ok" },
  ]);
  assert.equal(calls.length, 3);
  assert.doesNotMatch(JSON.stringify(attempts), /private-state/);
});

void test("non-transient errors are neither retried nor sent to a fallback", async (t) => {
  const failures = [
    new DecisionProviderError("http", "bad request", "ollama", 400),
    new DecisionProviderError("http", "denied", "ollama", 401),
    new DecisionError("invalid_response", "bad answer"),
    new DecisionError("cancelled", "cancelled"),
  ];
  const { calls, delays, run } = setup(
    t,
    { ...local, DECISION_RETRY_ATTEMPTS: "3", DECISION_FALLBACK: "ollama:large" },
    { "ollama:small": [...failures] },
  );
  for (const failure of failures) {
    await assert.rejects(run(), { code: failure.code });
  }
  assert.deepEqual(calls, Array(failures.length).fill("ollama:small"));
  assert.deepEqual(delays, []);
});

void test("fallback recovers through an allowed model and explicit overrides stay fixed", async (t) => {
  const { calls, run } = setup(
    t,
    { ...local, DECISION_RETRY_ATTEMPTS: "1", DECISION_FALLBACK: "ollama:large" },
    { "ollama:small": [busy(), busy(), busy(), busy(), busy(), busy()] },
  );
  const { result, attempts } = await run();
  assert.equal(result.model, "large");
  assert.deepEqual(
    attempts.map(({ model, outcome }) => `${model}:${outcome}`),
    ["small:http", "small:http", "large:ok"],
  );

  calls.length = 0;
  await assert.rejects(run({ model: "small" }), { code: "http" });
  await assert.rejects(run({ provider: "ollama" }), { code: "http" });
  assert.deepEqual(calls, Array(4).fill("ollama:small"));
});

void test("fallback skips a model that discovery reports as missing", async (t) => {
  const { calls, run } = setup(
    t,
    { ...local, DECISION_FALLBACK: "ollama:large" },
    { "ollama:small": [busy()] },
    {
      ok: true,
      models: [{ name: "large", default: false, status: "missing", locality: "local" }],
    },
  );
  await assert.rejects(run(), { code: "http" });
  assert.deepEqual(calls, ["ollama:small"]);
});

void test("retries stop at the shared deadline and on cancellation", async (t) => {
  const { calls, delays, run } = setup(
    t,
    { ...local, DECISION_RETRY_ATTEMPTS: "3" },
    { "ollama:small": [busy(), busy(), busy(9_000), busy(31_000)] },
  );
  // The second backoff (400 ms) would end after the 500 ms budget, so the router stops.
  await assert.rejects(run({ context: { deadlineAt: 500 } }), { code: "http" });
  assert.deepEqual(delays, [200]);
  assert.equal(calls.length, 2);

  // A Retry-After beyond the remaining budget or beyond 30 seconds is not waited for.
  await assert.rejects(run({ context: { deadlineAt: 6_000 } }), { code: "http" });
  await assert.rejects(run(), { code: "http" });
  assert.deepEqual(delays, [200]);
  assert.equal(calls.length, 4);

  const controller = new AbortController();
  const { calls: cancelCalls, run: runCancel } = setup(
    t,
    { ...local, DECISION_RETRY_ATTEMPTS: "3", DECISION_FALLBACK: "ollama:large" },
    { "ollama:small": [busy()] },
  );
  const cancelling = {
    random: () => 1,
    sleep: (ms: number, signal?: AbortSignal) => {
      controller.abort();
      return sleep(ms, signal);
    },
  };
  await assert.rejects(runCancel({ context: { signal: controller.signal } }, cancelling), {
    code: "cancelled",
  });
  assert.deepEqual(cancelCalls, ["ollama:small"]);
});

void test("retries to a non-local target need the billed-retry opt-in", async (t) => {
  const hosted = {
    DECISION_PROVIDER: "typesafe",
    DECISION_ALLOWED_PROVIDERS: "typesafe,ollama",
    TYPESAFE_API_KEY: "official-test-key",
    DECISION_RETRY_ATTEMPTS: "2",
  };
  const unbilled = setup(t, hosted, { "typesafe:jev-latest": [busy()] });
  await assert.rejects(unbilled.run(), { code: "http" });
  assert.equal(unbilled.calls.length, 1);

  const billed = setup(
    t,
    { ...hosted, DECISION_RETRY_BILLED: "true" },
    { "typesafe:jev-latest": [busy()] },
  );
  assert.equal((await billed.run()).result.model, "jev-latest");
  assert.equal(billed.calls.length, 2);
});

void test("routing settings are validated at startup", () => {
  assert.deepEqual(readProviderConfig({}).routing, {
    retryAttempts: 0,
    retryBilled: false,
    fallback: [],
  });
  const hosted = { DECISION_ALLOWED_PROVIDERS: "ollama,typesafe", TYPESAFE_API_KEY: "key" };
  for (const env of [
    { DECISION_RETRY_ATTEMPTS: "4" },
    { DECISION_RETRY_ATTEMPTS: "-1" },
    { DECISION_RETRY_ATTEMPTS: "soon" },
    { ...local, DECISION_FALLBACK: "ollama:denied" },
    { ...local, DECISION_FALLBACK: "large" },
    { ...local, DECISION_FALLBACK: "ollama:large,ollama:large" },
    { DECISION_FALLBACK: "ollama:unlisted" },
    { DECISION_FALLBACK: "typesafe:jev-latest", TYPESAFE_API_KEY: "key" },
    { ...hosted, DECISION_FALLBACK: "typesafe:jev-latest" },
    {
      DECISION_LOCAL_ONLY: "true",
      OLLAMA_DECISION_MODEL: "small",
      OLLAMA_ALLOWED_MODELS: "small,clef:cloud",
      DECISION_FALLBACK: "ollama:clef:cloud",
      DECISION_FALLBACK_ALLOW_REMOTE: "true",
    },
  ]) {
    assert.throws(() => readProviderConfig(env), { code: "configuration" }, JSON.stringify(env));
  }
  assert.deepEqual(
    readProviderConfig({
      ...hosted,
      DECISION_FALLBACK: "typesafe:jev-latest",
      DECISION_FALLBACK_ALLOW_REMOTE: "true",
    }).routing.fallback,
    [{ provider: "typesafe", model: "jev-latest" }],
  );
  assert.deepEqual(
    readProviderConfig({ ...local, DECISION_FALLBACK: "ollama:large" }).routing.fallback,
    [{ provider: "ollama", model: "large" }],
  );
});

void test("the cache does not store a fallback answer under the primary model", async (t) => {
  const { createDecisionCache } = await import("../src/cache.js");
  const calls: string[] = [];
  let primaryDown = true;
  const provider: DecisionProvider = {
    id: "ollama",
    description: "fixture",
    available: async () => ({ ok: true }),
    async decide(request) {
      calls.push(String(request.model));
      if (request.model === "small" && primaryDown) throw busy();
      return {
        provider: "ollama",
        model: request.model,
        answers: { route: { type: "choice", choice: request.model === "small" ? "a" : "b" } },
      };
    },
  };
  const registry = {
    ...createProviderRegistry({ ...local, DECISION_FALLBACK: "ollama:large" }),
    getProvider: () => provider,
  };
  t.mock.method(performance, "now", () => 0);
  const cache = createDecisionCache({ ttlMs: 60_000, maxEntries: 8, maxBytes: 1_048_576 });
  const request = { state: "s", questions };
  assert.equal((await cache.decide(request, registry)).result.model, "large");
  primaryDown = false;
  const second = await cache.decide(request, registry);
  assert.equal(second.cache, "miss");
  assert.equal(second.result.model, "small");
  assert.equal((await cache.decide(request, registry)).cache, "hit");
  assert.deepEqual(calls, ["small", "large", "small"]);
});
