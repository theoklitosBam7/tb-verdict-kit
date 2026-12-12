import type { EvaluationReport } from "./runner.js";

type Rate = { value: number | null; numerator: number; denominator: number };

function formatRate(rate: Rate) {
  if (rate.value === null) return "not applicable";
  return `${rate.numerator}/${rate.denominator} (${rate.value.toFixed(3)})`;
}

function formatMae(rate: Rate) {
  if (rate.value === null) return "not applicable";
  return `${rate.value.toFixed(2)} over ${rate.denominator} items`;
}

function formatNumber(value: number | null, unit = "") {
  return value === null ? "unknown" : `${Math.round(value)}${unit}`;
}

// A short human-readable summary of report.json. report.json stays the source of truth.
export function renderReportSummary(report: EvaluationReport) {
  const { metrics } = report;
  const target = report.cascade
    ? `cascade \`${report.cascade.id}@${report.cascade.version}\``
    : report.consensus
      ? `consensus \`${report.consensus.id}@${report.consensus.version}\``
      : `\`${report.provider}\` / \`${report.model.id}\``;
  const lines = [
    `# Evaluation report: ${report.dataset.version}`,
    "",
    `- Target: ${target}, revision ${report.model.revision === null ? "unknown" : `\`${report.model.revision}\``}`,
    `- Dataset SHA-256: \`${report.dataset.sha256}\``,
    `- Criteria SHA-256: ${report.criteria === null ? "not recorded" : `\`${report.criteria.sha256}\``}`,
    `- Source: ${report.source.commit === null ? "unknown" : `\`${report.source.commit}\``}${report.source.dirty ? " with uncommitted changes" : ""}`,
    `- Seed ${report.sampling.seed}, ${report.sampling.sampleCount} of ${report.dataset.records} records`,
    `- Device: ${report.device ?? "unknown"}, warmth: ${report.warmth}`,
    `- Provider calls: ${report.calls.provider}, retries: ${report.calls.retries}`,
    "",
    "| Metric | Value |",
    "| --- | --- |",
    `| Effective accuracy | ${formatRate(metrics.effectiveAccuracy)} |`,
    `| Accuracy of evaluated items | ${formatRate(metrics.accuracy)} |`,
    `| Coverage | ${formatRate(metrics.coverage)} |`,
    `| Abstentions | ${formatRate(metrics.abstentionRate)} |`,
    `| Effective false allows | ${formatRate(metrics.effectiveFalseAllow)} |`,
    `| Review rate | ${formatRate(metrics.reviewRate)} |`,
    `| PR-risk MAE | ${formatMae(metrics.prRiskMae)} |`,
    `| Macro F1 | ${metrics.macroF1 === null ? "not applicable" : metrics.macroF1.toFixed(3)} |`,
    `| Expected calibration error | ${metrics.calibration.expectedError === null ? "not applicable" : metrics.calibration.expectedError.toFixed(3)} |`,
    `| Latency p50 / p95 | ${formatNumber(metrics.latencyMs.p50)} / ${formatNumber(metrics.latencyMs.p95, " ms")} |`,
  ];

  if (report.repeats) {
    lines.push(
      "",
      `## Repeated runs (${report.repeats.count})`,
      "",
      "| Run | Effective accuracy | Effective false allows | PR-risk MAE |",
      "| --- | --- | --- | --- |",
      ...report.repeats.runs.map(
        (run, index) =>
          `| ${index + 1} | ${formatRate(run.effectiveAccuracy)} | ${formatRate(run.effectiveFalseAllow)} | ${formatMae(run.prRiskMae)} |`,
      ),
    );
  }

  const problems = report.items.filter((item) => item.status !== "ok");
  if (problems.length) {
    lines.push(
      "",
      "## Failed and abstained items",
      "",
      "| Item | Status | Code |",
      "| --- | --- | --- |",
      ...problems.map(
        (item) => `| \`${item.id}\` | ${item.status} | \`${"code" in item ? item.code : ""}\` |`,
      ),
    );
  }
  return lines.join("\n") + "\n";
}
