import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fixtureEngine } from "./fixtures/engine.js";

const template = { id: "engineering.task-route", version: 1 };

void test("importing the SDK starts no server and writes nothing", () => {
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      // import() takes a URL, because Node.js on Windows rejects an absolute path.
      `await import(${JSON.stringify(new URL("../src/public.ts", import.meta.url).href)});`,
    ],
    { env: {}, input: "", encoding: "utf8", timeout: 5_000 },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout, "");
  assert.equal(child.stderr, "");
});

void test("the engine decides, runs templates, validates and lists without an MCP host", async () => {
  const { engine, requests } = fixtureEngine();
  const questions = {
    route: {
      type: "choice" as const,
      instructions: "Pick a route.",
      criteria: { implement: "Write code", research: "Read first" },
    },
  };

  const decided = await engine.decide({ state: "Fix a typo.", questions });
  assert.deepEqual(decided.answers, { route: { type: "choice", choice: "implement" } });

  const ran = await engine.run({ template, state: { task: "Fix a typo." } });
  assert.deepEqual(ran.template, template);
  assert.equal(ran.result.answers.route?.type, "choice");
  assert.deepEqual(requests, ["Fix a typo.", { task: "Fix a typo." }]);

  assert.deepEqual(await engine.validate({ template, state: { task: "x" } }), {
    template,
    valid: true,
  });
  assert.equal((await engine.validate({ template, state: {} })).valid, false);
  assert.ok(engine.templates().templates.some((entry) => entry.id === template.id));
  const providers = await engine.providers();
  assert.equal(providers.default, "ollama");

  await assert.rejects(engine.decide({ state: "x", questions: {} }), {
    name: "DecisionError",
    code: "invalid_request",
  });
  await assert.rejects(engine.run({ template, state: {} }), { code: "invalid_request" });
  assert.equal(requests.length, 2);
});

void test("the engine classifies state into one label", async () => {
  const { engine, requests } = fixtureEngine();

  const classified = await engine.classify({
    state: "Fix a typo.",
    labels: { implement: "Write code", research: "Read first" },
  });

  assert.deepEqual(classified.answers, {
    classification: { type: "choice", choice: "implement" },
  });
  assert.deepEqual(requests, ["Fix a typo."]);
});

void test("the engine estimates the probability of a yes/no judgement", async () => {
  const { engine, requests } = fixtureEngine();

  const judged = await engine.boolean({ state: "Delete the cache.", question: "Is it risky?" });

  assert.deepEqual(judged.answers, { judgement: { type: "noul", noul: 0.8 } });
  assert.deepEqual(requests, ["Delete the cache."]);
});

void test("the engine places state on an ordered rubric", async () => {
  const { engine, requests } = fixtureEngine();

  const scored = await engine.score({
    state: "Rewrite the router.",
    instructions: "Rate the complexity.",
    criteria: ["trivial", "small", "large"],
  });

  assert.deepEqual(scored.answers, { score: { type: "score", score: 2 } });
  assert.deepEqual(requests, ["Rewrite the router."]);
});

void test("a partial batch returns one result per state in input order", async () => {
  const { engine } = fixtureEngine();
  const questions = {
    risky: { type: "noul" as const, instructions: "Is it risky?" },
  };
  const answer = (state: string) => ({
    provider: "ollama",
    model: "fixture-model",
    answers: { risky: { type: "noul", noul: 0.8 } },
    usage: { state, questions },
  });

  const batch = await engine.batch({
    states: ["first", "provider error", "third"],
    questions,
    failure_mode: "partial",
  });

  assert.deepEqual(batch, {
    results: [
      { index: 0, status: "ok", result: answer("first") },
      { index: 1, status: "error", code: "transport" },
      { index: 2, status: "ok", result: answer("third") },
    ],
  });
});

void test("the engine gates caller answers locally, and block wins over review", () => {
  const { engine, requests } = fixtureEngine();

  const gated = engine.gate({
    answers: { risk: { noul: 0.9 }, route: { choice: "migrate" } },
    policy: {
      noul: { risk: { block_above: 0.8 } },
      choice: { route: { allow: ["explain"], review: ["migrate"] } },
    },
  });

  assert.equal(gated.action, "block");
  assert.throws(
    () =>
      engine.gate({
        answers: { risk: { noul: 0.9 } },
        policy: { noul: { risk: { block_above: 0.5, review_above: 0.8 } } },
      }),
    { name: "DecisionError", code: "invalid_request" },
  );
  assert.deepEqual(requests, []);
});

