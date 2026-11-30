import assert from "node:assert/strict";
import test from "node:test";

import { decide } from "../src/decision.js";
import { createProviderRegistry } from "../src/providers/index.js";
import type { DecisionRequest } from "../src/types.js";
import { typeSafeResponse } from "./fixtures/providers/typesafe.js";

const request: DecisionRequest = {
  state: "I was charged twice.",
  questions: { billing: { type: "noul", instructions: "Is this about billing?" } },
};

const typeSafeAnswer = {
  model: "jev-latest",
  answers: { billing: { type: "noul", noul: 0.98 } },
  usage: { input_tokens: 120, output_tokens: 12 },
};

void test("the removed community provider cannot be discovered or selected", async (t) => {
  const registry = createProviderRegistry({
    DECISION_ALLOWED_PROVIDERS: "ollama,typesafe",
    JEV_API_KEY: "legacy-test-key",
  });
  const send = t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(Response.json(typeSafeAnswer)),
  );

  await assert.rejects(
    decide({ ...request, provider: "jev" }, registry),
    /Unknown decision provider 'jev'/,
  );
  assert.deepEqual(
    registry.listProviders().map(({ id }) => id),
    ["ollama", "typesafe"],
  );
  assert.equal(send.mock.callCount(), 0);
});

void test("the official provider sends the default model to TypeSafe", async (t) => {
  const registry = createProviderRegistry({
    DECISION_PROVIDER: "ollama",
    DECISION_ALLOWED_PROVIDERS: "ollama,typesafe",
    TYPESAFE_API_KEY: "official-test-key",
    TYPESAFE_DECISION_MODEL: undefined,
    TYPESAFE_TIMEOUT_MS: undefined,
  });
  t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    const outbound = new Request(input, init);
    assert.equal(outbound.url, "https://api.typesafe.ai/v1/systemone");
    assert.equal(outbound.method, "POST");
    assert.equal(outbound.headers.get("authorization"), "Bearer official-test-key");
    assert.equal(outbound.redirect, "error");
    assert.deepEqual(await outbound.json(), { ...request, model: "jev-latest" });
    return Response.json(typeSafeAnswer);
  });

  const result = await decide(
    { ...request, provider: "typesafe", context: { signal: new AbortController().signal } },
    registry,
  );
  assert.deepEqual(result, {
    provider: "typesafe",
    ...typeSafeAnswer,
  });
});

void test("a TypeSafe call uses the configured model unless the caller overrides it", async (t) => {
  const registry = createProviderRegistry({
    DECISION_PROVIDER: "typesafe",
    DECISION_ALLOWED_PROVIDERS: undefined,
    TYPESAFE_API_KEY: "official-test-key",
    TYPESAFE_DECISION_MODEL: "jev-configured",
  });
  const requests: Request[] = [];
  t.mock.method(globalThis, "fetch", (input: string, init: RequestInit) => {
    const outbound = new Request(input, init);
    assert.equal(outbound.url, "https://api.typesafe.ai/v1/systemone");
    requests.push(outbound);
    return Promise.resolve(Response.json(typeSafeAnswer));
  });

  await decide(request, registry);
  await decide({ ...request, model: "jev-override" }, registry);

  for (const [index, model] of ["jev-configured", "jev-override"].entries()) {
    assert.deepEqual(await requests[index].json(), { ...request, model });
  }
});

void test("a legacy Jev key does not configure TypeSafe", async (t) => {
  const registry = createProviderRegistry({
    DECISION_ALLOWED_PROVIDERS: "ollama,typesafe",
    JEV_API_KEY: "legacy-test-key",
    TYPESAFE_API_KEY: undefined,
  });
  const send = t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(Response.json(typeSafeAnswer)),
  );

  await assert.rejects(decide({ ...request, provider: "typesafe" }, registry), /TYPESAFE_API_KEY/);
  assert.equal((await registry.getProvider("typesafe").available()).ok, false);
  assert.equal(send.mock.callCount(), 0);
});

void test("TypeSafe needs an explicit provider allowance when Ollama is the default", async (t) => {
  const registry = createProviderRegistry({
    DECISION_PROVIDER: "ollama",
    DECISION_ALLOWED_PROVIDERS: undefined,
    TYPESAFE_API_KEY: "official-test-key",
  });
  const send = t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(Response.json(typeSafeAnswer)),
  );
  await assert.rejects(
    decide({ ...request, provider: "typesafe" }, registry),
    /provider 'typesafe' is not allowed/,
  );
  assert.equal(send.mock.callCount(), 0);
});

void test("TypeSafe reports configuration without authenticating or running inference", async (t) => {
  const registry = createProviderRegistry({
    DECISION_ALLOWED_PROVIDERS: "ollama,typesafe",
    TYPESAFE_API_KEY: "official-test-key",
  });
  const send = t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(Response.json(typeSafeAnswer)),
  );
  const status = await registry.getProvider("typesafe").available();
  assert.equal(status.ok, true);
  assert.match(status.detail ?? "", /authentication.*unverified/i);
  assert.equal(send.mock.callCount(), 0);
});

void test("invalid active TypeSafe settings fail at startup without including secrets", () => {
  const settings = {
    DECISION_ALLOWED_PROVIDERS: "ollama,typesafe",
    TYPESAFE_API_KEY: "official-test-key",
  };
  assert.throws(
    () => createProviderRegistry({ ...settings, TYPESAFE_TIMEOUT_MS: "0" }),
    /TYPESAFE_TIMEOUT_MS/,
  );
  assert.throws(
    () => createProviderRegistry({ ...settings, TYPESAFE_API_KEY: "private-test-value\ninvalid" }),
    { message: "TYPESAFE_API_KEY must be a single ASCII token." },
  );
});

void test("the official provider preserves choice, noul, score and usage", async (t) => {
  const registry = createProviderRegistry({
    DECISION_ALLOWED_PROVIDERS: "ollama,typesafe",
    TYPESAFE_API_KEY: "official-test-key",
  });
  t.mock.method(globalThis, "fetch", () => Promise.resolve(Response.json(typeSafeResponse)));

  const result = await decide(
    {
      ...request,
      provider: "typesafe",
      questions: {
        route: {
          type: "choice",
          instructions: "Which team should handle this?",
          criteria: { billing: null, support: null },
        },
        refund: { type: "noul", instructions: "Was there a double charge?" },
        urgency: {
          type: "score",
          instructions: "How urgent is this issue?",
          criteria: ["Routine", "Soon", "Immediate"],
        },
      },
    },
    registry,
  );

  assert.deepEqual(result, { provider: "typesafe", ...typeSafeResponse });
});

void test("the official provider rejects incomplete answers", async (t) => {
  const registry = createProviderRegistry({
    DECISION_ALLOWED_PROVIDERS: "ollama,typesafe",
    TYPESAFE_API_KEY: "official-test-key",
  });
  t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(Response.json({ answers: { billing: { type: "noul" } } })),
  );
  await assert.rejects(decide({ ...request, provider: "typesafe" }, registry), {
    code: "invalid_response",
  });
});
