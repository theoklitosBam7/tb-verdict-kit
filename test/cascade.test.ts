import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { DecisionError } from "../src/errors.js";
import { DecisionProviderError } from "../src/http.js";
import { createProviderRegistry } from "../src/providers/index.js";
import { createCascadeRegistry, loadCascadeRegistry, runCascade } from "../src/routing/cascade.js";
import { loadTemplateRegistry } from "../src/templates/registry.js";
import type { DecisionAnswer, DecisionProvider, ModelReadiness } from "../src/types.js";

const templates = loadTemplateRegistry();
const smallRevision = "a".repeat(64);
const largeRevision = "b".repeat(64);
const definition = {
  id: "fixture.task-route",
  version: 1,
  template: { id: "engineering.task-route", version: 1 },
  max_attempts: 2,
  max_non_local_attempts: 0,
  stages: [
    { provider: "ollama", model: "small", revision: "aaaaaaaaaaaa", min_margin: 0.3 },
    { provider: "ollama", model: "large", revision: "bbbbbbbbbbbb", min_margin: 0.1 },
  ],
  calibration: { dataset: "task-route.dev@1", sha256: "0".repeat(64), recorded: "2026-11-30" },
};
const state = { task: "private task text" };

// Returns a choice answer whose top two probabilities differ by the given margin.
function choice(margin: number): DecisionAnswer {
  const top = (1 + margin) / 2;
  return {
    type: "choice",
    choice: "implement",
    probabilities: { implement: top, explain: 1 - top, diagnose: 0, research: 0, design: 0 },
  };
}

type Script = Record<string, Array<DecisionAnswer | Error>>;

function setup(
  t: TestContext,
  script: Script,
  options: { env?: NodeJS.ProcessEnv; models?: ModelReadiness[]; profile?: object } = {},
) {
  t.mock.method(performance, "now", () => 0);
  const calls: string[] = [];
  const models = options.models ?? [
    { name: "small", default: true, status: "ready", locality: "local", revision: smallRevision },
    { name: "large", default: false, status: "ready", locality: "local", revision: largeRevision },
  ];
  const fake = (id: string): DecisionProvider => ({
    id,
    description: "fixture",
    timeoutMs: 10_000,
    available: async () => ({ ok: true, models }),
    async decide(request) {
      calls.push(`${id}:${request.model}`);
      const next = script[`${id}:${request.model}`]?.shift();
      if (next instanceof Error) throw next;
      return {
        provider: id,
        model: request.model,
        answers: next ? { [Object.keys(request.questions)[0]]: next } : {},
      };
    },
  });
  const providers = new Map([
    ["ollama", fake("ollama")],
    ["typesafe", fake("typesafe")],
  ]);
  const base = createProviderRegistry({
    OLLAMA_DECISION_MODEL: "small",
    OLLAMA_ALLOWED_MODELS: "small,large",
    ...options.env,
  });
  const registry = {
    ...base,
    getProvider(id?: string) {
      return providers.get(base.getProvider(id).id) ?? assert.fail("unknown provider");
    },
  };
  const cascades = createCascadeRegistry([options.profile ?? definition], templates);
  const run = (signal?: AbortSignal) =>
    runCascade(cascades.get({ id: "fixture.task-route", version: 1 }), state, registry, {
      signal,
    });
  return { calls, run };
}

void test("a calibrated confident first answer is accepted without further calls", async (t) => {
  const { calls, run } = setup(t, { "ollama:small": [choice(0.5)] });
  const outcome = await run();
  assert.equal(outcome.status, "accepted");
  assert.equal(outcome.result?.model, "small");
  assert.deepEqual(outcome.stages, [
    { provider: "ollama", model: "small", outcome: "accepted", margin: 0.5 },
  ]);
  assert.deepEqual(calls, ["ollama:small"]);
  assert.doesNotMatch(JSON.stringify(outcome.stages), /private task text/);
});

void test("a matching digest does not let an unsupported stage run", async (t) => {
  const { calls, run } = setup(
    t,
    { "ollama:small": [choice(0.9)] },
    {
      models: [
        {
          name: "small",
          default: true,
          status: "unsupported",
          locality: "local",
          revision: smallRevision,
        },
      ],
    },
  );
  assert.equal((await run()).status, "abstained");
  assert.deepEqual(calls, []);
});

void test("a choice below the top class cannot be accepted", async (t) => {
  const { run } = setup(t, {
    "ollama:small": [{ ...choice(0.9), type: "choice", choice: "explain" }],
    "ollama:large": [choice(0.6)],
  });
  assert.equal((await run()).result?.model, "large");
});

void test("an uncertain answer escalates and the final stage applies its own threshold", async (t) => {
  const { calls, run } = setup(t, {
    "ollama:small": [choice(0.2), choice(0.2)],
    "ollama:large": [choice(0.4), choice(0.05)],
  });
  const accepted = await run();
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.result?.model, "large");
  assert.deepEqual(
    accepted.stages.map(({ model, outcome }) => `${model}:${outcome}`),
    ["small:uncertain", "large:accepted"],
  );

  const abstained = await run();
  assert.equal(abstained.status, "abstained");
  assert.equal(abstained.result, undefined);
  assert.equal(calls.length, 4);
});

