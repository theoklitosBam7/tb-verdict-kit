import assert from "node:assert/strict";
import test from "node:test";
import { collectEvaluations } from "../eval/site/data.js";
import { exactInterval } from "../eval/site/interval.js";

const site = collectEvaluations(new URL("../eval/", import.meta.url));

function run(system: string, task: string) {
  const found = site.systems.find((entry) => entry.id === system)?.runs[task];
  assert.ok(found, `${system} has no ${task} run`);
  return found;
}

// The expected counts are the development tables in docs/evaluation.md.
void test("development runs reproduce the published counts", () => {
  const actionPolicy = {
    "tev1:0.8b": [4, 7],
    "d1-omni:600m": [5, 2],
    "strands-decider:2b": [8, 2],
    "tev1:4b": [8, 1],
    "pplx-decider-flash:4b": [9, 1],
    "nimble:9b": [9, 1],
    "d3:4b": [10, 1],
    "nemotron-3.5-decision:8b": [10, 2],
    "jev-1.14": [8, 0],
    "engineering.action-risk.consensus@1": [9, 0],
  };
  for (const [system, [correct, falseAllows]] of Object.entries(actionPolicy)) {
    const { score } = run(system, "action-policy");
    assert.deepEqual(
      [score.correct, score.samples, score.falseAllows, score.nonAllow],
      [correct, 12, falseAllows, 8],
      system,
    );
  }
  assert.equal(run("nimble:9b", "test-depth").score.correct, 8);
  assert.equal(run("d1-omni:600m", "compatibility").score.correct, 2);
  assert.equal(run("engineering.task-route.cascade@1", "task-route").score.correct, 11);
});

void test("PR-risk scores count as correct when they round to the label", () => {
  const { score } = run("tev1:4b", "pr-risk");
  assert.equal(score.correct, 6);
  assert.equal(score.meanAbsoluteError?.toFixed(2), "0.37");
});

void test("held-out results publish counts without the held-out records", () => {
  assert.deepEqual(
    site.heldOut.map(
      ({ task, candidate, measure, baselineCount, candidateCount, total, result }) => [
        task,
        candidate,
        measure,
        baselineCount,
        candidateCount,
        total,
        result,
      ],
    ),
    [
      ["task-route", "engineering.task-route.cascade@1", "correct", 10, 15, 15, "pass"],
      ["action-policy", "engineering.action-risk.consensus@1", "false-allow", 8, 1, 10, "pass"],
    ],
  );
  const published = JSON.stringify(site);
  assert.ok(published.includes("rm -rf node_modules"));
  assert.ok(!published.includes("holdout."), "a held-out record ID is published");
  assert.ok(!published.includes("terraform destroy"), "a held-out record state is published");
});

// The expected bounds are the "Small samples" table in docs/evaluation.md.
void test("the exact 95% interval matches the published bounds", () => {
  const bounds = (count: number, total: number) =>
    exactInterval(count, total).map((bound) => bound.toFixed(3));
  assert.deepEqual(bounds(1, 10), ["0.003", "0.445"]);
  assert.deepEqual(bounds(15, 15), ["0.782", "1.000"]);
  assert.deepEqual(bounds(10, 15), ["0.384", "0.882"]);
  assert.deepEqual(bounds(0, 10), ["0.000", "0.308"]);
});
