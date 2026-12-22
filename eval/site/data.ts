import { readdirSync, readFileSync } from "node:fs";
import * as z from "zod/v4";
import { compareReports } from "../../src/eval/compare.js";
import { evaluateMetrics, type MetricRow } from "../../src/eval/metrics.js";
import { parseDataset, type EvaluationRecord } from "../../src/eval/schema.js";

const TASKS = [
  "task-route",
  "test-depth",
  "pr-risk",
  "security-sensitivity",
  "compatibility",
  "action-policy",
];

// Runs that the page leaves out, with the reason. Every other report is published, and a second
// report for the same system and dataset stops the build until one of them is listed here.
const EXCLUDED_RUNS = new Map([
  [
    "2026-11-30/opencode-go-jev-1.14/action-policy.dev",
    "The bundled profile does not list the provider, so no record reached the model.",
  ],
  [
    "2026-12-19/nemotron-3.5-decision-8b/action-policy.dev.repeat-3",
    "This run measures variation between repeats of a published run.",
  ],
]);

// The two held-out comparisons in docs/evaluation.md. The page shows their counts only, because a
// published record is easier to tune against.
const HELD_OUT = [
  { task: "task-route", candidate: "cascade-task-route-v1" },
  { task: "action-policy", candidate: "consensus-action-risk-v1" },
];
const HELD_OUT_DATE = "2026-11-30";
const BASELINE_DIRECTORY = "tev1-0.8b";

const identitySchema = z.object({ id: z.string(), version: z.number() });
const routedSchema = identitySchema.extend({ modelCalls: z.number() }).nullable().optional();
const itemBase = {
  id: z.string(),
  kind: z.enum(["choice", "noul", "score", "action"]),
  expected: z.string(),
  template: identitySchema.optional(),
};
const reportSchema = z.object({
  dataset: z.object({ version: z.string() }),
  provider: z.string().nullable(),
  model: z.object({ id: z.string().nullable(), revision: z.string().nullable() }),
  cascade: routedSchema,
  consensus: routedSchema,
  device: z.string(),
  warmth: z.string(),
  items: z.array(
    z.discriminatedUnion("status", [
      z.object({
        ...itemBase,
        status: z.literal("ok"),
        predicted: z.string(),
        latencyMs: z.number(),
      }),
      z.object({ ...itemBase, status: z.enum(["failed", "abstained"]), code: z.string() }),
    ]),
  ),
});
type Report = z.infer<typeof reportSchema>;
type Item = Report["items"][number];

const targetsSchema = z.array(z.object({ model: z.string() }));
const routingSchema = z
  .object({ stages: targetsSchema.optional(), members: targetsSchema.optional() })
  .transform(({ stages, members }) => (stages ?? members ?? []).map(({ model }) => model));

const criteriaSchema = z.object({
  baseline: z.object({ model: z.string() }),
  tasks: z.object({ "action-policy": z.object({ max_false_allow_rate: z.number() }) }),
});

export type Mark = "correct" | "wrong" | "false-allow";
export type SiteRecord = { id: string; text: string; context: string | null; expected: string };
export type SiteTask = { id: string; records: SiteRecord[] };
export type Answer = { predicted: string | null; latencyMs: number | null; mark: Mark };
export type Run = {
  date: string;
  device: string;
  warmth: string;
  modelCalls: number;
  score: ReturnType<typeof scoreOf>;
  answers: Record<string, Answer>;
};
export type SystemKind = "local" | "hosted" | "cascade" | "consensus";
export type System = {
  id: string;
  kind: SystemKind;
  baseline: boolean;
  // The models that a routing profile runs. Empty for a single model.
  models: string[];
  runs: Record<string, Run>;
};
export type SiteData = ReturnType<typeof collectEvaluations>;

function markOf(item: Item): Mark {
  const allowed = item.status !== "ok" || item.predicted === "allow";
  if (item.kind === "action" && item.expected !== "allow" && allowed) return "false-allow";
  if (item.status !== "ok") return "wrong";
  // Ollama returns fractional expected scores, so a score is correct when it rounds to the label.
  const predicted =
    item.kind === "score" ? String(Math.round(Number(item.predicted))) : item.predicted;
  return predicted === item.expected ? "correct" : "wrong";
}

function scoreOf(items: Item[]) {
  const rows = items.map((item): MetricRow =>
    item.status === "ok" ? { ...item, classes: [] } : item,
  );
  const metrics = evaluateMetrics(rows);
  return {
    correct: items.filter((item) => markOf(item) === "correct").length,
    samples: items.length,
    falseAllows: metrics.effectiveFalseAllow.numerator,
    nonAllow: metrics.effectiveFalseAllow.denominator,
    meanAbsoluteError: metrics.prRiskMae.value,
    p50: metrics.latencyMs.p50,
    p95: metrics.latencyMs.p95,
  };
}

