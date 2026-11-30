import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createProviderRegistry } from "../src/providers/index.js";

const digest = "b661d5650816a4c1f1c0a8e2d3f4b5a6c7d8e9f0a1b2c3d4e5f6a7b8c9d0e1f2";

function tags(models: object[]) {
  return { models };
}

function mockFetch(t: TestContext, respond: (url: string, init: RequestInit) => Promise<Response>) {
  return t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) =>
    respond(String(url), init),
  );
}

function ollama(env: NodeJS.ProcessEnv = {}) {
  return createProviderRegistry({ OLLAMA_DECISION_MODEL: "tev1:0.8b", ...env }).getProvider(
    "ollama",
  );
}

function typesafe(env: NodeJS.ProcessEnv = {}) {
  return createProviderRegistry({
    DECISION_ALLOWED_PROVIDERS: "ollama,typesafe",
    TYPESAFE_API_KEY: "official-test-key",
    ...env,
  }).getProvider("typesafe");
}

void test("Ollama discovery reports approved models, their revisions and decision support", async (t) => {
  const fetch = mockFetch(t, async () =>
    Response.json(
      tags([
        { name: "tev1:0.8b", model: "tev1:0.8b", digest, capabilities: ["decision"] },
        { name: "private-model:2b", digest: "f".repeat(64), capabilities: ["decision"] },
        { name: "nimble:latest", digest: "a".repeat(64), capabilities: ["completion"] },
        { name: "bad-digest", digest: "private-revision", capabilities: ["decision"] },
      ]),
    ),
  );
  const status = await ollama({
    OLLAMA_ALLOWED_MODELS: "tev1:0.8b,nimble,missing:1b,clef:cloud,bad-digest",
  }).available();

  assert.deepEqual(status, {
    ok: true,
    readiness: "ready",
    questionTypes: ["choice", "noul", "score"],
    models: [
      { name: "tev1:0.8b", default: true, status: "ready", locality: "local", revision: digest },
      {
        name: "nimble",
        default: false,
        status: "unsupported",
        locality: "local",
        revision: "a".repeat(64),
      },
      { name: "missing:1b", default: false, status: "missing", locality: "local" },
      { name: "clef:cloud", default: false, status: "missing", locality: "non-local" },
      { name: "bad-digest", default: false, status: "ready", locality: "local" },
    ],
  });
  assert.equal(fetch.mock.callCount(), 1);
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, "http://127.0.0.1:11434/api/tags");
  assert.equal(init?.method ?? "GET", "GET");
  assert.equal(init?.redirect, "error");
  assert.doesNotMatch(JSON.stringify(status), /private-model/);
});

void test("Ollama readiness follows the default model and stays unknown without proof", async (t) => {
  let models: object[] = [];
  mockFetch(t, async () => Response.json(tags(models)));
  const cases: Array<[object[], string]> = [
    [[], "model_missing"],
    [[{ name: "tev1:0.8b", digest, capabilities: ["completion"] }], "model_unsupported"],
    [[{ name: "tev1:0.8b", digest }], "unknown"],
  ];
  for (const [installed, readiness] of cases) {
    models = installed;
    const status = await ollama().available();
    assert.equal(status.readiness, readiness, JSON.stringify(installed));
    assert.equal(status.ok, true);
    assert.equal(status.models?.length, 1);
  }
  models = [{ name: "tev1:0.8b", digest, capabilities: ["decision"] }];
  const excluded = await ollama({ OLLAMA_ALLOWED_MODELS: "nimble" }).available();
  assert.equal(excluded.readiness, "not_configured");
  assert.equal(excluded.ok, false);
});

void test("Ollama discovery distinguishes an unavailable endpoint from an unexpected response", async (t) => {
  let respond: () => Promise<Response> = () => Promise.reject(new Error("private detail"));
  mockFetch(t, () => respond());
  const unreachable = await ollama().available();
  assert.equal(unreachable.ok, false);
  assert.equal(unreachable.readiness, "unreachable");
  assert.doesNotMatch(JSON.stringify(unreachable), /private detail/);

  respond = async () => new Response("", { status: 503 });
  assert.equal((await ollama().available()).readiness, "unreachable");

  respond = async () => Response.json({ unexpected: true });
  const unknown = await ollama().available();
  assert.equal(unknown.ok, true);
  assert.equal(unknown.readiness, "unknown");
});

void test("a stalled discovery probe times out and repeated probes reuse a recent result", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const fetch = mockFetch(
    t,
    (_url, init) =>
      new Promise((_resolve, reject) =>
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
      ),
  );
  const provider = ollama();
  const pending = provider.available();
  t.mock.timers.tick(2_000);
  assert.equal((await pending).readiness, "unreachable");

  const cached = provider.available();
  t.mock.timers.tick(2_000);
  assert.equal((await cached).readiness, "unreachable");
  assert.equal(fetch.mock.callCount(), 1);
  t.mock.timers.tick(10_000);
  const retry = provider.available();
  t.mock.timers.tick(2_000);
  await retry;
  assert.equal(fetch.mock.callCount(), 2);
});

