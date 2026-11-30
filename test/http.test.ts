import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";

import { postJson } from "../src/http.js";

const url = "https://provider.example.invalid/decide";

function deferredStart() {
  let notify = () => {};
  const ready = new Promise<void>((resolve) => {
    notify = resolve;
  });
  return { notify, ready };
}

void test("a pre-cancelled request never reaches fetch", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  const caller = new AbortController();
  caller.abort(new Error("private cancellation reason"));

  await assert.rejects(postJson("test", url, {}, { context: { signal: caller.signal } }), {
    code: "cancelled",
    message: "test request was cancelled.",
  });
  assert.equal(fetch.mock.callCount(), 0);
});

void test("cancellation aborts an in-flight fetch without exposing the caller reason", async (t) => {
  const started = deferredStart();
  t.mock.method(globalThis, "fetch", (_url: string, options: RequestInit) => {
    const signal = options.signal;
    assert.ok(signal);
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
      started.notify();
    });
  });
  const caller = new AbortController();
  const rejected = assert.rejects(
    postJson("test", url, {}, { context: { signal: caller.signal }, timeoutMs: 100 }),
    { code: "cancelled", message: "test request was cancelled." },
  );
  await started.ready;
  caller.abort("private cancellation reason");
  await rejected;
});

void test("cancellation releases a pending response read", async (t) => {
  const started = deferredStart();
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        streamController = controller;
      },
      pull() {
        started.notify();
      },
      cancel() {
        cancelled = true;
      },
    },
    { highWaterMark: 0 },
  );
  t.mock.method(globalThis, "fetch", async () => new Response(body));
  const caller = new AbortController();
  const rejected = assert.rejects(
    postJson("test", url, {}, { context: { signal: caller.signal } }),
    { code: "cancelled" },
  );
  await started.ready;
  caller.abort();
  const fallback = setTimeout(() => streamController?.close(), 200);
  try {
    await rejected;
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
  } finally {
    clearTimeout(fallback);
  }
});

void test("an expired deadline cannot start a new fetch", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  await assert.rejects(
    postJson("test", url, {}, { context: { deadlineAt: performance.now() - 1 } }),
    { code: "timeout" },
  );
  assert.equal(fetch.mock.callCount(), 0);
});

void test("upstream errors have stable codes and omit raw transport and response details", async (t) => {
  t.mock.method(globalThis, "fetch", () => Promise.reject(new Error("private transport detail")));
  await assert.rejects(postJson("test", url, {}), {
    code: "transport",
    message: "test request failed before a valid response was received.",
  });
  t.mock.restoreAll();
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("private response body", { status: 429 }),
  );
  await assert.rejects(postJson("test", url, {}), {
    code: "http",
    status: 429,
    message: "test request failed with HTTP 429.",
  });
});

void test("successful requests dispose the provider timer and caller abort listener", async (t) => {
  const caller = new AbortController();
  const setTimer = t.mock.method(globalThis, "setTimeout");
  const clearTimer = t.mock.method(globalThis, "clearTimeout");
  t.mock.method(globalThis, "fetch", async () => Response.json({}));

  assert.deepEqual(await postJson("test", url, {}, { context: { signal: caller.signal } }), {});
  assert.deepEqual(getEventListeners(caller.signal, "abort"), []);
  const timer = setTimer.mock.calls[0].result;
  assert.ok(clearTimer.mock.calls.some(({ arguments: [cleared] }) => cleared === timer));
});

void test("a provider timeout limits a caller's longer deadline", async (t) => {
  t.mock.method(globalThis, "fetch", (_url: string, options: RequestInit) => {
    const signal = options.signal;
    assert.ok(signal);
    return new Promise<Response>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  });
  await assert.rejects(
    postJson(
      "test",
      url,
      {},
      { timeoutMs: 10, context: { deadlineAt: performance.now() + 5_000 } },
    ),
    { code: "timeout" },
  );
});

void test("an oversized request never reaches fetch", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}));
  await assert.rejects(postJson("test", url, { state: "fixture" }, { maxRequestBytes: 8 }), {
    code: "invalid_request",
    message: "test request exceeded 8 bytes.",
  });
  assert.equal(fetch.mock.callCount(), 0);
});

void test("a malformed success response stays a sanitized response error", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response("private malformed body"));
  await assert.rejects(postJson("test", url, {}), {
    code: "invalid_response",
    message: "test returned a non-JSON response.",
  });
});

void test("HTTP errors carry the provider's Retry-After delay", async (t) => {
  const { DecisionProviderError, postJson } = await import("../src/http.js");
  let header = "3";
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("", { status: 429, headers: { "Retry-After": header } }),
  );
  const retryAfter = async () => {
    const error = await postJson("fixture", "https://example.invalid", {}).catch((e) => e);
    assert.ok(error instanceof DecisionProviderError);
    assert.equal(error.status, 429);
    return error.retryAfterMs;
  };
  assert.equal(await retryAfter(), 3_000);
  header = new Date(Date.now() + 60_000).toUTCString();
  const fromDate = await retryAfter();
  assert.ok(fromDate !== undefined && fromDate > 58_000 && fromDate <= 60_000, String(fromDate));
  header = "soon";
  assert.equal(await retryAfter(), undefined);
});
