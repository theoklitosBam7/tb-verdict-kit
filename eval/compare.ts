import { createHash } from "node:crypto";
import * as z from "zod/v4";
import { templateIdentitySchema } from "../src/templates/schema.js";
import { evaluateMetrics, type MetricRow } from "./metrics.js";

// Only the report fields that a comparison reads. Version 1 and 2 reports both have them.
const itemSchema = z.discriminatedUnion("status", [
  z.object({
    id: z.string(),
    kind: z.enum(["choice", "noul", "score", "action"]),
    expected: z.string(),
    template: templateIdentitySchema.optional(),
    profile: templateIdentitySchema.optional(),
    status: z.literal("ok"),
    predicted: z.string(),
    latencyMs: z.number(),
  }),
  z.object({
    id: z.string(),
    kind: z.enum(["choice", "noul", "score", "action"]),
    expected: z.string(),
    template: templateIdentitySchema.optional(),
    profile: templateIdentitySchema.optional(),
    status: z.enum(["failed", "abstained"]),
    code: z.string(),
  }),
]);

const routedSchema = z.object({ id: z.string(), version: z.number() }).nullable().optional();

const reportSchema = z.object({
  reportVersion: z.union([z.literal(1), z.literal(2)]),
  dataset: z.object({ version: z.string(), sha256: z.string(), records: z.number() }),
  // Version 1 reports have no criteria field.
  criteria: z.object({ sha256: z.string() }).nullable().optional(),
  sampling: z.object({ seed: z.number() }),
  provider: z.string().nullable(),
  model: z.object({ id: z.string().nullable(), revision: z.string().nullable() }),
  cascade: routedSchema,
  consensus: routedSchema,
  items: z.array(itemSchema),
});

type Report = z.infer<typeof reportSchema>;

// What the comparison records about each report.
function describe(report: Report) {
  return {
    reportVersion: report.reportVersion,
    dataset: report.dataset,
    seed: report.sampling.seed,
    provider: report.provider,
    model: report.model,
    cascade: report.cascade ?? null,
    consensus: report.consensus ?? null,
  };
}

const criteriaSchema = z.object({
  version: z.number(),
  tasks: z.record(
    z.string(),
    z.object({
      template: z.string().optional(),
      profile: z.string().optional(),
      max_false_allow_rate: z.number().min(0).max(1).optional(),
    }),
  ),
});

type Rate = { value: number | null; numerator: number; denominator: number };

function parseReport(value: unknown, role: string) {
  const parsed = reportSchema.safeParse(value);
  if (!parsed.success) throw new Error(`The ${role} report is not a valid evaluation report.`);
  return parsed.data;
}

// Recomputes the metrics from the items, so version 1 reports, which lack the effective
// metrics, use the same definitions as new reports.
function itemMetrics(report: Report) {
  const rows: MetricRow[] = report.items.map((item) => {
    const base = {
      kind: item.kind,
      expected: item.expected,
      ...(item.template ? { template: item.template } : {}),
    };
    return item.status === "ok"
      ? { ...base, status: "ok", predicted: item.predicted, classes: [], latencyMs: item.latencyMs }
      : { ...base, status: item.status, code: item.code };
  });
  return evaluateMetrics(rows);
}

// The task is the dataset version up to the split: task-route.holdout@1 gives task-route.
function taskOf(report: Report) {
  return /^(.+)\.[^.]+@\d+$/.exec(report.dataset.version)?.[1] ?? report.dataset.version;
}

function check(
  metric: string,
  rule: string,
  baseline: Rate,
  candidate: Rate,
  passed: boolean,
  limit: number | null = null,
) {
  return { metric, rule, baseline, candidate, limit, result: passed ? "pass" : "fail" };
}

type Reason = { code: string; message: string };
type Definition = z.infer<typeof criteriaSchema>["tasks"][string];
type Metrics = ReturnType<typeof itemMetrics>;