void test("missing probabilities and failed stages never count as acceptance", async (t) => {
  const missing: DecisionAnswer = { type: "choice", choice: "implement", confidence: 0.99 };
  const { calls, run } = setup(t, {
    "ollama:small": [missing, new DecisionProviderError("http", "busy", "ollama", 503)],
    "ollama:large": [missing, choice(0.9)],
  });
  const first = await run();
  assert.equal(first.status, "abstained");
  assert.deepEqual(
    first.stages.map(({ outcome, margin }) => [outcome, margin]),
    [
      ["uncertain", undefined],
      ["uncertain", undefined],
    ],
  );
  const second = await run();
  assert.equal(second.status, "accepted");
  assert.deepEqual(
    second.stages.map(({ outcome }) => outcome),
    ["http", "accepted"],
  );
  assert.equal(calls.length, 4);
});

void test("a stage whose model revision is unknown or different is skipped without inference", async (t) => {
  for (const small of [
    { name: "small", default: true, status: "ready", locality: "local" },
    { name: "small", default: true, status: "ready", locality: "local", revision: "c".repeat(64) },
  ] as ModelReadiness[]) {
    const { calls, run } = setup(
      t,
      { "ollama:large": [choice(0.5)] },
      {
        models: [
          small,
          {
            name: "large",
            default: false,
            status: "ready",
            locality: "local",
            revision: largeRevision,
          },
        ],
      },
    );
    const outcome = await run();
    assert.equal(outcome.status, "accepted");
    assert.deepEqual(
      outcome.stages.map(({ model, outcome: stage }) => `${model}:${stage}`),
      ["small:uncalibrated", "large:accepted"],
    );
    assert.deepEqual(calls, ["ollama:large"]);
  }
});

void test("the attempt budget and the non-local budget stop the cascade", async (t) => {
  const limited = setup(
    t,
    { "ollama:small": [choice(0.1)] },
    { profile: { ...definition, max_attempts: 1 } },
  );
  const outcome = await limited.run();
  assert.equal(outcome.status, "abstained");
  assert.deepEqual(limited.calls, ["ollama:small"]);

  const hosted = {
    ...definition,
    stages: [
      definition.stages[0],
      { provider: "typesafe", model: "jev-latest", revision: "dddddddddddd", min_margin: 0.1 },
    ],
  };
  const remote = setup(
    t,
    { "ollama:small": [choice(0.1)] },
    {
      profile: hosted,
      env: { DECISION_ALLOWED_PROVIDERS: "ollama,typesafe", TYPESAFE_API_KEY: "key" },
    },
  );
  const denied = await remote.run();
  assert.equal(denied.status, "abstained");
  assert.deepEqual(
    denied.stages.map(({ outcome: stage }) => stage),
    ["uncertain", "budget"],
  );
  assert.deepEqual(remote.calls, ["ollama:small"]);
});

void test("disallowed stages fail before inference and cancellation stops escalation", async (t) => {
  const denied = setup(t, {}, { env: { OLLAMA_ALLOWED_MODELS: "small" } });
  await assert.rejects(denied.run(), { code: "configuration" });
  assert.deepEqual(denied.calls, []);

  const local = setup(
    t,
    {},
    {
      env: { DECISION_LOCAL_ONLY: "true" },
      profile: {
        ...definition,
        max_non_local_attempts: 1,
        stages: [
          definition.stages[0],
          { provider: "typesafe", model: "jev-latest", revision: "dddddddddddd", min_margin: 0.1 },
        ],
      },
    },
  );
  await assert.rejects(local.run(), { code: "configuration" });
  assert.deepEqual(local.calls, []);

  const controller = new AbortController();
  const cancelled = setup(t, {
    "ollama:small": [new DecisionError("cancelled", "Decision request was cancelled.")],
  });
  controller.abort();
  await assert.rejects(cancelled.run(controller.signal), { code: "cancelled" });
  assert.ok(cancelled.calls.length <= 1);
  assert.ok(!cancelled.calls.includes("ollama:large"));
});

void test("the class margin covers choice, score and noul answers and uses the least certain question", async (t) => {
  const profile = {
    ...definition,
    template: { id: "engineering.pr-risk", version: 1 },
  };
  const { run } = setup(
    t,
    {
      "ollama:small": [
        { type: "score", score: 1.2, probabilities: { "0": 0.1, "1": 0.6, "2": 0.2, "3": 0.1 } },
      ],
    },
    { profile },
  );
  const outcome = await run();
  assert.equal(outcome.stages[0].margin?.toFixed(2), "0.40");

  const noul = setup(
    t,
    { "ollama:small": [{ type: "noul", noul: 0.2 }] },
    {
      profile: { ...definition, template: { id: "engineering.security-sensitivity", version: 1 } },
    },
  );
  assert.equal((await noul.run()).stages[0].margin?.toFixed(2), "0.60");
});

void test("cascade definitions are validated against templates and limits", () => {
  for (const invalid of [
    { ...definition, template: { id: "engineering.unknown", version: 1 } },
    { ...definition, stages: [definition.stages[0]] },
    { ...definition, stages: [definition.stages[0], definition.stages[0]] },
    { ...definition, max_attempts: 3 },
    { ...definition, max_attempts: 0 },
    {
      ...definition,
      stages: [{ ...definition.stages[0], min_margin: 1.5 }, definition.stages[1]],
    },
    {
      ...definition,
      stages: [{ ...definition.stages[0], revision: "short" }, definition.stages[1]],
    },
  ]) {
    assert.throws(() => createCascadeRegistry([invalid], templates), { code: "configuration" });
  }
  assert.throws(() => createCascadeRegistry([definition, definition], templates), /Duplicate/);
  assert.doesNotThrow(() => loadCascadeRegistry(templates));
});
