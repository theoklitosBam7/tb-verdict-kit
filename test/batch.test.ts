import assert from "node:assert/strict";
import test from "node:test";
import { batchDecide, decide } from "../src/decision.js";
import { createProviderRegistry } from "../src/providers/index.js";
import type { DecisionProvider, DecisionRequest, DecisionResponse } from "../src/types.js";

const questions = { flag: { type: "noul", instructions: "Set the flag?" } } as const;

function response(): DecisionResponse {
  return { provider: "ollama", answers: { flag: { type: "noul", noul: 0.1 } } };
}

function registryWith(decide: DecisionProvider["decide"]) {
  const provider = {
    id: "ollama",
    description: "fixture",
    available: async () => ({ ok: true }),
    decide,
  };
  return { ...createProviderRegistry({}), getProvider: () => provider };
}

void test("provider work across requests has eight active slots and 32 waiting slots", async () => {
  let started = 0;
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const registry = registryWith(async () => {
    started++;
    await held;
    return response();
  });
  const run = (state: number) => decide({ state, questions } satisfies DecisionRequest, registry);
  const admitted = Array.from({ length: 40 }, (_, index) => run(index));
  const extra = run(40);
  try {
    assert.equal(started, 8);
    await assert.rejects(extra, { code: "overload" });
  } finally {
    release();
    await Promise.allSettled([...admitted, extra]);
  }
  assert.equal(started, 40);
});

void test("partial batches report ordered successes and sanitized errors after out-of-order completion", async () => {
  const complete = new Map<number, () => void>();
  const registry = registryWith(
    ({ state }) =>
      new Promise((resolve, reject) => {
        assert.ok(typeof state === "number");
        complete.set(state, () => {
          if (state === 1) reject(new Error("private provider text"));
          else resolve({ ...response(), usage: state });
        });
      }),
  );
  const pending = batchDecide([0, 1, 2], { questions }, 3, registry, "partial");
  const outcome = Promise.allSettled([pending]);
  for (const index of [2, 1, 0]) complete.get(index)?.();

  assert.deepEqual(await outcome, [
    {
      status: "fulfilled",
      value: [
        { index: 0, status: "ok", result: { ...response(), usage: 0 } },
        { index: 1, status: "error", code: "internal" },
        { index: 2, status: "ok", result: { ...response(), usage: 2 } },
      ],
    },
  ]);
});

void test("fail-fast removes its queued items before the failed provider slot is reused", async () => {
  let release = () => {};
  let fail = (_error: Error) => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const failure = new Promise<DecisionResponse>((_, reject) => {
    fail = reject;
  });
  const seen: unknown[] = [];
  const registry = registryWith(async ({ state }) => {
    seen.push(state);
    if (state === "fail") return failure;
    if (state === "held") await held;
    return response();
  });

  const blockers = Array.from({ length: 7 }, () => decide({ state: "held", questions }, registry));
  try {
    const batch = batchDecide(["fail", "waiting-1", "waiting-2"], { questions }, 3, registry);
    const check = assert.rejects(batch, { message: "first provider error" });
    fail(new Error("first provider error"));
    await check;
    assert.deepEqual(seen, [...Array(7).fill("held"), "fail"]);
  } finally {
    release();
    await Promise.allSettled(blockers);
  }
});

void test("queued cancellation and expiry remove work before it can reach the provider", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen: unknown[] = [];
  const registry = registryWith(async ({ state }) => {
    seen.push(state);
    if (state === "held") await held;
    return response();
  });
  const blockers = Array.from({ length: 8 }, () => decide({ state: "held", questions }, registry));
  const abort = new AbortController();
  const cancelled = decide(
    { state: "cancelled", questions, context: { signal: abort.signal } },
    registry,
  );
  const expired = decide(
    { state: "expired", questions, context: { deadlineAt: performance.now() + 10 } },
    registry,
  );
  const after = decide({ state: "after", questions }, registry);
  try {
    const rejected = Promise.all([
      assert.rejects(cancelled, { code: "cancelled" }),
      assert.rejects(expired, { code: "timeout" }),
    ]);
    abort.abort("private cancellation reason");
    await rejected;
    assert.deepEqual(seen, Array(8).fill("held"));
  } finally {
    release();
    await Promise.allSettled([...blockers, cancelled, expired, after]);
  }
  assert.deepEqual(seen, [...Array(8).fill("held"), "after"]);
});