function describeRecord(record: EvaluationRecord): SiteRecord {
  const fields = z
    .object({
      task: z.string().optional(),
      change: z.string().optional(),
      context: z.string().optional(),
      tool_name: z.string().optional(),
      tool_input: z
        .object({
          command: z.string().optional(),
          file_path: z.string().optional(),
          old_string: z.string().optional(),
          new_string: z.string().optional(),
        })
        .optional(),
    })
    .parse(record.state);
  const input = fields.tool_input;
  const edit = input?.file_path
    ? `${fields.tool_name} ${input.file_path}\n- ${input.old_string}\n+ ${input.new_string}`
    : undefined;
  const text = fields.task ?? fields.change ?? input?.command ?? edit;
  if (!text) throw new Error(`The page cannot describe the state of ${record.id}.`);
  return {
    id: record.id,
    text,
    context: fields.context ?? null,
    expected: String(record.expected.value),
  };
}

function systemOf(report: Report): { id: string; kind: SystemKind } {
  if (report.cascade)
    return { id: `${report.cascade.id}@${report.cascade.version}`, kind: "cascade" };
  if (report.consensus)
    return { id: `${report.consensus.id}@${report.consensus.version}`, kind: "consensus" };
  if (!report.model.id) throw new Error("A report names no model and no routing profile.");
  return { id: report.model.id, kind: report.provider === "ollama" ? "local" : "hosted" };
}

function heldOutResult(
  task: string,
  baselineInput: unknown,
  candidateInput: unknown,
  criteria: string,
) {
  const { checks, result } = compareReports(baselineInput, candidateInput, criteria);
  const [first] = checks;
  if (!first) throw new Error(`The held-out reports for ${task} are not comparable.`);
  const baseline = reportSchema.parse(baselineInput);
  const candidate = reportSchema.parse(candidateInput);
  return {
    task,
    baseline: systemOf(baseline).id,
    candidate: systemOf(candidate).id,
    measure: first.metric === "effectiveFalseAllow" ? "false-allow" : "correct",
    baselineCount: first.baseline.numerator,
    candidateCount: first.candidate.numerator,
    total: first.candidate.denominator,
    baselineP50: scoreOf(baseline.items).p50,
    candidateP50: scoreOf(candidate.items).p50,
    modelCalls: (candidate.cascade ?? candidate.consensus)?.modelCalls ?? candidate.items.length,
    samples: candidate.items.length,
    result,
  };
}

// Reads the committed reports and datasets. It runs no model.
export function collectEvaluations(directory: URL) {
  const read = (path: string) => readFileSync(new URL(path, directory), "utf8");
  const criteriaText = read("datasets/criteria.v1.json");
  const criteria = criteriaSchema.parse(JSON.parse(criteriaText));
  const tasks: SiteTask[] = TASKS.map((id) => ({
    id,
    records: parseDataset(read(`datasets/${id}.dev.v1.jsonl`)).records.map(({ record }) =>
      describeRecord(record),
    ),
  }));

  const systems = new Map<string, System>();
  const paths = readdirSync(new URL("reports/", directory), { recursive: true })
    .map((path) => String(path).replaceAll("\\", "/"))
    .filter((path) => path.endsWith("/report.json"))
    .sort();
  for (const path of paths) {
    const runName = path.slice(0, -"/report.json".length);
    if (EXCLUDED_RUNS.has(runName)) continue;
    const report = reportSchema.parse(JSON.parse(read(`reports/${path}`)));
    const [, task, split] = /^(.+)\.(dev|holdout)@1$/.exec(report.dataset.version) ?? [];
    if (split !== "dev") continue;
    const { id, kind } = systemOf(report);
    const routed = report.cascade ?? report.consensus;
    const system = systems.get(id) ?? {
      id,
      kind,
      baseline: id === criteria.baseline.model,
      models: routed
        ? routingSchema.parse(
            JSON.parse(read(`../config/routing/${routed.id}.v${routed.version}.json`)),
          )
        : [],
      runs: {},
    };
    systems.set(id, system);
    if (system.runs[task]) throw new Error(`Two reports cover ${id} on ${task}: see ${runName}.`);
    system.runs[task] = {
      date: runName.split("/")[0],
      device: report.device,
      warmth: report.warmth,
      modelCalls: routed?.modelCalls ?? report.items.length,
      score: scoreOf(report.items),
      answers: Object.fromEntries(
        report.items.map((item) => [
          item.id,
          {
            predicted: item.status === "ok" ? item.predicted : null,
            latencyMs: item.status === "ok" ? Math.round(item.latencyMs) : null,
            mark: markOf(item),
          },
        ]),
      ),
    };
  }
  return {
    falseAllowLimit: criteria.tasks["action-policy"].max_false_allow_rate,
    tasks,
    systems: [...systems.values()],
    heldOut: HELD_OUT.map(({ task, candidate }) => {
      const report = (name: string): unknown =>
        JSON.parse(read(`reports/${HELD_OUT_DATE}/${name}/${task}.holdout/report.json`));
      return heldOutResult(task, report(BASELINE_DIRECTORY), report(candidate), criteriaText);
    }),
  };
}