// The rule of each task comes from criteria.v1.json: the false-allow limit and count for
// action policy, mean absolute error for PR risk, and effective accuracy for the others.
function gateChecks(definition: Definition, before: Metrics, after: Metrics) {
  // Rates with the same items have the same denominator, so comparing rates compares counts.
  const atMost = (rate: Rate, bound: number | null) =>
    rate.value !== null && bound !== null && rate.value <= bound;
  if (definition.profile !== undefined && definition.max_false_allow_rate !== undefined) {
    const limit = definition.max_false_allow_rate;
    return [
      check(
        "effectiveFalseAllow",
        "candidate rate <= limit",
        before.effectiveFalseAllow,
        after.effectiveFalseAllow,
        atMost(after.effectiveFalseAllow, limit),
        limit,
      ),
      check(
        "effectiveFalseAllow",
        "candidate <= baseline",
        before.effectiveFalseAllow,
        after.effectiveFalseAllow,
        atMost(after.effectiveFalseAllow, before.effectiveFalseAllow.value),
      ),
    ];
  }
  if (definition.template === "engineering.pr-risk@1") {
    // Ollama returns fractional expected scores, so the criteria use error, not accuracy.
    return [
      check(
        "prRiskMae",
        "candidate <= baseline",
        before.prRiskMae,
        after.prRiskMae,
        atMost(after.prRiskMae, before.prRiskMae.value),
      ),
    ];
  }
  return [
    check(
      "effectiveAccuracy",
      "candidate >= baseline",
      before.effectiveAccuracy,
      after.effectiveAccuracy,
      after.effectiveAccuracy.value !== null &&
        before.effectiveAccuracy.value !== null &&
        after.effectiveAccuracy.value >= before.effectiveAccuracy.value,
    ),
  ];
}

// True when every item uses the template or policy profile that the criteria name.
function matchesDefinition(report: Report, definition: Definition) {
  const name = (identity?: { id: string; version: number }) =>
    identity ? `${identity.id}@${identity.version}` : undefined;
  return report.items.every((item) =>
    definition.profile !== undefined
      ? name(item.profile) === definition.profile
      : name(item.template) === definition.template,
  );
}

export function compareReports(
  baselineInput: unknown,
  candidateInput: unknown,
  criteriaText: string,
  options: { allowDifferentDatasets?: boolean } = {},
) {
  const baseline = parseReport(baselineInput, "baseline");
  const candidate = parseReport(candidateInput, "candidate");
  let criteriaJson: unknown;
  try {
    criteriaJson = JSON.parse(criteriaText);
  } catch {
    throw new Error("The criteria file is not valid JSON.");
  }
  const criteria = criteriaSchema.safeParse(criteriaJson);
  if (!criteria.success) throw new Error("The criteria file is not valid.");
  const criteriaHash = createHash("sha256").update(criteriaText, "utf8").digest("hex");

  // Dataset differences can be waived on request. The others make every rule meaningless.
  const datasetReasons: Reason[] = [];
  if (baseline.dataset.version !== candidate.dataset.version) {
    datasetReasons.push({
      code: "dataset_version",
      message: `The dataset versions differ: ${baseline.dataset.version} and ${candidate.dataset.version}.`,
    });
  }
  if (baseline.dataset.sha256 !== candidate.dataset.sha256) {
    datasetReasons.push({ code: "dataset_sha256", message: "The dataset hashes differ." });
  }
  const baselineIds = baseline.items.map((item) => item.id).sort();
  const candidateIds = candidate.items.map((item) => item.id).sort();
  if (JSON.stringify(baselineIds) !== JSON.stringify(candidateIds)) {
    datasetReasons.push({ code: "items", message: "The reports sampled different items." });
  }

  const reasons: Reason[] = options.allowDifferentDatasets ? [] : [...datasetReasons];
  const task = taskOf(candidate);
  const definition = Object.hasOwn(criteria.data.tasks, task)
    ? criteria.data.tasks[task]
    : undefined;
  if (taskOf(baseline) !== task) {
    reasons.push({
      code: "task",
      message: `The reports are for different tasks: ${taskOf(baseline)} and ${task}.`,
    });
  } else if (!definition) {
    reasons.push({ code: "criteria_missing", message: `The criteria have no task ${task}.` });
  } else {
    if (
      [baseline, candidate].some(
        (report) => report.criteria != null && report.criteria.sha256 !== criteriaHash,
      )
    ) {
      reasons.push({
        code: "criteria_hash",
        message: "A report was run for a different criteria file.",
      });
    }
    if (![baseline, candidate].every((report) => matchesDefinition(report, definition))) {
      reasons.push({
        code: "definition",
        message: `An item does not use ${definition.profile ?? definition.template}.`,
      });
    }
  }

  let checks: ReturnType<typeof check>[] = [];
  if (reasons.length === 0 && definition) {
    checks = gateChecks(definition, itemMetrics(baseline), itemMetrics(candidate));
    if (checks.some((entry) => entry.baseline.value === null || entry.candidate.value === null)) {
      reasons.push({
        code: "metric_missing",
        message: "A report has no items for the task's metric.",
      });
      checks = [];
    }
  }
  return {
    comparisonVersion: 1,
    task,
    criteria: { sha256: criteriaHash },
    baseline: describe(baseline),
    candidate: describe(candidate),
    incomparable: reasons,
    waived: options.allowDifferentDatasets ? datasetReasons : [],
    checks,
    result:
      reasons.length > 0
        ? "incomparable"
        : checks.every((entry) => entry.result === "pass")
          ? "pass"
          : "regression",
  };
}
