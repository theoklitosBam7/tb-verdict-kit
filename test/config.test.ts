import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { batchDecide, decide } from "../src/decision.js";
import { createProviderRegistry } from "../src/providers/index.js";
import type { DecisionRequest } from "../src/types.js";

const request: DecisionRequest = {
  state: "A duplicate charge.",
  questions: { billing: { type: "noul", instructions: "Is this about billing?" } },
};

function mockResponse(t: TestContext) {
  return t.mock.method(globalThis, "fetch", (_url: string, _options: RequestInit) =>
    Promise.resolve(Response.json({ answers: { billing: { type: "noul", noul: 0.9 } } })),
  );
}

void test("startup rejects invalid provider selections without echoing their values", () => {
  assert.throws(() => createProviderRegistry({ DECISION_PROVIDER: "private-value" }), {
    message: "DECISION_PROVIDER must name a supported provider.",
  });
  assert.throws(
    () => createProviderRegistry({ DECISION_ALLOWED_PROVIDERS: "ollama,jev" }),
    /DECISION_ALLOWED_PROVIDERS must name a supported provider/,
  );
  assert.throws(
    () => createProviderRegistry({ DECISION_ALLOWED_PROVIDERS: "typesafe" }),
    /must include DECISION_PROVIDER/,
  );
  assert.throws(
    () => createProviderRegistry({ DECISION_PROVIDER: "typesafe" }),
    /TYPESAFE_API_KEY is not configured/,
  );
});

void test("an explicitly empty provider allowlist cannot enable the hosted default", () => {
  const env = { DECISION_PROVIDER: "typesafe", TYPESAFE_API_KEY: "fixture-key" };
  assert.equal(createProviderRegistry(env).defaultProvider, "typesafe");
  assert.throws(
    () => createProviderRegistry({ ...env, DECISION_ALLOWED_PROVIDERS: "" }),
    /DECISION_ALLOWED_PROVIDERS must include DECISION_PROVIDER/,
  );
});

void test("invalid default and override model names are rejected before transport", async (t) => {
  const send = mockResponse(t);
  for (const model of ["", "   ", "x".repeat(257)]) {
    assert.throws(
      () => createProviderRegistry({ OLLAMA_DECISION_MODEL: model }),
      /OLLAMA_DECISION_MODEL/,
    );
    await assert.rejects(decide({ ...request, model }, createProviderRegistry({})), {
      code: "configuration",
    });
  }
  assert.equal(send.mock.callCount(), 0);
});

void test("a registry keeps its startup defaults after the source environment changes", async (t) => {
  const env = { OLLAMA_KEEP_ALIVE: "10m" };
  const registry = createProviderRegistry(env);
  env.OLLAMA_KEEP_ALIVE = "1m";
  const send = mockResponse(t);
  const result = await decide(request, registry);

  assert.equal(registry.defaultProvider, "ollama");
  assert.equal(result.model, "nimble");
  const [url, options] = send.mock.calls[0].arguments;
  const outbound = new Request(url, options);
  assert.equal(outbound.url, "http://127.0.0.1:11434/v1/systemone");
  assert.deepEqual(await outbound.json(), { ...request, model: "nimble", keep_alive: "10m" });
});

void test("a model allowlist rejects unapproved overrides and defaults for each provider", async (t) => {
  const registry = createProviderRegistry({
    DECISION_ALLOWED_PROVIDERS: "ollama,typesafe",
    OLLAMA_DECISION_MODEL: "tev1:4b",
    OLLAMA_ALLOWED_MODELS: " nimble ",
    TYPESAFE_API_KEY: "fixture-key",
    TYPESAFE_ALLOWED_MODELS: "jev-approved",
  });
  const send = mockResponse(t);

  await assert.rejects(decide(request, registry), /OLLAMA_ALLOWED_MODELS/);
  await assert.rejects(
    decide({ ...request, model: "tev1:0.8b" }, registry),
    /OLLAMA_ALLOWED_MODELS/,
  );
  await assert.rejects(
    decide({ ...request, provider: "typesafe" }, registry),
    /TYPESAFE_ALLOWED_MODELS/,
  );
  await assert.rejects(
    decide({ ...request, provider: "typesafe", model: "jev-denied" }, registry),
    /TYPESAFE_ALLOWED_MODELS/,
  );
  assert.equal(send.mock.callCount(), 0);

  assert.equal((await decide({ ...request, model: "nimble" }, registry)).model, "nimble");
  assert.equal(
    (await decide({ ...request, provider: "typesafe", model: "jev-approved" }, registry)).model,
    "jev-approved",
  );
  assert.equal(send.mock.callCount(), 2);
});

