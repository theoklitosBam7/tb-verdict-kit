import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { link, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { DecisionError } from "../errors.js";
import { createProviderRegistry } from "../providers/index.js";
import { loadCascadeRegistry } from "../routing/cascade.js";
import { readRoutingDirectory } from "../routing/directory.js";
import { loadConsensusRegistry } from "../routing/consensus.js";
import { loadTemplateRegistry } from "../templates/registry.js";
import { compareReports } from "./compare.js";
import { MAX_REPEAT, runEvaluation } from "./runner.js";
import { renderComparisonSummary, renderReportSummary } from "./summary.js";

// The commit that the eval CLI runs from, in src/eval or dist/eval of a Git checkout of
// this repository. An installed package can sit inside another project's checkout, so the
// checkout must start at the package root. Otherwise both values are unknown.
function sourceRevision() {
  const unknown = { commit: null, dirty: null };
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: import.meta.dirname,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  try {
    const packageRoot = realpathSync(resolve(import.meta.dirname, "../.."));
    if (realpathSync(git(["rev-parse", "--show-toplevel"]).trim()) !== packageRoot) return unknown;
    return {
      commit: git(["rev-parse", "HEAD"]).trim(),
      dirty: git(["status", "--porcelain"]).trim() !== "",
    };
  } catch {
    return unknown;
  }
}

// Fails when an output already exists, so every run needs a new output directory.
async function assertNewOutputs(directory: string, names: string[]) {
  for (const name of names) {
    try {
      await lstat(resolve(directory, name));
      throw new Error(`${name} already exists. Select a new output directory.`);
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
  }
}

// Writes each file in a staging directory and links it into place, so an existing file is
// never replaced. Returns the path of the first file.
async function writeOutputs(directory: string, files: Record<string, string>) {
  const names = Object.keys(files);
  try {
    await mkdir(resolve(directory), { recursive: true });
    const staging = await mkdtemp(resolve(directory, ".eval-"));
    try {
      for (const name of names) {
        await writeFile(resolve(staging, name), files[name], { flag: "wx" });
      }
      for (const name of names) await link(resolve(staging, name), resolve(directory, name));
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "EEXIST") {
      throw new Error(`${names[0]} already exists. Select a new output directory.`);
    }
    throw new Error(`Could not write ${names.join(" and ")}.`);
  }
  return resolve(directory, names[0]);
}

// A usage error: a missing, unknown or malformed flag.
export class EvalUsageError extends Error {}

// The exit-code line of the help. pnpm eval (usageExitCode 1) exits 1 for every error and
// has no signal handlers; verdict eval cancels on SIGINT and SIGTERM.
function exitCodeHelp(results: string, usageExitCode: number) {
  if (usageExitCode === 1) return `Exit codes: ${results}, 1 error.`;
  return (
    `Exit codes: ${results}, ${usageExitCode} usage error, 1 other error, ` +
    "130 cancelled by SIGINT, 143 cancelled by SIGTERM."
  );
}

// pnpm eval keeps its help without an exit-code line.
const runUsage = (program: string, usageExitCode: number) =>
  `Usage: ${program} --dataset <jsonl> --provider <provider> --model <model> --seed <integer> --out-dir <directory>\n` +
  `   or: ${program} --dataset <jsonl> --cascade <id@version> --seed <integer> --out-dir <directory>\n` +
  `   or: ${program} --dataset <jsonl> --consensus <id@version> --seed <integer> --out-dir <directory>\n` +
  "Optional: --limit <count> --revision <model revision or digest> --device <description> --warmth <cold|warm>\n" +
  "          --repeat <runs> --criteria <criteria json>\n" +
  'Held-out split: --heldout-approval "<who, date, reason>" is required\n' +
  "Eval only: --policy-providers <provider,...> [--full-policy-context]" +
  (usageExitCode === 1 ? "" : `\n${exitCodeHelp("0 success", usageExitCode)}`);

// Parses the flags, and reports an unknown or malformed flag as a usage error.
function parseFlags<T extends ParseArgsConfig["options"]>(args: string[], options: T) {
  try {
    return parseArgs({ args, options, strict: true }).values;
  } catch (error) {
    throw new EvalUsageError(error instanceof Error ? error.message : "Invalid flags.");
  }
}

async function runMain(
  args: string[],
  program: string,
  usageExitCode: number,
  signal?: AbortSignal,
): Promise<number> {
  const usage = runUsage(program, usageExitCode);
  const values = parseFlags(args, {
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
    "heldout-approval": { type: "string" },
    cascade: { type: "string" },
    consensus: { type: "string" },
    "policy-providers": { type: "string" },
    "full-policy-context": { type: "boolean" },
    help: { type: "boolean" },
  });
  if (values.help) {
    console.log(usage);
    return 0;
  }
  const { dataset, provider, model, seed, warmth, limit, revision, device } = values;
  const directory = values["out-dir"];
  const cascadeName = values.cascade;
  const consensusName = values.consensus;
  if (cascadeName && consensusName) throw new EvalUsageError(usage);
  const routed = cascadeName ?? consensusName;
  const target = routed ? !provider && !model : provider && model;
  if (!dataset || !target || !directory || seed === undefined || !/^\d+$/.test(seed)) {
    throw new EvalUsageError(usage);
  }
  const cascadeMatch = cascadeName ? /^(.+)@(\d+)$/.exec(cascadeName) : undefined;
  if (cascadeName && !cascadeMatch)
    throw new EvalUsageError("--cascade must have the form id@version.");
  const consensusMatch = consensusName ? /^(.+)@(\d+)$/.exec(consensusName) : undefined;
  if (consensusName && !consensusMatch) {
    throw new EvalUsageError("--consensus must have the form id@version.");
  }
  if (warmth !== undefined && warmth !== "cold" && warmth !== "warm") {
    throw new EvalUsageError("--warmth must be cold or warm.");
  }
  // The runner checks these ranges too, but a flag outside them is a usage error here.
  if (!Number.isSafeInteger(Number(seed))) {
    throw new EvalUsageError(`--seed must be an integer from 0 to ${Number.MAX_SAFE_INTEGER}.`);
  }
  if (
    limit !== undefined &&
    !(/^\d+$/.test(limit) && Number.isSafeInteger(Number(limit)) && Number(limit) >= 1)
  )
    throw new EvalUsageError("--limit must be a positive integer.");
  const { repeat } = values;
  if (
    repeat !== undefined &&
    !(/^\d+$/.test(repeat) && Number(repeat) >= 1 && Number(repeat) <= MAX_REPEAT)
  )
    throw new EvalUsageError(`--repeat must be an integer from 1 to ${MAX_REPEAT}.`);

  await assertNewOutputs(directory, ["report.json", "report.md"]);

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
      heldoutApproval: values["heldout-approval"],
      signal,
      source: sourceRevision(),
    },
    createProviderRegistry(
      provider ? { ...process.env, DECISION_PROVIDER: provider } : process.env,
    ),
  );
  // The runner checks the signal after each item; a signal after the last one still
  // cancels the run before it writes the report.
  if (signal?.aborted) throw new DecisionError("cancelled", "Evaluation cancelled.");
  const destination = await writeOutputs(directory, {
    "report.json": JSON.stringify(report, null, 2) + "\n",
    "report.md": renderReportSummary(report),
  });
  console.log(destination);
  return 0;
}

