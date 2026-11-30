import assert from "node:assert/strict";
import test from "node:test";
import { evaluateActionPolicy } from "../src/action-policy.js";
import { createProviderRegistry } from "../src/providers/index.js";

void test("an action requiring raw command context sends nothing to a non-local provider", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
  for (const env of [
    { DECISION_PROVIDER: "typesafe", TYPESAFE_API_KEY: "fixture-only" },
    { OLLAMA_BASE_URL: "https://ollama.example.test" },
    { OLLAMA_DECISION_MODEL: "test:cloud", OLLAMA_ALLOWED_MODELS: "test:cloud" },
    {},
  ]) {
    const result = await evaluateActionPolicy(
      {
        toolName: "Bash",
        toolInput: { command: "git status && project-task --config private.json" },
        scope: "all",
      },
      createProviderRegistry(env),
    );
    assert.equal(result.action, "review");
    assert.equal(result.evaluated, false);
    assert.ok("reasonCode" in result);
    assert.equal(result.reasonCode, "local_context_required");
  }
  assert.equal(fetch.mock.callCount(), 0);
});

void test("hosted providers receive only fixed categories for a sensitive edit", async (t) => {
  const calls: Array<{ url: string; body: unknown }> = [];
  const fetch = t.mock.method(globalThis, "fetch", async (url: string, request: RequestInit) => {
    assert.ok(typeof request.body === "string");
    calls.push({ url, body: JSON.parse(request.body) });
    return new Response(
      JSON.stringify({
        answers: {
          risk: { type: "choice", choice: "routine" },
          destructive: { type: "noul", noul: 0.1 },
          production: { type: "noul", noul: 0.1 },
          irreversible: { type: "noul", noul: 0.1 },
          sensitive: { type: "noul", noul: 0.1 },
        },
      }),
    );
  });
  const request = {
    toolName: "Write",
    toolInput: {
      path: "private\\settings\\.env.local",
      content: "unrecognized fixture value",
      extra: { nested: "private argument" },
    },
  };
  for (const env of [
    {
      DECISION_PROVIDER: "typesafe",
      TYPESAFE_API_KEY: "fixture-only",
      TYPESAFE_DECISION_MODEL: "fixture",
    },
    { OLLAMA_BASE_URL: "https://ollama.example.test", OLLAMA_DECISION_MODEL: "fixture" },
  ]) {
    const result = await evaluateActionPolicy(request, createProviderRegistry(env));
    assert.equal(result.status, "evaluated");
    assert.equal(result.action, "review");
  }
  assert.equal(fetch.mock.callCount(), 2);
  const { loadPolicyProfile } = await import("../src/policy/registry.js");
  const expected = {
    model: "fixture",
    questions: loadPolicyProfile().questions,
    state: { tool_family: "file_edit", action: "sensitive_path_edit" },
  };
  assert.deepEqual(calls, [
    { url: "https://api.typesafe.ai/v1/systemone", body: expected },
    { url: "https://ollama.example.test/v1/systemone", body: expected },
  ]);
});

void test("remote errors preserve review for sensitive edits even in native failure mode", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 503 }));
  const result = await evaluateActionPolicy(
    { toolName: "Edit", toolInput: { path: "app/security.ts", content: "fixture" } },
    createProviderRegistry({ OLLAMA_BASE_URL: "https://ollama.example.test" }),
  );
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(result.status, "failed");
  assert.equal(result.action, "review");
});

void test("recognized secrets and unapproved model overrides prevent reduced outbound requests", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("{}", { status: 200 }));
  const registry = createProviderRegistry({ OLLAMA_BASE_URL: "https://ollama.example.test" });
  const resultWithSecret = await evaluateActionPolicy(
    { toolName: "Write", toolInput: { path: ".env", content: "API_KEY=fixture-only" } },
    registry,
  );
  const resultWithUnapprovedModel = await evaluateActionPolicy(
    {
      toolName: "Write",
      toolInput: { path: ".env", content: "opaque text" },
      model: "private model override",
    },
    registry,
  );
  for (const result of [resultWithSecret, resultWithUnapprovedModel]) {
    assert.deepEqual(result, {
      status: "skipped",
      action: "review",
      evaluated: false,
      reasonCode: "local_context_required",
      profile: { id: "engineering-default", version: 1 },
      reasons: ["The decision policy requires an approved local model for this action"],
    });
  }
  assert.equal(fetch.mock.callCount(), 0);
});
