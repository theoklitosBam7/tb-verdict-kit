import type { compareReports } from "./compare.js";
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

// A Markdown table with padded columns, as the repository formatter writes it.
function table(header: string[], rows: string[][]) {
  const widths = header.map((cell, column) =>
    Math.max(3, cell.length, ...rows.map((row) => row[column].length)),
  );
  const line = (cells: string[]) =>
    `| ${cells.map((cell, column) => cell.padEnd(widths[column])).join(" | ")} |`;
  return [line(header), line(widths.map((width) => "-".repeat(width))), ...rows.map(line)];
}

function formatTarget(report: {
  provider: string | null;
  model: { id: string | null; revision: string | null };
  cascade: { id: string; version: number } | null;
  consensus: { id: string; version: number } | null;
}) {
  if (report.cascade) return `cascade \`${report.cascade.id}@${report.cascade.version}\``;
  if (report.consensus) {
    return `consensus \`${report.consensus.id}@${report.consensus.version}\``;
  }
  const revision = report.model.revision === null ? "unknown" : `\`${report.model.revision}\``;
  return `\`${report.provider}\` / \`${report.model.id}\`, revision ${revision}`;
}

// A short human-readable summary of report.json. report.json stays the source of truth.
export function renderReportSummary(report: EvaluationReport) {
  const { metrics } = report;
  const lines = [
    `# Evaluation report: ${report.dataset.version}`,
    "",
    `- Target: ${formatTarget(report)}`,
    `- Dataset SHA-256: \`${report.dataset.sha256}\``,
    ...(report.heldoutApproval === null ? [] : [`- Held-out approval: ${report.heldoutApproval}`]),
    `- Criteria SHA-256: ${report.criteria === null ? "not recorded" : `\`${report.criteria.sha256}\``}`,
    `- Source: ${report.source.commit === null ? "unknown" : `\`${report.source.commit}\``}${report.source.dirty ? " with uncommitted changes" : ""}`,
    `- Seed ${report.sampling.seed}, ${report.sampling.sampleCount} of ${report.dataset.records} records`,
    `- Device: ${report.device ?? "unknown"}, warmth: ${report.warmth}`,
    `- Provider calls: ${report.calls.provider}, retries: ${report.calls.retries}`,
    "",
    ...table(
      ["Metric", "Value"],
      [
        ["Effective accuracy", formatRate(metrics.effectiveAccuracy)],
        ["Accuracy of evaluated items", formatRate(metrics.accuracy)],
        ["Coverage", formatRate(metrics.coverage)],
        ["Abstentions", formatRate(metrics.abstentionRate)],
        ["Effective false allows", formatRate(metrics.effectiveFalseAllow)],
        ["Review rate", formatRate(metrics.reviewRate)],
        ["PR-risk MAE", formatMae(metrics.prRiskMae)],
        ["Macro F1", metrics.macroF1 === null ? "not applicable" : metrics.macroF1.toFixed(3)],
        [
          "Expected calibration error",
          metrics.calibration.expectedError === null
            ? "not applicable"
            : metrics.calibration.expectedError.toFixed(3),
        ],
        [
          "Latency p50 / p95",
          `${formatNumber(metrics.latencyMs.p50)} / ${formatNumber(metrics.latencyMs.p95, " ms")}`,
        ],
      ],
    ),
  ];

  if (report.repeats) {
    lines.push(
      "",
      `## Repeated runs (${report.repeats.count})`,
      "",
      ...table(
        ["Run", "Effective accuracy", "Effective false allows", "PR-risk MAE"],
        report.repeats.runs.map((run, index) => [
          String(index + 1),
          formatRate(run.effectiveAccuracy),
          formatRate(run.effectiveFalseAllow),
          formatMae(run.prRiskMae),
        ]),
      ),
    );
  }

  const problems = report.items.filter((item) => item.status !== "ok");
  if (problems.length) {
    lines.push(
      "",
      "## Failed and abstained items",
      "",
      ...table(
        ["Item", "Status", "Code"],
        problems.map((item) => [
          `\`${item.id}\``,
          item.status,
          `\`${"code" in item ? item.code : ""}\``,
        ]),
      ),
    );
  }
  return lines.join("\n") + "\n";
}

// A short human-readable summary of comparison.json.
export function renderComparisonSummary(comparison: ReturnType<typeof compareReports>) {
  const side = (name: string, report: ReturnType<typeof compareReports>["baseline"]) =>
    `- ${name}: ${formatTarget(report)}, ${report.dataset.version} \`${report.dataset.sha256}\`, seed ${report.seed}, report version ${report.reportVersion}`;
  const lines = [
    `# Comparison for ${comparison.task}: ${comparison.result}`,
    "",
    side("Baseline", comparison.baseline),
    side("Candidate", comparison.candidate),
    `- Criteria SHA-256: \`${comparison.criteria.sha256}\``,
  ];
  if (comparison.checks.length) {
    const value = (metric: string, rate: Rate) =>
      metric === "prRiskMae" ? formatMae(rate) : formatRate(rate);
    lines.push(
      "",
      ...table(
        ["Metric", "Rule", "Baseline", "Candidate", "Result"],
        comparison.checks.map((check) => [
          check.metric,
          check.limit === null ? check.rule : check.rule.replace("limit", String(check.limit)),
          value(check.metric, check.baseline),
          value(check.metric, check.candidate),
          check.result,
        ]),
      ),
    );
  }
  const reasons = (title: string, entries: Array<{ code: string; message: string }>) => {
    if (entries.length) {
      lines.push(
        "",
        `## ${title}`,
        "",
        ...entries.map((entry) => `- \`${entry.code}\`: ${entry.message}`),
      );
    }
  };
  reasons("Incomparable reports", comparison.incomparable);
  reasons("Waived dataset differences", comparison.waived);
  return lines.join("\n") + "\n";
}
