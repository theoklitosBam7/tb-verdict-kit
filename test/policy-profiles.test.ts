import assert from "node:assert/strict";
import test from "node:test";
import { createPolicyRegistry } from "../src/policy/registry.js";
import { createTemplateRegistry } from "../src/templates/registry.js";

const template = { id: "engineering.fixture", version: 1 };
const templates = createTemplateRegistry([
  {
    ...template,
    description: "Policy fixture.",
    questions: {
      risk: {
        type: "choice",
        instructions: "Choose risk.",
        criteria: { routine: null, block: null },
      },
      destructive: { type: "noul", instructions: "Is the change destructive?" },
    },
  },
]);
const profile = {
  id: "engineering-fixture",
  version: 1,
  template,
  required_answers: ["risk", "destructive"],
  scope: "consequential",
  failure_mode: "native",
  providers: ["ollama"],
  data: "local_only",
  rules: {
    choice: { risk: { allow: ["routine"], block: ["block"] } },
    noul: { destructive: { review_above: 0.65 } },
  },
};

void test("policy registry rejects invalid template references, overlapping choices, and reversed thresholds", () => {
  assert.equal(
    createPolicyRegistry([profile], templates).get("engineering-fixture@1").definition.id,
    profile.id,
  );
  for (const invalid of [
    { ...profile, template: { ...template, version: 2 } },
    { ...profile, required_answers: ["unknown"] },
    { ...profile, rules: { choice: { risk: { allow: ["routine"], block: ["routine"] } } } },
    { ...profile, rules: { choice: { risk: { block: ["unknown"] } } } },
    { ...profile, rules: { noul: { destructive: { review_above: 0.7, block_above: 0.6 } } } },
  ]) {
    assert.throws(() => createPolicyRegistry([invalid], templates), { code: "configuration" });
  }
  assert.throws(() => createPolicyRegistry([profile], templates).get("engineering-fixture@2"), {
    code: "configuration",
  });
});

void test("the default review threshold stays inclusive and strict scope cannot be weakened", async () => {
  const { evaluateActionPolicy } = await import("../src/action-policy.js");
  const { createProviderRegistry } = await import("../src/providers/index.js");
  const { loadPolicyProfile } = await import("../src/policy/registry.js");
  let probability = 0.64;
  const provider = {
    id: "ollama",
    description: "fixture",
    available: async () => ({ ok: true }),
    async decide(): Promise<import("../src/types.js").DecisionResponse> {
      return {
        provider: "ollama",
        answers: {
          risk: { type: "choice", choice: "routine" },
          destructive: { type: "noul", noul: probability },
          production: { type: "noul", noul: 0 },
          irreversible: { type: "noul", noul: 0 },
          sensitive: { type: "noul", noul: 0 },
        },
      };
    },
  };
  const registry = {
    ...createProviderRegistry({ OLLAMA_ALLOWED_MODELS: "nimble" }),
    getProvider: () => provider,
  };
  const request = { toolName: "Write", toolInput: { path: ".env" } };
  const defaultProfile = loadPolicyProfile();
  assert.equal((await evaluateActionPolicy(request, registry, defaultProfile)).action, "allow");
  probability = 0.65;
  const review = await evaluateActionPolicy(request, registry, defaultProfile);
  assert.equal(review.action, "review");
  assert.equal(review.reasonCode, "policy_review");
  assert.deepEqual(review.profile, { id: "engineering-default", version: 1 });

  probability = 0.5;
  const strict = await evaluateActionPolicy(
    { toolName: "Bash", toolInput: { command: "project-task" }, scope: "consequential" },
    registry,
    loadPolicyProfile("engineering-strict@1"),
  );
  assert.equal(strict.action, "review");
  assert.equal(strict.status, "evaluated");
  assert.deepEqual(strict.profile, { id: "engineering-strict", version: 1 });
});

void test("strict profile keeps eligible reduced-context edits off non-local Ollama", async (t) => {
  const { evaluateActionPolicy } = await import("../src/action-policy.js");
  const { createProviderRegistry } = await import("../src/providers/index.js");
  const { loadPolicyProfile } = await import("../src/policy/registry.js");
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("{}"));
  const result = await evaluateActionPolicy(
    { toolName: "Write", toolInput: { path: ".env", content: "opaque action data" } },
    createProviderRegistry({ OLLAMA_BASE_URL: "https://ollama.example.test" }),
    loadPolicyProfile("engineering-strict@1"),
  );
  assert.equal(result.action, "review");
  assert.equal(result.reasonCode, "local_context_required");
  assert.equal(fetch.mock.callCount(), 0);
});

void test("a required answer needs review and preserves a block from another answer", async () => {
  const { evaluatePolicyAnswers } = await import("../src/policy/evaluate.js");
  const resolved = createPolicyRegistry([profile], templates).get("engineering-fixture@1");
  const missing = evaluatePolicyAnswers(
    { risk: { type: "choice", choice: "routine" } },
    resolved,
    false,
  );
  assert.equal(missing.action, "review");
  assert.equal(missing.reasonCode, "required_answer_invalid");

  const blocked = evaluatePolicyAnswers(
    { risk: { type: "choice", choice: "block" } },
    resolved,
    false,
  );
  assert.equal(blocked.action, "block");
  assert.equal(blocked.reasonCode, "policy_block");
});
