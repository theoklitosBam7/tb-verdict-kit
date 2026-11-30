import assert from "node:assert/strict";
import test from "node:test";
import { observeActionPolicy } from "../src/action-policy.js";
import { createProviderRegistry } from "../src/providers/index.js";

void test("observation reports outcomes and statuses with only trusted identity and reason fields", async (t) => {
  let reply: "routine" | "review" | "block" | "failure" = "routine";
  const fetch = t.mock.method(globalThis, "fetch", async () => {
    if (reply === "failure") return new Response("", { status: 503 });
    return Response.json({
      model: "untrusted model echo",
      answers: {
        risk: { type: "choice", choice: reply, note: "private answer text" },
        destructive: { type: "noul", noul: 0.1 },
        production: { type: "noul", noul: 0.1 },
        irreversible: { type: "noul", noul: 0.1 },
        sensitive: { type: "noul", noul: 0.1 },
      },
    });
  });
  const log = t.mock.method(console, "error", () => {});
  const registry = createProviderRegistry({
    OLLAMA_DECISION_MODEL: "trusted-model",
    OLLAMA_ALLOWED_MODELS: "trusted-model",
  });
  const profile = { id: "engineering-default", version: 1 };
  const request = {
    toolName: "Bash",
    toolInput: { command: "private tool arguments" },
    scope: "all" as const,
  };

  for (const [decision, outcome, reasonCode] of [
    ["routine", "would_allow", "policy_allow"],
    ["review", "would_review", "policy_review"],
    ["block", "would_block", "policy_block"],
    ["failure", "would_block", "http"],
  ] as const) {
    reply = decision;
    const observation = await observeActionPolicy(
      { ...request, failureMode: "block" },
      "pi",
      registry,
    );
    assert.deepEqual(observation, {
      event: "decision_policy_observation",
      adapter: "pi",
      profile,
      status: decision === "failure" ? "failed" : "evaluated",
      provider: "ollama",
      model: "trusted-model",
      outcome,
      reasonCode,
    });
    assert.deepEqual(JSON.parse(String(log.mock.calls.at(-1)?.arguments[0])), observation);
  }

  const skipped = await observeActionPolicy(
    { ...request, toolInput: { command: "git status" }, scope: "consequential" },
    "pi",
    registry,
  );
  assert.deepEqual(skipped, {
    event: "decision_policy_observation",
    adapter: "pi",
    profile,
    status: "skipped",
    outcome: "would_allow",
    reasonCode: "out_of_scope",
  });
  assert.equal(fetch.mock.callCount(), 4);
});
