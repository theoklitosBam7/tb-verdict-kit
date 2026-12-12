import { execFileSync } from "node:child_process";
import { link, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createProviderRegistry } from "../src/providers/index.js";
import { loadCascadeRegistry } from "../src/routing/cascade.js";
import { readRoutingDirectory } from "../src/routing/directory.js";
import { loadConsensusRegistry } from "../src/routing/consensus.js";
import { loadTemplateRegistry } from "../src/templates/registry.js";
import { runEvaluation } from "./runner.js";
import { renderReportSummary } from "./summary.js";

// The commit that the eval CLI runs from. Outside a Git checkout, both values are unknown.
function sourceRevision() {
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: import.meta.dirname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  try {
    return {
      commit: git(["rev-parse", "HEAD"]).trim(),
      dirty: git(["status", "--porcelain"]).trim() !== "",
    };
  } catch {
    return { commit: null, dirty: null };
  }
}

const usage =
  "Usage: pnpm eval --dataset <jsonl> --provider <provider> --model <model> --seed <integer> --out-dir <directory>\n" +
  "   or: pnpm eval --dataset <jsonl> --cascade <id@version> --seed <integer> --out-dir <directory>\n" +
  "   or: pnpm eval --dataset <jsonl> --consensus <id@version> --seed <integer> --out-dir <directory>\n" +
  "Optional: --limit <count> --revision <model revision or digest> --device <description> --warmth <cold|warm>\n" +
  "          --repeat <runs> --criteria <criteria json>\n" +
  "Eval only: --policy-providers <provider,...> [--full-policy-context]";

async function main() {
  const { values } = parseArgs({
    options: {
      dataset: { type: "string" },
      provider: { type: "string" },
      model: { type: "string" },
      seed: { type: "string" },
      "out-dir": { type: "string" },
      limit: { type: "string" },
      revision: { type: "string" },
      device: { type: "string" },
      warmth: { type: "string" },
      repeat: { type: "string" },
      criteria: { type: "string" },
      cascade: { type: "string" },
      consensus: { type: "string" },
      "policy-providers": { type: "string" },
      "full-policy-context": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help) {
    console.log(usage);
    return;
  }
  const { dataset, provider, model, seed, warmth, limit, revision, device } = values;
  const directory = values["out-dir"];
  const cascadeName = values.cascade;
  const consensusName = values.consensus;
  if (cascadeName && consensusName) throw new Error(usage);
  const routed = cascadeName ?? consensusName;
  const target = routed ? !provider && !model : provider && model;
  if (!dataset || !target || !directory || seed === undefined || !/^\d+$/.test(seed)) {
    throw new Error(usage);
  }
  const cascadeMatch = cascadeName ? /^(.+)@(\d+)$/.exec(cascadeName) : undefined;
  if (cascadeName && !cascadeMatch) throw new Error("--cascade must have the form id@version.");
  const consensusMatch = consensusName ? /^(.+)@(\d+)$/.exec(consensusName) : undefined;
  if (consensusName && !consensusMatch) {
    throw new Error("--consensus must have the form id@version.");
  }
  if (warmth !== undefined && warmth !== "cold" && warmth !== "warm") {
    throw new Error("--warmth must be cold or warm.");
  }
  if (limit !== undefined && !/^\d+$/.test(limit))
    throw new Error("--limit must be a positive integer.");
  const { repeat } = values;
  if (repeat !== undefined && !/^\d+$/.test(repeat))
    throw new Error("--repeat must be a positive integer.");

  const destination = resolve(directory, "report.json");
  const summaryDestination = resolve(directory, "report.md");
  for (const path of [destination, summaryDestination]) {
    try {
      await lstat(path);
      throw new Error(`${basename(path)} already exists. Select a new output directory.`);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }

  let criteria: string | undefined;
  if (values.criteria !== undefined) {
    try {
      criteria = await readFile(resolve(values.criteria), "utf8");
    } catch {
      throw new Error("Could not read the criteria file.");
    }
  }

  let text: string;
  try {
    const bytes = await readFile(resolve(dataset));
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error("Could not read the evaluation dataset as UTF-8.");
  }

  // The eval CLI reads the same profile directories as the engine.
  const templates = () => loadTemplateRegistry(process.env.DECISION_TEMPLATE_DIR);
  const routing = () => readRoutingDirectory(process.env.DECISION_ROUTING_DIR);
  const report = await runEvaluation(
    text,
    {
      provider,
      model,
      cascade: cascadeMatch
        ? loadCascadeRegistry(templates(), routing().cascades).get({
            id: cascadeMatch[1],
            version: Number(cascadeMatch[2]),
          })
        : undefined,
      consensus: consensusMatch
        ? loadConsensusRegistry(templates(), routing().consensuses).get({
            id: consensusMatch[1],
            version: Number(consensusMatch[2]),
          })
        : undefined,
      policyProviders: values["policy-providers"]?.split(","),
      fullPolicyContext: values["full-policy-context"],
      seed: Number(seed),
      limit: limit === undefined ? undefined : Number(limit),
      revision,
      device,
      warmth,
      repeat: repeat === undefined ? undefined : Number(repeat),
      criteria,
      source: sourceRevision(),
    },
    createProviderRegistry(
      provider ? { ...process.env, DECISION_PROVIDER: provider } : process.env,
    ),
  );
  try {
    await mkdir(resolve(directory), { recursive: true });
    const staging = await mkdtemp(resolve(directory, ".eval-"));
    try {
      const file = resolve(staging, "report.json");
      const summary = resolve(staging, "report.md");
      await writeFile(file, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
      await writeFile(summary, renderReportSummary(report), { flag: "wx" });
      await link(file, destination);
      await link(summary, summaryDestination);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new Error("report.json already exists. Select a new output directory.");
    }
    throw new Error("Could not write the evaluation report.");
  }
  console.log(destination);
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Evaluation failed.");
  process.exitCode = 1;
});
