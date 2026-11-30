import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { decide } from "../src/decision.js";
import { getProvider, listProviders } from "../src/providers/index.js";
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

function setEnvironment(t: TestContext, values: NodeJS.ProcessEnv) {
  const environment = { TYPESAFE_TIMEOUT_MS: undefined, ...values };
  for (const [name, value] of Object.entries(environment)) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

void test("the removed community provider cannot be discovered or selected", async (t) => {
  setEnvironment(t, {
    DECISION_ALLOWED_PROVIDERS: "ollama,typesafe,jev",
    JEV_API_KEY: "legacy-test-key",
  });
  const send = t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(Response.json(typeSafeAnswer)),
  );

  await assert.rejects(decide({ ...request, provider: "jev" }), /Unknown decision provider 'jev'/);
  assert.deepEqual(
    listProviders().map(({ id }) => id),
    ["ollama", "typesafe"],
  );
  assert.equal(send.mock.callCount(), 0);
});

void test("the official provider sends the default model to TypeSafe", async (t) => {
  setEnvironment(t, {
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

  assert.deepEqual(await decide({ ...request, provider: "typesafe" }), {
    provider: "typesafe",
    ...typeSafeAnswer,
  });
});

void test("a TypeSafe call uses the configured model unless the caller overrides it", async (t) => {
  setEnvironment(t, {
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

  await decide(request);
  await decide({ ...request, model: "jev-override" });

  for (const [index, model] of ["jev-configured", "jev-override"].entries()) {
    assert.deepEqual(await requests[index].json(), { ...request, model });
  }
});

void test("a legacy Jev key does not configure TypeSafe", async (t) => {
  setEnvironment(t, {
    DECISION_ALLOWED_PROVIDERS: "typesafe",
    JEV_API_KEY: "legacy-test-key",
    TYPESAFE_API_KEY: undefined,
  });
  const send = t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(Response.json(typeSafeAnswer)),
  );

  await assert.rejects(decide({ ...request, provider: "typesafe" }), /TYPESAFE_API_KEY/);
  assert.equal((await getProvider("typesafe").available()).ok, false);
  assert.equal(send.mock.callCount(), 0);
});

void test("TypeSafe needs an explicit provider allowance when Ollama is the default", async (t) => {
  setEnvironment(t, {
    DECISION_PROVIDER: "ollama",
    DECISION_ALLOWED_PROVIDERS: undefined,
    TYPESAFE_API_KEY: "official-test-key",
  });
  const send = t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(Response.json(typeSafeAnswer)),
  );
  await assert.rejects(
    decide({ ...request, provider: "typesafe" }),
    /provider 'typesafe' is not allowed/,
  );
  assert.equal(send.mock.callCount(), 0);
});

void test("TypeSafe reports configuration without authenticating or running inference", async (t) => {
  setEnvironment(t, {
    DECISION_ALLOWED_PROVIDERS: "typesafe",
    TYPESAFE_API_KEY: "official-test-key",
  });
  const send = t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(Response.json(typeSafeAnswer)),
  );
  const status = await getProvider("typesafe").available();
  assert.equal(status.ok, true);
  assert.match(status.detail ?? "", /authentication.*unverified/i);
  assert.equal(send.mock.callCount(), 0);
});

void test("an invalid TypeSafe timeout fails before the provider sends a request", async (t) => {
  setEnvironment(t, {
    DECISION_ALLOWED_PROVIDERS: "typesafe",
    TYPESAFE_API_KEY: "official-test-key",
    TYPESAFE_TIMEOUT_MS: "0",
  });
  const send = t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(Response.json(typeSafeAnswer)),
  );
  assert.equal((await getProvider("typesafe").available()).ok, false);
  await assert.rejects(decide({ ...request, provider: "typesafe" }), /TYPESAFE_TIMEOUT_MS/);
  assert.equal(send.mock.callCount(), 0);
});

void test("a malformed TypeSafe key fails without appearing in diagnostics", async (t) => {
  setEnvironment(t, {
    DECISION_ALLOWED_PROVIDERS: "typesafe",
    TYPESAFE_API_KEY: "private-test-value\ninvalid",
  });
  const send = t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(Response.json(typeSafeAnswer)),
  );

  const status = await getProvider("typesafe").available();
  assert.equal(status.ok, false);
  assert.doesNotMatch(status.detail ?? "", /private-test-value/);
  await assert.rejects(decide({ ...request, provider: "typesafe" }), {
    message: "TYPESAFE_API_KEY must be a single ASCII token.",
  });
  assert.equal(send.mock.callCount(), 0);
});

void test("the official provider preserves choice, noul, score and usage", async (t) => {
  setEnvironment(t, {
    DECISION_ALLOWED_PROVIDERS: "typesafe",
    TYPESAFE_API_KEY: "official-test-key",
  });
  t.mock.method(globalThis, "fetch", () => Promise.resolve(Response.json(typeSafeResponse)));

  const result = await decide({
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
  });

  assert.deepEqual(result, { provider: "typesafe", ...typeSafeResponse });
});

void test("the official provider rejects incomplete answers", async (t) => {
  setEnvironment(t, {
    DECISION_ALLOWED_PROVIDERS: "typesafe",
    TYPESAFE_API_KEY: "official-test-key",
  });
  t.mock.method(globalThis, "fetch", () =>
    Promise.resolve(Response.json({ answers: { billing: { type: "noul" } } })),
  );
  await assert.rejects(decide({ ...request, provider: "typesafe" }), { code: "invalid_response" });
});
