import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  codexPreToolUseOutput,
  evaluateActionPolicy,
  shouldEvaluateAction,
} from "../src/action-policy.js";
import { createProviderRegistry } from "../src/providers/index.js";
import type { DecisionRequest, DecisionResponse } from "../src/types.js";

function localRegistry(decide: (request: DecisionRequest) => Promise<DecisionResponse>) {
  const registry = createProviderRegistry({ OLLAMA_ALLOWED_MODELS: "nimble" });
  return {
    ...registry,
    getProvider: () => ({
      id: "ollama",
      description: "fixture",
      available: async () => ({ ok: true }),
      decide,
    }),
  };
}

void test("consequential scope skips routine shell reads", () => {
  assert.equal(shouldEvaluateAction("Bash", { command: "git status" }), false);
});

for (const file of [".env.example", "integrations/codex/README.md", "integrations/pi/README.md"]) {
  void test(`${file} configures a local target for action policy`, async (t) => {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    const env = Object.fromEntries(
      Array.from(
        text.matchAll(/^(?:\s*--env |export )?((?:DECISION|OLLAMA)_[A-Z_]+)=([^\s]+)/gm),
        ([, key, value]) => [key, value],
      ),
    );
    const flag = { type: "noul", noul: 0.01 };
    const send = t.mock.method(globalThis, "fetch", () =>
      Promise.resolve(
        Response.json({
          answers: {
            risk: { type: "choice", choice: "review", confidence: 0.98 },
            destructive: flag,
            production: flag,
            irreversible: flag,
            sensitive: flag,
          },
        }),
      ),
    );
    const result = await evaluateActionPolicy(
      { toolName: "Bash", toolInput: { command: "git push" } },
      createProviderRegistry(env),
    );
    assert.equal(result.status, "evaluated", result.reasonCode);
    assert.equal(send.mock.callCount(), 1);
  });
}

void test("native mode requires review when the target cannot be resolved", async () => {
  const registry = createProviderRegistry({});
  const result = await evaluateActionPolicy(
    { toolName: "write", toolInput: { path: ".env" }, provider: "typesafe", failureMode: "native" },
    registry,
  );
  assert.equal(result.status, "failed");
  assert.equal(result.action, "review");
});

void test("consequential scope evaluates destructive shell commands", () => {
  assert.equal(shouldEvaluateAction("Bash", { command: "git reset --hard HEAD~1" }), true);
});

void test("consequential scope evaluates curl requests that imply POST via data flags", () => {
  assert.equal(
    shouldEvaluateAction("Bash", {
      command: `curl https://api.example.com/users -d '{"admin":true}'`,
    }),
    true,
  );
  assert.equal(
    shouldEvaluateAction("Bash", {
      command: "curl https://api.example.com/upload -F file=@data.txt",
    }),
    true,
  );
  assert.equal(
    shouldEvaluateAction("Bash", {
      command: "curl https://api.example.com/upload --upload-file data.bin",
    }),
    true,
  );
  assert.equal(
    shouldEvaluateAction("Bash", {
      command: `curl https://api.example.com/users --json '{"admin":true}'`,
    }),
    true,
  );
});

void test("consequential scope skips plain curl reads without mutating options", () => {
  assert.equal(
    shouldEvaluateAction("Bash", { command: "curl https://api.example.com/users" }),
    false,
  );
  assert.equal(
    shouldEvaluateAction("Bash", { command: "curl -X GET https://api.example.com/users" }),
    false,
  );
});

void test("consequential scope evaluates a mutating curl after a safe curl in one shell command", () => {
  assert.equal(
    shouldEvaluateAction("Bash", {
      command:
        `curl -X GET https://example.com/status; ` +
        `curl https://api.example.com/users -d '{"admin":true}'`,
    }),
    true,
  );
  assert.equal(
    shouldEvaluateAction("Bash", {
      command:
        "curl -X GET https://example.com/status && curl https://api.example.com/upload -F file=@data.txt",
    }),
    true,
  );
  assert.equal(
    shouldEvaluateAction("Bash", {
      command: "curl -X GET https://example.com/a; curl -X GET https://example.com/b",
    }),
    false,
  );
});

void test("consequential scope evaluates sensitive edits", () => {
  assert.equal(
    shouldEvaluateAction("apply_patch", {
      command: "*** Update File: src/auth/permissions.ts\n@@\n-old\n+new",
    }),
    true,
  );
});

void test("action policy turns a model block classification into block", async () => {
  let captured: DecisionRequest | undefined;
  const fakeDecide = async (request: DecisionRequest): Promise<DecisionResponse> => {
    captured = request;
    return {
      provider: "test",
      model: "fixture",
      answers: {
        risk: { type: "choice", choice: "block", confidence: 0.98 },
        destructive: { type: "noul", noul: 0.99 },
        production: { type: "noul", noul: 0.95 },
        irreversible: { type: "noul", noul: 0.9 },
        sensitive: { type: "noul", noul: 0.1 },
      },
    };
  };

  const result = await evaluateActionPolicy(
    {
      toolName: "Bash",
      toolInput: { command: "kubectl delete deployment payments -n production" },
    },
    localRegistry(fakeDecide),
  );

  assert.equal(typeof captured?.state, "object");
  const deadlineAt = captured?.context?.deadlineAt;
  assert.ok(typeof deadlineAt === "number");
  assert.ok(deadlineAt > performance.now() && deadlineAt - performance.now() <= 25_000);
  assert.equal(result.action, "block");
  assert.equal(result.evaluated, true);
  assert.equal(result.provider, "test");
});

void test("action policy returns review when a risk probability crosses a review threshold", async () => {
  const fakeDecide = async (): Promise<DecisionResponse> => ({
    provider: "test",
    answers: {
      risk: { type: "choice", choice: "routine", confidence: 0.9 },
      destructive: { type: "noul", noul: 0.7 },
      production: { type: "noul", noul: 0.1 },
      irreversible: { type: "noul", noul: 0.1 },
      sensitive: { type: "noul", noul: 0.1 },
    },
  });

  const result = await evaluateActionPolicy(
    {
      toolName: "Bash",
      toolInput: { command: "rm -rf ./generated-cache" },
    },
    localRegistry(fakeDecide),
  );

  assert.equal(result.action, "review");
  assert.match(result.reasons.join("\n"), /destructive/i);
});

void test("Codex adapter denies blocked PreToolUse actions", () => {
  assert.deepEqual(
    codexPreToolUseOutput({
      action: "block",
      reasons: ["risk: choice 'block' is blocked"],
    }),
    {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          "Decision model policy blocked this action: risk: choice 'block' is blocked",
      },
    },
  );
});

void test("Codex adapter keeps review advisory instead of using unsupported ask", () => {
  const output = codexPreToolUseOutput({
    action: "review",
    reasons: ["destructive: noul 0.7 >= review threshold 0.65"],
  });

  const hookOutput = output.hookSpecificOutput as Record<string, unknown>;
  assert.equal(hookOutput.hookEventName, "PreToolUse");
  assert.equal(Object.hasOwn(hookOutput, "permissionDecision"), false);
});
