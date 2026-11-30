import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createTemplateRegistry, loadTemplateRegistry } from "../src/templates/registry.js";

const fixture = {
  id: "engineering.fixture",
  version: 1,
  description: "Classify a fixture.",
  questions: {
    classify: {
      type: "choice",
      instructions: "Classify the fixture.",
      criteria: { first: "The first category.", second: "The second category." },
    },
  },
};

void test("a template registry resolves the exact version and rejects duplicate identities", () => {
  const second = { ...fixture, version: 2, description: "Second version." };
  const registry = createTemplateRegistry([second, fixture]);
  assert.deepEqual(registry.get({ id: fixture.id, version: 1 }), fixture);
  assert.deepEqual(registry.get({ id: fixture.id, version: 2 }), second);
  assert.throws(() => registry.get({ id: fixture.id, version: 3 }), { code: "invalid_request" });
  assert.throws(() => registry.get({ id: "engineering.missing", version: 1 }), {
    code: "invalid_request",
  });
  assert.throws(() => createTemplateRegistry([fixture, fixture]), { code: "configuration" });
});

void test("a template state schema validates nested values and leaves schemas optional", async () => {
  const identity = { id: fixture.id, version: fixture.version };
  const withSchema = createTemplateRegistry([
    {
      ...fixture,
      state_schema: {
        type: "object",
        properties: { flags: { type: "array", items: { type: "boolean" }, maxItems: 2 } },
        required: ["flags"],
        additionalProperties: false,
      },
    },
  ]);
  assert.equal(await withSchema.validateState(identity, { flags: [true, false] }), true);
  assert.equal(await withSchema.validateState(identity, { flags: ["true"] }), false);
  assert.equal(await withSchema.validateState(identity, { flags: [], extra: "" }), false);
  assert.equal(await withSchema.validateState(identity, {}), false);
  assert.equal(await createTemplateRegistry([fixture]).validateState(identity, "free text"), true);
});

void test("invalid template schemas and questions fail during registry creation", () => {
  for (const invalid of [
    { ...fixture, version: 0 },
    { ...fixture, id: "../private" },
    { ...fixture, questions: {} },
    { ...fixture, state_schema: { $ref: "https://example.test/schema" } },
    {
      ...fixture,
      state_schema: { type: "object", properties: {}, required: ["missing"] },
    },
  ]) {
    assert.throws(() => createTemplateRegistry([invalid]), { code: "configuration" });
  }
});

void test("operator definitions extend bundled templates and cannot replace an installed version", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "decision-template-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "local.json");
  writeFileSync(file, JSON.stringify(fixture));
  assert.equal(loadTemplateRegistry(directory).list().length, 3);
  assert.deepEqual(loadTemplateRegistry(directory).get({ id: fixture.id, version: 1 }), fixture);

  const bundled = loadTemplateRegistry().get({ id: "engineering.task-route", version: 1 });
  writeFileSync(file, JSON.stringify(bundled));
  assert.throws(() => loadTemplateRegistry(directory), {
    code: "configuration",
    message: /Duplicate/,
  });

  writeFileSync(file, "{");
  assert.throws(() => loadTemplateRegistry(directory), {
    code: "configuration",
    message: /as JSON/,
  });
});
