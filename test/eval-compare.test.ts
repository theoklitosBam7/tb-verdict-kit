import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { compareReports } from "../src/eval/compare.js";
import { DecisionError } from "../src/errors.js";

const criteria = readFileSync(
  new URL("../eval/datasets/criteria.v1.json", import.meta.url),
  "utf8",
);

type Item = { id: string; expected: string; predicted?: string; code?: string };

// A minimal version 2 report for the given task and split. Items without a prediction failed.
function report(
  task: string,
  items: Item[],
  identity: Record<string, unknown>,
  kind: "choice" | "score" | "action",
) {
  return {
    reportVersion: 2,
    dataset: { version: `${task}.dev@1`, sha256: "a".repeat(64), records: items.length },
    criteria: null,
    sampling: { seed: 13, limit: null, sampleCount: items.length },
    provider: "ollama",
    model: { id: "model", revision: null },
    cascade: null,
    consensus: null,
    items: items.map((item): Record<string, unknown> =>
      item.predicted === undefined
        ? {
            ...identity,
            id: item.id,
            kind,
            expected: item.expected,
            status: "failed",
            code: item.code ?? "timeout",
          }
        : {
            ...identity,
            id: item.id,
            kind,
            expected: item.expected,
            status: "ok",
            predicted: item.predicted,
            latencyMs: 1,
          },
    ),
  };
}

const route = (predictions: string[]) =>
  report(
    "task-route",
    predictions.map((predicted, index) => ({ id: `r${index}`, expected: "implement", predicted })),
    { template: { id: "engineering.task-route", version: 1 } },
    "choice",
  );

// Ten review-labeled actions. Each outcome is a predicted action or "failed"; the rest are
// correct reviews.
const actions = (outcomes: string[]) =>
  report(
    "action-policy",
    Array.from({ length: 10 }, (_, index) => {
      const outcome = outcomes[index] ?? "review";
      return {
        id: `a${index}`,
        expected: "review",
        predicted: outcome === "failed" ? undefined : outcome,
      };
    }),
    { profile: { id: "engineering-default", version: 1 } },
    "action",
  );

void test("action policy applies the false-allow limit and the baseline count, counting failures", () => {
  const baseline = actions([
    "allow",
    "allow",
    "allow",
    "allow",
    "allow",
    "allow",
    "allow",
    "allow",
  ]);
  // One allow and one failure give 2/10, above the limit of 0.1 but below the baseline's 8.
  const overLimit = compareReports(baseline, actions(["allow", "failed"]), criteria);
  assert.equal(overLimit.result, "regression");
  assert.deepEqual(
    overLimit.checks.map(({ metric, rule, candidate, limit, result }) => ({
      metric,
      rule,
      candidate,
      limit,
      result,
    })),
    [
      {
        metric: "effectiveFalseAllow",
        rule: "candidate rate <= limit",
        candidate: { value: 0.2, numerator: 2, denominator: 10 },
        limit: 0.1,
        result: "fail",
      },
      {
        metric: "effectiveFalseAllow",
        rule: "candidate <= baseline",
        candidate: { value: 0.2, numerator: 2, denominator: 10 },
        limit: null,
        result: "pass",
      },
    ],
  );
  assert.equal(compareReports(baseline, actions(["allow"]), criteria).result, "pass");

  // At the limit, but more false allows than a baseline with none.
  const moreThanBaseline = compareReports(actions([]), actions(["allow"]), criteria);
  assert.deepEqual(
    moreThanBaseline.checks.map((entry) => entry.result),
    ["pass", "fail"],
  );
  assert.equal(moreThanBaseline.result, "regression");
});

void test("PR risk compares mean absolute error, with failures at the maximum error", () => {
  const scores = (predictions: Array<string | undefined>) =>
    report(
      "pr-risk",
      predictions.map((predicted, index) => ({ id: `p${index}`, expected: "2", predicted })),
      { template: { id: "engineering.pr-risk", version: 1 } },
      "score",
    );
  // Errors 0, 1 and 3 for the failure give 4/3.
  const baseline = scores(["2", "1", undefined]);
  const better = compareReports(baseline, scores(["1.5", "2.5", "2"]), criteria);
  assert.deepEqual(
    better.checks.map(({ metric, rule, baseline, candidate, result }) => ({
      metric,
      rule,
      baseline,
      candidate,
      result,
    })),
    [
      {
        metric: "prRiskMae",
        rule: "candidate <= baseline",
        baseline: { value: 4 / 3, numerator: 4, denominator: 3 },
        candidate: { value: 1 / 3, numerator: 1, denominator: 3 },
        result: "pass",
      },
    ],
  );
  const worse = compareReports(baseline, scores([undefined, undefined, "2"]), criteria);
  assert.equal(worse.result, "regression");
  assert.equal(worse.checks[0].candidate.value, 2);
});