const compareUsage = (program: string, usageExitCode: number) =>
  `Usage: ${program} compare --baseline <report.json> --candidate <report.json> --criteria <criteria json> --out-dir <directory> [--allow-different-datasets]\n` +
  exitCodeHelp("0 pass, 4 regression, 5 incomparable reports", usageExitCode);

async function readJson(path: string, description: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(resolve(path), "utf8"));
  } catch {
    throw new Error(`Could not read the ${description} as JSON.`);
  }
}

async function compareMain(
  args: string[],
  program: string,
  usageExitCode: number,
  signal?: AbortSignal,
) {
  const usage = compareUsage(program, usageExitCode);
  const values = parseFlags(args, {
    baseline: { type: "string" },
    candidate: { type: "string" },
    criteria: { type: "string" },
    "out-dir": { type: "string" },
    "allow-different-datasets": { type: "boolean" },
    help: { type: "boolean" },
  });
  if (values.help) {
    console.log(usage);
    return 0;
  }
  const directory = values["out-dir"];
  if (!values.baseline || !values.candidate || !values.criteria || !directory) {
    throw new EvalUsageError(usage);
  }
  await assertNewOutputs(directory, ["comparison.json", "comparison.md"]);
  let criteria: string;
  try {
    criteria = await readFile(resolve(values.criteria), "utf8");
  } catch {
    throw new Error("Could not read the criteria file.");
  }
  const comparison = compareReports(
    await readJson(values.baseline, "baseline report"),
    await readJson(values.candidate, "candidate report"),
    criteria,
    { allowDifferentDatasets: values["allow-different-datasets"] },
  );
  if (signal?.aborted) throw new DecisionError("cancelled", "Comparison cancelled.");
  const destination = await writeOutputs(directory, {
    "comparison.json": JSON.stringify(comparison, null, 2) + "\n",
    "comparison.md": renderComparisonSummary(comparison),
  });
  console.log(destination);
  if (comparison.result === "regression") return 4;
  if (comparison.result === "incomparable") return 5;
  return 0;
}

// Runs `<program> [compare] <flags>` and returns the exit code of a finished run. It throws
// EvalUsageError for a usage error and another error for any other failure. The caller
// prints the message and chooses the exit code of each kind, which help shows as
// usageExitCode.
export function runEvalCommand(
  args: string[],
  program: string,
  usageExitCode: number,
  signal?: AbortSignal,
) {
  return args[0] === "compare"
    ? compareMain(args.slice(1), program, usageExitCode, signal)
    : runMain(args, program, usageExitCode, signal);
}
