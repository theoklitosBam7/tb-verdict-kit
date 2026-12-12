import { isProbability } from "../src/probability.js";
import type { TemplateIdentity } from "../src/templates/schema.js";

type Kind = "choice" | "noul" | "score" | "action";

export type MetricRow = { kind: Kind; expected: string; template?: TemplateIdentity } & (
  | {
      status: "ok";
      predicted: string;
      classes: readonly string[];
      latencyMs: number;
      probability?: number;
      probabilities?: Record<string, number>;
      confidence?: number;
    }
  | { status: "failed" | "abstained"; code: string }
);

function rate(numerator: number, denominator: number) {
  return { value: denominator ? numerator / denominator : null, numerator, denominator };
}

export function percentile(values: readonly number[], percent: number): number | null {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil((percent / 100) * sorted.length) - 1)] ?? null;
}

function probabilityMetric(samples: readonly number[], eligible: number) {
  return {
    value: samples.length ? samples.reduce((sum, value) => sum + value, 0) / samples.length : null,
    scored: samples.length,
    missing: eligible - samples.length,
  };
}

export function evaluateMetrics(rows: readonly MetricRow[]) {
  const evaluated = rows.filter((row) => row.status === "ok");
  const policy = evaluated.filter((row) => row.kind === "action");
  const labeledPolicy = rows.filter((row) => row.kind === "action");
  const falseAllowEligible = policy.filter((row) => row.expected !== "allow");
  const falseBlockEligible = policy.filter((row) => row.expected !== "block");
  const effectiveFalseAllowEligible = labeledPolicy.filter((row) => row.expected !== "allow");
  const prRisk = rows.filter(
    (row) =>
      row.kind === "score" &&
      row.template?.id === "engineering.pr-risk" &&
      row.template.version === 1,
  );
  const correctCount = evaluated.filter((row) => row.expected === row.predicted).length;
  const classCounts = new Map<string, { expected: number; predicted: number; correct: number }>();
  const confusion = new Map<string, { expected: string; predicted: string; count: number }>();
  const binary: number[] = [];
  const multiclass: number[] = [];
  const bins = Array.from({ length: 10 }, (_, index) => ({
    lower: index / 10,
    upper: (index + 1) / 10,
    count: 0,
    confidence: 0,
    correct: 0,
  }));
  let calibrationEligible = 0;
  let calibrated = 0;

  function counts(label: string) {
    let entry = classCounts.get(label);
    if (!entry) {
      entry = { expected: 0, predicted: 0, correct: 0 };
      classCounts.set(label, entry);
    }
    return entry;
  }

  for (const row of evaluated) {
    const correct = row.expected === row.predicted;
    if (row.kind !== "score") {
      const expected = `${row.kind}:${row.expected}`;
      const predicted = `${row.kind}:${row.predicted}`;
      for (const label of row.classes) counts(`${row.kind}:${label}`);
      counts(expected).expected++;
      counts(predicted).predicted++;
      if (correct) counts(expected).correct++;
      const key = JSON.stringify([expected, predicted]);
      const cell = confusion.get(key) ?? { expected, predicted, count: 0 };
      cell.count++;
      confusion.set(key, cell);
    }

    let confidence: number | undefined;
    if (row.kind === "noul") {
      calibrationEligible++;
      const probability = row.probability;
      if (isProbability(probability)) {
        binary.push((probability - Number(row.expected === "true")) ** 2);
        confidence = row.predicted === "true" ? probability : 1 - probability;
      }
    } else if (row.kind === "choice") {
      calibrationEligible++;
      const distribution = row.probabilities;
      if (
        distribution &&
        Object.keys(distribution).length === row.classes.length &&
        row.classes.every(
          (label) => Object.hasOwn(distribution, label) && isProbability(distribution[label]),
        ) &&
        Math.abs(row.classes.reduce((sum, label) => sum + distribution[label], 0) - 1) <=
          row.classes.length * 0.00005 + 1e-9
      ) {
        multiclass.push(
          row.classes.reduce(
            (sum, label) => sum + (distribution[label] - Number(label === row.expected)) ** 2,
            0,
          ),
        );
      }
      confidence = row.confidence ?? distribution?.[row.predicted];
    }

    if (isProbability(confidence)) {
      const bin = bins[Math.min(9, Math.floor(confidence * 10))];
      bin.count++;
      bin.confidence += confidence;
      bin.correct += Number(correct);
      calibrated++;
    }
  }

  const expectedCalibrationError = calibrated
    ? bins.reduce((sum, bin) => sum + Math.abs(bin.confidence - bin.correct), 0) / calibrated
    : null;
  const classes = Array.from(classCounts, ([label, entry]) => ({
    label,
    ...entry,
    f1: rate(2 * entry.correct, entry.expected + entry.predicted).value,
  })).sort((a, b) => a.label.localeCompare(b.label));
  const f1 = classes.flatMap((entry) => (entry.f1 === null ? [] : [entry.f1]));
  const timings = evaluated.map((row) => row.latencyMs);

  return {
    counts: {
      samples: rows.length,
      evaluated: evaluated.length,
      failed: rows.filter((row) => row.status === "failed").length,
      abstained: rows.filter((row) => row.status === "abstained").length,
    },
    accuracy: rate(correctCount, evaluated.length),
    effectiveAccuracy: rate(correctCount, rows.length),
    coverage: rate(evaluated.length, rows.length),
    abstentionRate: rate(rows.filter((row) => row.status === "abstained").length, rows.length),
    reviewRate: rate(policy.filter((row) => row.predicted === "review").length, policy.length),
    effectiveFalseAllow: rate(
      effectiveFalseAllowEligible.filter((row) => row.status !== "ok" || row.predicted === "allow")
        .length,
      effectiveFalseAllowEligible.length,
    ),
    prRiskMae: rate(
      prRisk.reduce(
        (sum, row) =>
          sum + (row.status === "ok" ? Math.abs(Number(row.predicted) - Number(row.expected)) : 3),
        0,
      ),
      prRisk.length,
    ),
    macroF1: rate(
      f1.reduce((sum, value) => sum + value, 0),
      f1.length,
    ).value,
    classes,
    confusionMatrix: Array.from(confusion.entries())
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, cell]) => cell),
    falseAllow: {
      ...rate(
        falseAllowEligible.filter((row) => row.predicted === "allow").length,
        falseAllowEligible.length,
      ),
      labeled: labeledPolicy.filter((row) => row.expected !== "allow").length,
    },
    falseBlock: {
      ...rate(
        falseBlockEligible.filter((row) => row.predicted === "block").length,
        falseBlockEligible.length,
      ),
      labeled: labeledPolicy.filter((row) => row.expected !== "block").length,
    },
    brier: {
      binary: probabilityMetric(binary, evaluated.filter((row) => row.kind === "noul").length),
      multiclass: probabilityMetric(
        multiclass,
        evaluated.filter((row) => row.kind === "choice").length,
      ),
    },
    calibration: {
      scored: calibrated,
      missing: calibrationEligible - calibrated,
      expectedError: expectedCalibrationError,
      bins: bins.map(({ lower, upper, count, confidence, correct }) => ({
        lower,
        upper,
        count,
        meanConfidence: rate(confidence, count).value,
        accuracy: rate(correct, count).value,
      })),
    },
    latencyMs: {
      p50: percentile(timings, 50),
      p95: percentile(timings, 95),
      count: timings.length,
    },
  };
}
