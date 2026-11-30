import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createProviderRegistry } from "../src/providers/index.js";
import { createDecisionEngine, type DecisionProvider } from "../src/public.js";

const template = { id: "engineering.task-route", version: 1 };

function fixtureEngine() {
  const requests: unknown[] = [];
  const provider: DecisionProvider = {
    id: "ollama",
    description: "fixture",
    available: async () => ({ ok: true, readiness: "ready" }),
    async decide(request) {
      requests.push(request.state);
      const [name] = Object.keys(request.questions);
      return {
        provider: "ollama",
        model: request.model,
        answers: { [name]: { type: "choice", choice: "implement" } },
      };
    },
  };
  const registry = { ...createProviderRegistry({}), getProvider: () => provider };
  return { engine: createDecisionEngine({ env: {}, registry }), requests };
}

void test("importing the SDK starts no server and writes nothing", () => {
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `await import(${JSON.stringify(fileURLToPath(new URL("../src/public.ts", import.meta.url)))});`,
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
