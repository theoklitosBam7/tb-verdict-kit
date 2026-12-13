import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { runEvaluation } from "../src/eval/runner.js";
import { parseDataset } from "../src/eval/schema.js";
import { createProviderRegistry } from "../src/providers/index.js";

const directory = new URL("../eval/datasets/", import.meta.url);
const criteria = JSON.parse(readFileSync(new URL("criteria.v1.json", directory), "utf8")) as {
  tasks: Record<
    string,
    {
      holdout_minimum: {
        records: number;
        classes?: string[];
        per_class?: number;
        non_allow?: number;
      };
    }
  >;
};
const fileName = /^([a-z][a-z0-9-]*)\.(dev|holdout)\.v(\d+)\.jsonl$/;

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

const datasets = readdirSync(directory)
  .filter((name) => name.endsWith(".jsonl"))
  .map((name) => {
    const match = fileName.exec(name);
    assert.ok(match, `${name} must be named <task>.<dev|holdout>.v<version>.jsonl`);
    const [, task, split, version] = match;
    const text = readFileSync(new URL(name, directory), "utf8");
    return { name, task, split, version, text, parsed: parseDataset(text) };
  });

void test("every task has one versioned development and held-out split", () => {
  const tasks = Object.keys(criteria.tasks).sort();
  for (const split of ["dev", "holdout"]) {
    assert.deepEqual(
      datasets
        .filter((dataset) => dataset.split === split)
        .map((dataset) => dataset.task)
        .sort(),
      tasks,
      split,
    );
  }
  for (const { name, task, split, version, parsed } of datasets) {
    assert.equal(parsed.version, `${task}.${split}@${version}`, name);
  }
});

void test("records resolve their templates and profiles before inference", async () => {
  const registry = {
    ...createProviderRegistry({}),
    getProvider: () => {
      throw new Error("Integrity checks use no provider.");
    },
  };
  for (const { name, text, parsed } of datasets) {
    const report = await runEvaluation(
      text,
      {
        provider: "ollama",
        model: "fixture",
        seed: 0,
        limit: 1,
        // The registry above has no provider, so no model sees a held-out record.
        heldoutApproval: "CI integrity check of record references; no provider is called",
      },
      registry,
    ).catch((error: unknown) => assert.fail(`${name}: ${String(error)}`));
    assert.equal(report.dataset.records, parsed.records.length, name);
  }
});

void test("no record ID or decision input appears more than once across splits", () => {
  const ids = new Map<string, string>();
  const inputs = new Map<string, string>();
  for (const { name, parsed } of datasets) {
    for (const { record, line } of parsed.records) {
      const location = `${name}:${line}`;
      const { id } = record;
      const key = canonical(
        Object.fromEntries(
          Object.entries(record).filter(
            ([field]) => !["id", "dataset_version", "tags", "expected"].includes(field),
          ),
        ),
      );
      assert.equal(ids.get(id), undefined, `${location} repeats ID ${id}`);
      assert.equal(inputs.get(key), undefined, `${location} repeats an input`);
      ids.set(id, location);
      inputs.set(key, location);
    }
  }
});

void test("held-out splits meet the recorded minimum sample sizes", () => {
  for (const { name, task, split, parsed } of datasets) {
    if (split !== "holdout") continue;
    const minimum = criteria.tasks[task].holdout_minimum;
    const labels = parsed.records.map(({ record }) => String(record.expected.value));
    assert.ok(labels.length >= minimum.records, `${name} has ${labels.length} records`);
    for (const label of minimum.classes ?? []) {
      const count = labels.filter((value) => value === label).length;
      assert.ok(count >= (minimum.per_class ?? 1), `${name} has ${count} ${label} labels`);
    }
    if (minimum.non_allow !== undefined) {
      const count = labels.filter((label) => label !== "allow").length;
      assert.ok(count >= minimum.non_allow, `${name} has ${count} non-allow labels`);
    }
  }
});