void test("local-only mode rejects cloud models on a loopback endpoint", async (t) => {
  const registry = createProviderRegistry({
    DECISION_LOCAL_ONLY: "true",
    OLLAMA_DECISION_MODEL: "clef:cloud",
    OLLAMA_ALLOWED_MODELS: "clef:cloud,clef:27b-cloud,nimble",
  });
  const send = mockResponse(t);
  await assert.rejects(decide(request, registry), /local-only/i);
  await assert.rejects(decide({ ...request, model: "clef:cloud" }, registry), /local-only/i);
  await assert.rejects(decide({ ...request, model: "clef:27b-cloud" }, registry), /local-only/i);
  assert.equal(send.mock.callCount(), 0);
  assert.equal((await decide({ ...request, model: "nimble" }, registry)).model, "nimble");
});

void test("local-only mode denies unapproved execution and skips non-local Ollama probes", async (t) => {
  const remote = createProviderRegistry({
    DECISION_LOCAL_ONLY: "true",
    DECISION_ALLOWED_PROVIDERS: "ollama,typesafe",
    OLLAMA_BASE_URL: "https://ollama.example.invalid",
    OLLAMA_ALLOWED_MODELS: "nimble",
    TYPESAFE_API_KEY: "fixture-key",
  });
  const withoutAllowlist = createProviderRegistry({ DECISION_LOCAL_ONLY: "true" });
  const send = mockResponse(t);
  await assert.rejects(decide(request, remote), /local-only/i);
  await assert.rejects(decide({ ...request, provider: "typesafe" }, remote), /local-only/i);
  await assert.rejects(decide(request, withoutAllowlist), /approved local Ollama model/i);
  assert.equal((await remote.getProvider("ollama").available()).ok, false);
  assert.equal(send.mock.callCount(), 0);
});

void test("Ollama URL and timeout settings are validated at startup", () => {
  for (const url of [
    "invalid",
    "ftp://localhost",
    "https://user:secret@localhost",
    "http://localhost/?",
  ]) {
    assert.throws(() => createProviderRegistry({ OLLAMA_BASE_URL: url }), /OLLAMA_BASE_URL/);
  }
  assert.throws(
    () => createProviderRegistry({ OLLAMA_BASE_URL: "http://127.example.invalid" }),
    /require HTTPS/,
  );
  assert.doesNotThrow(() =>
    createProviderRegistry({
      OLLAMA_BASE_URL: "http://ollama.example.invalid",
      OLLAMA_ALLOW_INSECURE_HTTP: "true",
    }),
  );
  assert.doesNotThrow(() => createProviderRegistry({ OLLAMA_BASE_URL: "http://[::1]:11434" }));
  for (const timeout of ["0", "1.5", "NaN", "2147483648"]) {
    assert.throws(
      () => createProviderRegistry({ OLLAMA_TIMEOUT_MS: timeout }),
      /OLLAMA_TIMEOUT_MS/,
    );
  }
});

void test("optional TypeSafe stays inactive without blocking the Ollama startup", async () => {
  const registry = createProviderRegistry({
    DECISION_ALLOWED_PROVIDERS: "ollama,typesafe",
    TYPESAFE_TIMEOUT_MS: "invalid",
  });
  assert.equal(registry.defaultProvider, "ollama");
  assert.deepEqual(await registry.getProvider("typesafe").available(), {
    ok: false,
    readiness: "not_configured",
    detail: "TYPESAFE_API_KEY is not configured.",
  });
});

void test("decision and batch requests reuse the caller's absolute deadline", async (t) => {
  const registry = createProviderRegistry({});
  const send = mockResponse(t);
  const before = { ...request, context: { deadlineAt: performance.now() - 1 } };
  await assert.rejects(decide(before, registry), { code: "timeout" });
  await assert.rejects(
    batchDecide(
      [request.state, request.state],
      { questions: request.questions, context: before.context },
      1,
      registry,
    ),
    { code: "timeout" },
  );
  assert.equal(send.mock.callCount(), 0);
});

void test("a short action-policy timeout is validated when the server starts", () => {
  const registry = createProviderRegistry({ DECISION_ACTION_POLICY_TIMEOUT_MS: "42" });
  assert.equal(registry.actionPolicyTimeoutMs, 42);
  assert.throws(
    () => createProviderRegistry({ DECISION_ACTION_POLICY_TIMEOUT_MS: "0" }),
    /DECISION_ACTION_POLICY_TIMEOUT_MS/,
  );
});

void test("action-policy failure mode is validated as a trusted startup setting", () => {
  assert.equal(createProviderRegistry({}).actionPolicyFailureMode, "native");
  for (const mode of ["native", "review", "block"]) {
    assert.equal(
      createProviderRegistry({ DECISION_ACTION_POLICY_FAILURE_MODE: mode }).actionPolicyFailureMode,
      mode,
    );
  }
  assert.throws(() => createProviderRegistry({ DECISION_ACTION_POLICY_FAILURE_MODE: "allow" }), {
    code: "configuration",
    message: /DECISION_ACTION_POLICY_FAILURE_MODE/,
  });
});
