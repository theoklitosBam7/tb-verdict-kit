import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { Ajv2020 } from "ajv/dist/2020.js";
// Replaces the loopback Ollama API, so the engine results below come from the fixture.
import "./fixtures/cli-provider.mjs";
import { createDecisionEngine } from "../src/engine.js";
import { jsonSchemaFor, schemaCatalog } from "../src/schema-catalog.js";

const schemaDirectory = new URL("../schemas/", import.meta.url);
const readJson = (url: URL): unknown => JSON.parse(readFileSync(url, "utf8"));

// The committed files are what package consumers and editors use.
const ajv = new Ajv2020({ allErrors: true, strict: false });
const files = readdirSync(schemaDirectory).filter((name) => name.endsWith(".json"));
for (const name of files) ajv.addSchema(readJson(new URL(name, schemaDirectory)) as object);

function matches(id: string, value: unknown): boolean {
  const entry = schemaCatalog.find((candidate) => candidate.id === id);
  assert.ok(entry, `no catalog entry ${id}`);
  const validate = ajv.getSchema(jsonSchemaFor(entry).$id as string);
  assert.ok(validate, `no schema file for ${id}`);
  return validate(value) === true;
}

void test("the committed schema files match the generated catalog", () => {
  assert.deepEqual(files.sort(), schemaCatalog.map(({ id }) => `${id}.json`).sort());
  for (const entry of schemaCatalog) {
    assert.deepEqual(
      readJson(new URL(`${entry.id}.json`, schemaDirectory)),
      jsonSchemaFor(entry),
      `${entry.id} is out of date. Run pnpm schemas:write.`,
    );
  }
});

const template = { id: "engineering.task-route", version: 1 };
const bash = { tool_name: "Bash", tool_input: { command: "git status" } };
const choice = { type: "choice", instructions: "Pick.", criteria: { a: "A", b: "B" } };
const validRequests: Record<string, unknown> = {
  decide: { state: "x", questions: { route: choice } },
  classify: { state: "x", labels: { small: "S", large: "L" } },
  boolean: { state: "x", question: "Is it risky?" },
  score: { state: "x", instructions: "Rate it.", criteria: ["low", "high"] },
  batch: { states: ["a", "b"], questions: { risky: { type: "noul", instructions: "Risky?" } } },
  gate: { answers: { risk: { noul: 0.9 } }, policy: { noul: { risk: { block_above: 0.8 } } } },
  run: { template, state: { task: "Fix a typo." } },
  validate: { template, state: { task: "x" } },
  cascade: { cascade: { id: "engineering.task-route.cascade", version: 1 }, state: { task: "x" } },
  consensus: { consensus: { id: "engineering.action-risk.consensus", version: 1 }, state: bash },
  "action-policy": bash,
};

void test("request schemas accept and reject the same requests as the runtime", () => {
  const long = "x".repeat(32_769);
  const cases: Array<[string, unknown]> = [
    ...Object.entries(validRequests),
    // A request object that is not strict ignores an unknown key, so the schema allows it.
    ["decide", { state: "x", questions: { route: choice }, extra: true }],
    ["batch", { states: ["a"], questions: { r: choice }, concurrency: 8, failure_mode: "partial" }],
    ["decide", { questions: { route: choice } }],
    ["decide", { state: "x", questions: { route: { ...choice, type: "unknown" } } }],
    ["decide", { state: long, questions: { route: choice } }],
    ["decide", { state: { nested: [1, "two", null, { deep: true }] }, questions: { r: choice } }],
    ["classify", { state: "x", labels: { only: 5 } }],
    ["boolean", { state: "x" }],
    ["score", { state: "x", instructions: "Rate it.", criteria: ["one"] }],
    ["batch", { states: Array.from({ length: 21 }, () => "s"), questions: { r: choice } }],
    ["batch", { states: ["a"], questions: { r: choice }, concurrency: 9 }],
    ["gate", { answers: {}, policy: { noul: { risk: { block_above: 2 } } } }],
    ["gate", { answers: {}, policy: { noul: { risk: { unknown_rule: 0.5 } } } }],
    ["run", { template, state: { task: "x" }, extra: true }],
    ["run", { template: { id: "engineering.task-route" }, state: {} }],
    ["action-policy", { tool_input: {} }],
    ["action-policy", { ...bash, scope: "everything" }],
    ["cascade", { cascade: { id: "x", version: 0 }, state: "x" }],
  ];
  for (const [command, request] of cases) {
    const entry = schemaCatalog.find(({ id }) => id === `${command}.request.v1`);
    assert.ok(entry, command);
    const runtime = entry.runtime.safeParse(request).success;
    assert.equal(matches(entry.id, request), runtime, `${command}: ${JSON.stringify(request)}`);
  }
});

void test("results of every command match their result schemas", async () => {
  const engine = createDecisionEngine({
    env: {
      DECISION_PROVIDER: "ollama",
      OLLAMA_DECISION_MODEL: "fixture:1b",
      OLLAMA_ALLOWED_MODELS: "fixture:1b,d1-omni:600m,d3:4b,strands-decider:2b",
    },
  });
  const requests = validRequests as Record<string, never>;
  const results: Array<[string, unknown]> = [
    ["decide", await engine.decide(requests.decide)],
    ["classify", await engine.classify(requests.classify)],
    ["boolean", await engine.boolean(requests.boolean)],
    ["score", await engine.score(requests.score)],
    ["batch", await engine.batch(requests.batch)],
    ["gate", engine.gate(requests.gate)],
    ["run", await engine.run(requests.run)],
    ["validate", await engine.validate(requests.validate)],
    ["validate", await engine.validate({ template, state: {} } as never)],
    ["cascade", await engine.cascade(requests.cascade)],
    ["consensus", await engine.consensus(requests.consensus)],
    ["action-policy", await engine.actionPolicy(requests["action-policy"])],
    ["providers", await engine.providers()],
    ["templates", engine.templates()],
    ["profiles", engine.profiles()],
  ];
  for (const [command, result] of results) {
    assert.ok(matches(`${command}.result.v1`, result), `${command}: ${JSON.stringify(result)}`);
  }
  assert.equal(matches("gate.result.v1", { action: "maybe" }), false);
});

void test("bundled definitions match their schemas and broken copies do not", () => {
  const definitions: Array<[string, string]> = [
    ...readdirSync(new URL("../templates/", import.meta.url)).map((name): [string, string] => [
      `templates/${name}`,
      "template.definition.v1",
    ]),
    ...readdirSync(new URL("../policies/", import.meta.url)).map((name): [string, string] => [
      `policies/${name}`,
      "policy-profile.definition.v1",
    ]),
    ["config/routing/engineering.task-route.cascade.v1.json", "cascade-profile.definition.v1"],
    ["config/routing/engineering.action-risk.consensus.v1.json", "consensus-profile.definition.v1"],
    ...readdirSync(new URL("../docs/examples/profiles/policies/", import.meta.url)).map(
      (name): [string, string] => [
        `docs/examples/profiles/policies/${name}`,
        "policy-profile.definition.v1",
      ],
    ),
    [
      "docs/examples/profiles/routing/example.security.consensus.v1.json",
      "consensus-profile.definition.v1",
    ],
  ];
  for (const [path, id] of definitions) {
    const definition = readJson(new URL(`../${path}`, import.meta.url)) as Record<string, unknown>;
    assert.ok(matches(id, definition), path);
    const { version: _version, ...withoutVersion } = definition;
    assert.equal(matches(id, withoutVersion), false, `${path} without version`);
    assert.equal(matches(id, { ...definition, $schema: "x" }), false, `${path} with $schema`);
  }
});