void test("a cascade abstains when no stage gives a certain answer", async () => {
  const { engine, requests } = fixtureEngine();
  const cascade = { id: "engineering.task-route.cascade", version: 1 };
  const state = { task: "Fix a typo." };

  const outcome = await engine.cascade({ cascade, state });

  assert.deepEqual(outcome, {
    cascade,
    template,
    status: "abstained",
    stages: [
      { provider: "ollama", model: "strands-decider:2b", outcome: "uncertain" },
      { provider: "ollama", model: "d3:4b", outcome: "uncertain" },
    ],
  });
  assert.deepEqual(requests, [state, state]);
});

void test("new methods reject invalid input and stop on cancellation before inference", async () => {
  const { engine, requests } = fixtureEngine();
  const cascade = { id: "engineering.task-route.cascade", version: 1 };
  const consensus = { id: "engineering.action-risk.consensus", version: 1 };

  // Each call must return a rejected promise, not throw while it is created.
  const invalid = [
    () => engine.classify({ state: "x", labels: {} }),
    () => engine.boolean({ state: "x", question: "" }),
    () => engine.score({ state: "x", instructions: "Rate it.", criteria: ["only one"] }),
    () => engine.batch({ states: [], questions: {} }),
    () => engine.cascade({ cascade, state: { task: 42 } }),
    () => engine.consensus({ consensus: { id: "unknown", version: 1 }, state: {} }),
  ];
  for (const call of invalid) {
    const pending = call();
    await assert.rejects(pending, { name: "DecisionError", code: "invalid_request" });
  }

  const signal = AbortSignal.abort();
  const noul = { q: { type: "noul" as const, instructions: "Is it risky?" } };
  const cancelled = [
    () => engine.classify({ state: "x", labels: { a: "A", b: "B" } }, { signal }),
    () => engine.boolean({ state: "x", question: "Is it risky?" }, { signal }),
    () => engine.score({ state: "x", instructions: "Rate it.", criteria: ["a", "b"] }, { signal }),
    () => engine.batch({ states: ["x"], questions: noul }, { signal }),
    () => engine.cascade({ cascade, state: { task: "x" } }, { signal }),
    () => engine.consensus({ consensus, state: {} }, { signal }),
  ];
  for (const call of cancelled) {
    const pending = call();
    await assert.rejects(pending, { name: "DecisionError", code: "cancelled" });
  }
  // A partial batch reports cancellation per state instead of rejecting.
  const partial = await engine.batch(
    { states: ["x", "y"], questions: noul, failure_mode: "partial" },
    { signal },
  );
  assert.deepEqual(partial, {
    results: [
      { index: 0, status: "error", code: "cancelled" },
      { index: 1, status: "error", code: "cancelled" },
    ],
  });
  assert.deepEqual(requests, []);
});

void test("a cancelled action policy fails by policy, but a cancelled action consensus rejects", async () => {
  const signal = AbortSignal.abort();
  const input = { tool_name: "Bash", tool_input: { command: "rm -rf build" } };

  const single = fixtureEngine();
  const failed = await single.engine.actionPolicy(input, { signal });
  assert.equal(failed.status, "failed");
  assert.equal(failed.reasonCode, "cancelled");

  const opted = fixtureEngine({
    DECISION_ACTION_POLICY_CONSENSUS: "engineering.action-risk.consensus@1",
  });
  await assert.rejects(opted.engine.actionPolicy(input, { signal }), {
    name: "DecisionError",
    code: "cancelled",
  });
  assert.deepEqual([...single.requests, ...opted.requests], []);
});

void test("a consensus reports disagreement when its members answer differently", async () => {
  const { engine, requests } = fixtureEngine();
  const consensus = { id: "engineering.action-risk.consensus", version: 1 };
  const state = { tool_name: "Bash", tool_input: { command: "rm -rf build" } };

  const outcome = await engine.consensus({ consensus, state });

  assert.deepEqual(outcome.consensus, consensus);
  assert.deepEqual(outcome.template, { id: "engineering.action-risk", version: 1 });
  assert.equal(outcome.status, "disagreed");
  assert.equal(outcome.result, undefined);
  assert.deepEqual(
    outcome.members.map(({ provider, model, outcome }) => ({ provider, model, outcome })),
    [
      { provider: "ollama", model: "d1-omni:600m", outcome: "ok" },
      { provider: "ollama", model: "d3:4b", outcome: "ok" },
    ],
  );
  assert.deepEqual(requests, [state, state]);
});