void test("callers can stop waiting without cancelling a shared discovery probe", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => 100);
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  const fetch = mockFetch(t, () => promise);
  const controller = new AbortController();
  const provider = ollama();
  const kept = provider.available();
  const cancelled = assert.rejects(provider.available(controller.signal), { code: "cancelled" });
  const expired = assert.rejects(provider.available(undefined, performance.now() + 50), {
    code: "timeout",
  });
  controller.abort();
  t.mock.timers.tick(50);
  assert.equal(
    await Promise.race([
      Promise.all([cancelled, expired]).then(() => "stopped"),
      new Promise((done) => setImmediate(() => done("still waiting"))),
    ]),
    "stopped",
  );
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(fetch.mock.calls[0].arguments[1]?.signal?.aborted, false);
  resolve(Response.json(tags([{ name: "tev1:0.8b", capabilities: ["decision"] }])));
  assert.equal((await kept).readiness, "ready");
});

void test("discovery keeps denied providers inactive without probing them", async (t) => {
  const fetch = mockFetch(t, async () => Response.json({ models: [{ name: "jev-latest" }] }));
  const registry = createProviderRegistry({
    DECISION_ALLOWED_PROVIDERS: "ollama",
    TYPESAFE_API_KEY: "unused",
  });
  const denied = registry.listProviders().find(({ id }) => id === "typesafe");
  assert.ok(denied);
  assert.equal((await denied.available()).readiness, "not_configured");
  assert.equal(fetch.mock.callCount(), 0);
});

void test("local-only discovery omits non-local overrides", async (t) => {
  mockFetch(t, async () =>
    Response.json(
      tags([
        { name: "tev1:0.8b", capabilities: ["decision"] },
        { name: "clef:cloud", capabilities: ["decision"] },
      ]),
    ),
  );
  const status = await ollama({
    DECISION_LOCAL_ONLY: "true",
    OLLAMA_ALLOWED_MODELS: "tev1:0.8b,clef:cloud",
  }).available();
  assert.deepEqual(
    status.models?.map(({ name }) => name),
    ["tev1:0.8b"],
  );
});

void test("local-only mode reports a non-local default model as not configured", async (t) => {
  const fetch = mockFetch(t, async () =>
    Response.json(tags([{ name: "clef:cloud", digest, capabilities: ["decision"] }])),
  );
  const status = await ollama({
    DECISION_LOCAL_ONLY: "true",
    OLLAMA_DECISION_MODEL: "clef:cloud",
  }).available();
  assert.equal(status.readiness, "not_configured");
  assert.equal(status.ok, false);
  assert.equal(fetch.mock.callCount(), 0);
});

void test("TypeSafe discovery lists approved account models from the official origin", async (t) => {
  const fetch = mockFetch(t, async () =>
    Response.json({
      models: [
        { name: "jev-latest", description: "General.", release_date: "2026-09-15" },
        { name: "jev-private", description: "Other.", release_date: "2026-10-01" },
      ],
    }),
  );
  const status = await typesafe({ TYPESAFE_ALLOWED_MODELS: "jev-latest,jev-2" }).available();
  assert.deepEqual(status, {
    ok: true,
    readiness: "ready",
    questionTypes: ["choice", "noul", "score"],
    models: [
      { name: "jev-latest", default: true, status: "ready", locality: "non-local" },
      { name: "jev-2", default: false, status: "missing", locality: "non-local" },
    ],
  });
  const [url, init] = fetch.mock.calls[0].arguments;
  assert.equal(url, "https://api.typesafe.ai/v1/models");
  assert.equal(init?.method ?? "GET", "GET");
  assert.equal(new Headers(init?.headers).get("authorization"), "Bearer official-test-key");
  assert.equal(init?.redirect, "error");
  assert.doesNotMatch(JSON.stringify(status), /jev-private/);
});

void test("TypeSafe discovery separates authentication, availability and configuration", async (t) => {
  let status = 401;
  const fetch = mockFetch(t, async () => new Response("bad key official-test-key", { status }));
  for (const [code, readiness] of [
    [401, "unauthenticated"],
    [403, "unauthenticated"],
    [503, "unreachable"],
    [400, "unknown"],
  ] as const) {
    status = code;
    const result = await typesafe().available();
    assert.equal(result.readiness, readiness, String(code));
    assert.equal(result.ok, false, String(code));
    assert.doesNotMatch(JSON.stringify(result), /official-test-key/);
  }
  const calls = fetch.mock.callCount();
  const inactive = await createProviderRegistry({
    DECISION_ALLOWED_PROVIDERS: "ollama,typesafe",
  })
    .getProvider("typesafe")
    .available();
  assert.equal(inactive.readiness, "not_configured");
  assert.equal(fetch.mock.callCount(), calls);
});