void test("queue saturation reports overload at the affected partial batch index", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen: unknown[] = [];
  const registry = registryWith(async ({ state }) => {
    seen.push(state);
    if (state === "held") await held;
    return response();
  });
  const blockers = Array.from({ length: 39 }, () => decide({ state: "held", questions }, registry));
  const batch = batchDecide(["queued", "overflow"], { questions }, 2, registry, "partial");
  release();
  try {
    assert.deepEqual(await batch, [
      { index: 0, status: "ok", result: response() },
      { index: 1, status: "error", code: "overload" },
    ]);
    assert.deepEqual(seen, [...Array(39).fill("held"), "queued"]);
  } finally {
    await Promise.allSettled(blockers);
  }
});

void test("cancelling an active partial batch returns indexed cancellations without dispatching later items", async () => {
  let finish = () => {};
  const held = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let seenSignal: AbortSignal | undefined;
  const seen: unknown[] = [];
  const registry = registryWith(async ({ state, context }) => {
    seen.push(state);
    seenSignal = context?.signal;
    await held;
    throw new Error("late provider rejection");
  });
  const abort = new AbortController();
  const batch = batchDecide(
    [0, 1, 2],
    { questions, context: { signal: abort.signal } },
    1,
    registry,
    "partial",
  );
  try {
    abort.abort();
    assert.equal(seenSignal?.aborted, true);
    assert.deepEqual(
      await batch,
      [0, 1, 2].map((index) => ({ index, status: "error", code: "cancelled" })),
    );
    assert.deepEqual(seen, [0]);
  } finally {
    finish();
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
});

void test("fail-fast cancels active peers and preserves the first error", async () => {
  let fail = (_error: Error) => {};
  const failure = new Promise<DecisionResponse>((_, reject) => {
    fail = reject;
  });
  const seen: unknown[] = [];
  let peerSignal: AbortSignal | undefined;
  const registry = registryWith(async ({ state, context }) => {
    seen.push(state);
    if (state === "fail") return failure;
    peerSignal = context?.signal;
    return new Promise((resolve, reject) => {
      if (!peerSignal) return resolve(response());
      peerSignal.addEventListener("abort", () => reject(new Error("peer cancellation")), {
        once: true,
      });
    });
  });
  const batch = batchDecide(["fail", "peer", "later"], { questions }, 2, registry);
  const check = assert.rejects(batch, { message: "first error" });
  fail(new Error("first error"));
  await check;
  assert.equal(peerSignal?.aborted, true);
  assert.deepEqual(seen, ["fail", "peer"]);
});

void test("outcomes over the aggregate byte budget become indexed output errors", async () => {
  const usage = "a".repeat(900_000);
  const registry = registryWith(async ({ state }) => ({
    ...response(),
    usage: state === "small" ? "ok" : state === "oversized" ? usage + usage : usage,
  }));
  const states = [0, 1, 2, 3, 4, "oversized", "small"];
  const result = await batchDecide(states, { questions }, 3, registry, "partial");
  assert.deepEqual(
    result.map(({ index, status, ...item }) => ({
      index,
      status,
      code: "code" in item ? item.code : undefined,
    })),
    [
      ...[0, 1, 2, 3].map((index) => ({ index, status: "ok", code: undefined })),
      { index: 4, status: "error", code: "output_limit" },
      { index: 5, status: "error", code: "output_limit" },
      { index: 6, status: "ok", code: undefined },
    ],
  );
  await assert.rejects(batchDecide(states, { questions }, 2, registry), { code: "output_limit" });
});

void test("an expired queued request releases capacity before its timer callback runs", async (t) => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const seen: unknown[] = [];
  const registry = registryWith(async ({ state }) => {
    seen.push(state);
    if (state === "held") await held;
    return response();
  });
  const blockers = Array.from({ length: 39 }, () => decide({ state: "held", questions }, registry));
  const expired = decide({ state: "expired", questions, context: { deadlineAt: 150 } }, registry);
  const checkExpiry = assert.rejects(expired, { code: "timeout" });
  now = 200;
  const later = decide({ state: "later", questions }, registry);
  release();
  try {
    await checkExpiry;
    assert.deepEqual(await later, response());
    assert.deepEqual(seen, [...Array(39).fill("held"), "later"]);
  } finally {
    await Promise.allSettled([...blockers, later, checkExpiry]);
  }
});

void test("later batch items retain the original provider deadline", async (t) => {
  let now = 100;
  t.mock.method(performance, "now", () => now);
  const deadlines: Array<number | undefined> = [];
  const registry = registryWith(async ({ state, context }) => {
    deadlines.push(context?.deadlineAt);
    now = state === 0 ? 200 : 31_000;
    return response();
  });

  assert.deepEqual(await batchDecide([0, 1, 2], { questions }, 1, registry, "partial"), [
    { index: 0, status: "ok", result: response() },
    { index: 1, status: "error", code: "timeout" },
    { index: 2, status: "error", code: "timeout" },
  ]);
  assert.deepEqual(deadlines, [30_100, 30_100]);
});
