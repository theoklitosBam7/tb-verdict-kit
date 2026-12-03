import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { evaluateActionPolicy } from "../src/action-policy.js";
import { decide } from "../src/decision.js";
import { DecisionError } from "../src/errors.js";
import { createProviderRegistry } from "../src/providers/index.js";
import type { DecisionRequest } from "../src/types.js";

const SYSTEM_ONE_URL = "https://opencode.ai/inference/go/systemone/v1/systemone";
const MODELS_URL = "https://opencode.ai/inference/go/v1/models";
const key = "go-test-key-4f1c";
const { version } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

const request: DecisionRequest = {
  state: "I was charged twice.",
  questions: { billing: { type: "noul", instructions: "Is this about billing?" } },
};

const answer = {
  model: "jev-1.14",
  answers: { billing: { type: "noul", noul: 0.97 } },
  usage: { input_tokens: 90 },
};

const settings = {
  DECISION_PROVIDER: "ollama",
  DECISION_ALLOWED_PROVIDERS: "ollama,opencode-go",
  OPENCODE_GO_API_KEY: key,
};

void test("OpenCode Go sends the System One request with the default Jev model", async (t) => {
  const registry = createProviderRegistry(settings);
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const outbound = new Request(input, init);
    assert.equal(outbound.url, SYSTEM_ONE_URL);
    assert.equal(outbound.method, "POST");
    assert.equal(outbound.headers.get("authorization"), `Bearer ${key}`);
    assert.equal(
      outbound.headers.get("user-agent"),
      `verdict-kit/${version} (+https://github.com/theoklitosBam7/tb-verdict-kit)`,
    );
    assert.equal(outbound.redirect, "error");
    assert.deepEqual(await outbound.json(), { ...request, model: "jev-1.14" });
    return Response.json(answer);
  });

  const result = await decide({ ...request, provider: "opencode-go" }, registry);
  assert.deepEqual(result, { provider: "opencode-go", ...answer });
});

void test("OpenCode Go reports the approved model, not the upstream model name", async (t) => {
  const registry = createProviderRegistry({
    ...settings,
    OPENCODE_GO_ALLOWED_MODELS: "jev-1.14,gemini-decision-1",
  });
  t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(Response.json({ ...answer, model: "something-else" })),
  );
  const result = await decide(
    { ...request, provider: "opencode-go", model: "gemini-decision-1" },
    registry,
  );
  assert.equal(result.model, "gemini-decision-1");
  await assert.rejects(
    decide({ ...request, provider: "opencode-go", model: "gpt-6-luna-decision" }, registry),
    /OPENCODE_GO_ALLOWED_MODELS/,
  );
});

void test("OpenCode Go errors keep their codes and never include the key", async (t) => {
  const registry = createProviderRegistry(settings);
  for (const [status, code] of [
    [401, "http"],
    [403, "http"],
    [429, "http"],
  ] as const) {
    t.mock.method(globalThis, "fetch", () =>
      Promise.resolve(
        Response.json(
          { type: "error", error: { type: "EntitlementError", message: `echo ${key}` } },
          { status },
        ),
      ),
    );
    const error = await decide({ ...request, provider: "opencode-go" }, registry).catch(
      (caught: unknown) => caught,
    );
    assert.ok(error instanceof DecisionError, String(status));
    assert.equal(error.code, code, String(status));
    assert.equal(
      JSON.stringify({ message: error.message, stack: error.stack }).includes(key),
      false,
    );
  }
});

void test("OpenCode Go discovery reads the public model list without the key", async (t) => {
  const registry = createProviderRegistry({
    ...settings,
    OPENCODE_GO_ALLOWED_MODELS: "jev-1.14,gemini-decision-1,gpt-6-luna-decision",
  });
  const seen: Request[] = [];
  t.mock.method(globalThis, "fetch", (input: string, init: RequestInit) => {
    seen.push(new Request(input, init));
    return Promise.resolve(
      Response.json({
        object: "list",
        data: [
          { id: "jev-1.14", type: "decision", go: { zdr: true } },
          { id: "gemini-decision-1", type: "decision", go: { zdr: false } },
          { id: "kimi-k3", type: "chat" },
          { id: "gpt-6-luna-decision", type: "chat" },
        ],
      }),
    );
  });

  const status = await registry.getProvider("opencode-go").available();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, MODELS_URL);
  assert.equal(seen[0].headers.get("authorization"), null);
  assert.equal(status.ok, true);
  assert.equal(status.readiness, "ready");
  assert.deepEqual(
    status.models?.map(({ name, status: model, locality }) => [name, model, locality]),
    [
      ["jev-1.14", "ready", "non-local"],
      ["gemini-decision-1", "ready", "non-local"],
      ["gpt-6-luna-decision", "missing", "non-local"],
    ],
  );
});

void test("OpenCode Go stays off unless allowed, configured and outside local-only mode", async (t) => {
  const send = t.mock.method(globalThis, "fetch", () => Promise.resolve(Response.json(answer)));

  const notAllowed = createProviderRegistry({ ...settings, DECISION_ALLOWED_PROVIDERS: "ollama" });
  await assert.rejects(
    decide({ ...request, provider: "opencode-go" }, notAllowed),
    /provider 'opencode-go' is not allowed/,
  );
  assert.equal((await notAllowed.listProviders()[2].available()).ok, false);

  const noKey = createProviderRegistry({ ...settings, OPENCODE_GO_API_KEY: undefined });
  await assert.rejects(
    decide({ ...request, provider: "opencode-go" }, noKey),
    /OPENCODE_GO_API_KEY/,
  );

  const localOnly = createProviderRegistry({ ...settings, DECISION_LOCAL_ONLY: "true" });
  await assert.rejects(decide({ ...request, provider: "opencode-go" }, localOnly), /[Ll]ocal-only/);
  assert.throws(
    () =>
      createProviderRegistry({
        ...settings,
        DECISION_PROVIDER: "opencode-go",
        DECISION_LOCAL_ONLY: "true",
      }),
    /[Ll]ocal-only/,
  );
  assert.throws(
    () => createProviderRegistry({ ...settings, OPENCODE_GO_API_KEY: "bad key\nvalue" }),
    { message: "OPENCODE_GO_API_KEY must be a single ASCII token." },
  );
  assert.equal(send.mock.callCount(), 0);
});

void test("the default action policy never sends raw tool input to OpenCode Go", async (t) => {
  const registry = createProviderRegistry({
    ...settings,
    DECISION_PROVIDER: "opencode-go",
    DECISION_ALLOWED_PROVIDERS: "opencode-go",
  });
  const send = t.mock.method(globalThis, "fetch", () => Promise.resolve(Response.json(answer)));
  const result = await evaluateActionPolicy(
    {
      toolName: "Bash",
      toolInput: { command: "git push --force origin main # token=abc123" },
      scope: "all",
    },
    registry,
  );
  assert.equal(result.action, "review");
  assert.equal(send.mock.callCount(), 0);
});