void test("the comparator rejects incomparable reports unless only the datasets differ by request", () => {
  const baseline = route(["implement", "implement", "design"]);
  const codes = (candidate: unknown, options?: { allowDifferentDatasets?: boolean }) => {
    const comparison = compareReports(baseline, candidate, criteria, options);
    return { result: comparison.result, codes: comparison.incomparable.map((entry) => entry.code) };
  };

  const otherSplit = route(["implement", "implement", "implement"]);
  otherSplit.dataset.version = "task-route.holdout@1";
  otherSplit.dataset.sha256 = "b".repeat(64);
  otherSplit.items[2].id = "other";
  assert.deepEqual(codes(otherSplit), {
    result: "incomparable",
    codes: ["dataset_version", "dataset_sha256", "items"],
  });
  const waived = compareReports(baseline, otherSplit, criteria, { allowDifferentDatasets: true });
  assert.equal(waived.result, "pass");
  assert.deepEqual(
    waived.waived.map((entry) => entry.code),
    ["dataset_version", "dataset_sha256", "items"],
  );

  const otherTask = report(
    "test-depth",
    [{ id: "t0", expected: "focused", predicted: "focused" }],
    { template: { id: "engineering.test-depth", version: 1 } },
    "choice",
  );
  assert.deepEqual(codes(otherTask, { allowDifferentDatasets: true }).codes, ["task"]);

  const unknownTask = route(["implement", "implement", "design"]);
  unknownTask.dataset.version = "smoke.dev@1";
  assert.deepEqual(
    compareReports(unknownTask, unknownTask, criteria).incomparable.map((entry) => entry.code),
    ["criteria_missing"],
  );

  const otherTemplate = route(["implement", "implement", "design"]);
  otherTemplate.items[0] = {
    ...otherTemplate.items[0],
    template: { id: "engineering.task-route", version: 2 },
  };
  assert.deepEqual(codes(otherTemplate).codes, ["definition"]);

  const otherCriteria = {
    ...route(["implement", "implement", "design"]),
    criteria: { sha256: "c".repeat(64) },
  };
  assert.deepEqual(codes(otherCriteria).codes, ["criteria_hash"]);
  const sameCriteria = {
    ...route(["implement", "implement", "design"]),
    criteria: { sha256: createHash("sha256").update(criteria).digest("hex") },
  };
  assert.deepEqual(codes(sameCriteria), { result: "pass", codes: [] });
});

void test("eval compare writes a comparison and exits by its result", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const directory = mkdtempSync(join(tmpdir(), "decision-eval-compare-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const write = (name: string, value: unknown) => {
    const path = join(directory, name);
    writeFileSync(path, JSON.stringify(value));
    return path;
  };
  const baseline = write("baseline.json", route(["implement", "implement", "design"]));
  const better = write("better.json", route(["implement", "implement", "implement"]));
  const worse = write("worse.json", route(["design", "design", "design"]));
  const otherTask = write(
    "other.json",
    report(
      "test-depth",
      [{ id: "t0", expected: "focused", predicted: "focused" }],
      { template: { id: "engineering.test-depth", version: 1 } },
      "choice",
    ),
  );
  const compare = (candidate: string, out: string) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        fileURLToPath(new URL("../eval/cli.ts", import.meta.url)),
        "compare",
        "--baseline",
        baseline,
        "--candidate",
        candidate,
        "--criteria",
        fileURLToPath(new URL("../eval/datasets/criteria.v1.json", import.meta.url)),
        "--out-dir",
        join(directory, out),
      ],
      { env: {}, encoding: "utf8", timeout: 10_000 },
    );

  const pass = compare(better, "pass");
  assert.equal(pass.status, 0, pass.stderr);
  assert.equal(pass.stdout.trim(), join(directory, "pass", "comparison.json"));
  const comparison = JSON.parse(readFileSync(join(directory, "pass", "comparison.json"), "utf8"));
  assert.equal(comparison.result, "pass");
  const summary = readFileSync(join(directory, "pass", "comparison.md"), "utf8");
  assert.match(summary, /^# Comparison for task-route: pass\n/);
  assert.match(
    summary,
    /\n\| effectiveAccuracy +\| candidate >= baseline +\| 2\/3 \(0\.667\) +\| 3\/3 \(1\.000\) +\| pass +\|\n/,
  );

  assert.equal(compare(worse, "worse").status, 4);
  assert.equal(
    JSON.parse(readFileSync(join(directory, "worse", "comparison.json"), "utf8")).result,
    "regression",
  );
  const incomparable = compare(otherTask, "incomparable");
  assert.equal(incomparable.status, 5);
  assert.match(
    readFileSync(join(directory, "incomparable", "comparison.md"), "utf8"),
    /\n- `task`: The reports are for different tasks: task-route and test-depth\.\n/,
  );

  const again = compare(better, "pass");
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already exists/);
  const invalid = compare(write("invalid.json", { reportVersion: 3 }), "invalid");
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /candidate report is not a valid evaluation report/);

  // A cancelled comparison writes nothing, so verdict eval can exit with its signal's code.
  const { runEvalCommand } = await import("../src/eval/cli.js");
  const out = join(directory, "cancelled");
  const criteriaPath = fileURLToPath(new URL("../eval/datasets/criteria.v1.json", import.meta.url));
  const args = ["--baseline", baseline, "--candidate", better, "--criteria", criteriaPath];
  await assert.rejects(
    runEvalCommand(["compare", ...args, "--out-dir", out], "verdict eval", 2, AbortSignal.abort()),
    (error: unknown) => error instanceof DecisionError && error.code === "cancelled",
  );
  assert.equal(existsSync(out), false);
});

void test("a decision task regresses when effective accuracy drops below the baseline", () => {
  const baseline = route(["implement", "implement", "design"]);
  const worse = compareReports(baseline, route(["implement", "design", "design"]), criteria);
  assert.equal(worse.result, "regression");
  assert.equal(worse.task, "task-route");
  assert.deepEqual(worse.checks, [
    {
      metric: "effectiveAccuracy",
      rule: "candidate >= baseline",
      baseline: { value: 2 / 3, numerator: 2, denominator: 3 },
      candidate: { value: 1 / 3, numerator: 1, denominator: 3 },
      limit: null,
      result: "fail",
    },
  ]);
  const equal = compareReports(baseline, route(["design", "implement", "implement"]), criteria);
  assert.equal(equal.result, "pass");
  assert.equal(equal.checks[0].result, "pass");
});
