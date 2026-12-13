// Packs the package, installs the tarball in a clean temporary project, and checks the
// tarball contents, the SDK, its type declarations, the CLI and the MCP server.
// Run with `pnpm run package:check`. It needs the npm registry for the dependencies.
// Pass the path of an existing tarball to check it instead of packing a new one:
// `node scripts/check-package.mjs <tarball>`. The release workflow checks the tarball it publishes.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const work = mkdtempSync(join(tmpdir(), "verdict-kit-package-"));
const name = "@theoklitosbam7/verdict-kit";
const givenTarball = process.argv[2] ? resolve(process.argv[2]) : undefined;
// The CLI shebang needs PATH to find node. No other setting comes from this process.
const cleanEnv = { PATH: process.env.PATH };

const requiredFiles = [
  "package.json",
  "README.md",
  "LICENSE",
  "dist/cli.js",
  "dist/index.js",
  "dist/public.js",
  "dist/public.d.ts",
  "dist/engine.d.ts",
  "policies/engineering-default.v1.json",
  "templates/engineering.task-route.v1.json",
  "config/routing/engineering.task-route.cascade.v1.json",
  "schemas/decide.request.v1.json",
];
const allowedFile =
  /^(package\.json|README\.md|LICENSE|dist\/.+\.(js|d\.ts)|(policies|templates|config\/routing|schemas)\/[^/]+\.json)$/;

function step(label) {
  process.stderr.write(`package check: ${label}\n`);
}

function run(command, args, cwd) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
}

async function checkMcpServer(command, args, cwd, version) {
  const child = spawn(command, args, { cwd, env: cleanEnv, stdio: ["pipe", "pipe", "pipe"] });
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 15_000);
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const send = (message) =>
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  send({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "package-check", version: "0" },
    },
  });
  const initialized = JSON.parse((await lines.next()).value);
  assert.equal(initialized.result.serverInfo.name, "decision-models");
  assert.equal(initialized.result.serverInfo.version, version);
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/list", params: {} });
  const listed = JSON.parse((await lines.next()).value);
  const tools = listed.result.tools.map((tool) => tool.name);
  assert.ok(tools.includes("decision_run") && tools.includes("decision_action_policy"));
  child.stdin.end();
  const [code] = await once(child, "close");
  clearTimeout(watchdog);
  assert.equal(code, 0);
}

// The fixture replaces the loopback Ollama API, so the CLI checks call no real model.
// --import takes a URL, because Node.js on Windows rejects an absolute path.
const fixture = new URL("../test/fixtures/cli-provider.mjs", import.meta.url).href;
const fakeEnv = {
  ...cleanEnv,
  DECISION_PROVIDER: "ollama",
  OLLAMA_DECISION_MODEL: "fixture:1b",
  OLLAMA_ALLOWED_MODELS: "fixture:1b,d1-omni:600m,d3:4b,strands-decider:2b",
};
const template = { id: "engineering.task-route", version: 1 };

function runFakeCli(project, args, input = "") {
  const cli = join(project, "node_modules", name, "dist/cli.js");
  return spawnSync(process.execPath, ["--import", fixture, cli, ...args], {
    cwd: project,
    env: fakeEnv,
    input,
    encoding: "utf8",
    timeout: 15_000,
  });
}

// Checks --version and the help of every command that `verdict --help` lists, without
// settings, and returns the commands that read a request.
function checkCliHelp(verdict, project, version) {
  const run = (args) => spawnSync(verdict, args, { cwd: project, env: cleanEnv, encoding: "utf8" });
  const shown = run(["--version"]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout, `${version}\n`);
  const usage = run(["--help"]);
  assert.equal(usage.status, 0, usage.stderr);
  const listed = usage.stdout
    .split("Commands:\n")[1]
    .split("\n\n")[0]
    .split("\n")
    .map((line) => line.trim().split(/\s{2,}/)[0]);
  const requestCommands = [];
  for (const command of listed) {
    const help = run([...command.split(" "), "--help"]);
    assert.equal(help.status, 0, `${command}: ${help.stderr}`);
    assert.ok(help.stdout.startsWith(`Usage: verdict ${command}`), command);
    if (help.stdout.startsWith(`Usage: verdict ${command} [--input <file>]\n`)) {
      requestCommands.push(command);
    }
  }
  return requestCommands;
}

// Runs each request command once, and providers, with the fake provider.
function checkCliCommands(project, requestCommands) {
  const bash = { tool_name: "Bash", tool_input: { command: "git status" } };
  const requests = {
    decide: {
      state: "x",
      questions: { route: { type: "choice", instructions: "Pick.", criteria: { a: "A", b: "B" } } },
    },
    classify: { state: "x", labels: { small: "S", large: "L" } },
    boolean: { state: "x", question: "Is it risky?" },
    score: { state: "x", instructions: "Rate it.", criteria: ["low", "high"] },
    batch: {
      states: ["a", "b"],
      questions: { risky: { type: "noul", instructions: "Is it risky?" } },
    },
    gate: { answers: { risk: { noul: 0.9 } }, policy: { noul: { risk: { block_above: 0.8 } } } },
    run: { template, state: { task: "Fix a typo." } },
    validate: { template, state: { task: "x" } },
    cascade: {
      cascade: { id: "engineering.task-route.cascade", version: 1 },
      state: { task: "x" },
    },
    consensus: { consensus: { id: "engineering.action-risk.consensus", version: 1 }, state: bash },
    "action-policy": bash,
  };
  // A command that the CLI lists but this check has no request for fails here.
  assert.deepEqual(new Set(requestCommands), new Set(Object.keys(requests)));
  for (const command of requestCommands) {
    const result = runFakeCli(project, [command], JSON.stringify(requests[command]));
    assert.equal(result.status, 0, `${command}: ${result.stderr}`);
    assert.equal(typeof JSON.parse(result.stdout), "object", command);
  }
  const gate = runFakeCli(project, ["gate"], JSON.stringify(requests.gate));
  assert.equal(JSON.parse(gate.stdout).action, "block");
  const providers = runFakeCli(project, ["providers"]);
  assert.equal(providers.status, 0, providers.stderr);
  assert.equal(JSON.parse(providers.stdout).default, "ollama");
  const malformed = runFakeCli(project, ["classify"], "{not json");
  assert.equal(malformed.status, 2);
  assert.equal(malformed.stdout, "");
  assert.notEqual(malformed.stderr, "");
  const badFlag = runFakeCli(project, ["classify", "--bogus"]);
  assert.equal(badFlag.status, 2);
  assert.equal(badFlag.stdout, "");
  const failed = runFakeCli(
    project,
    ["run"],
    JSON.stringify({ template, state: { task: "fail" } }),
  );
  assert.equal(failed.status, 4, failed.stderr);
  assert.equal(failed.stdout, "");
}

// The diagnostic commands and init work without settings, never print a secret, and doctor
// --no-discovery makes no request. models list uses the fake provider.
function checkCliDiagnostics(verdict, project) {
  const run = (args, env = cleanEnv) =>
    spawnSync(verdict, args, { cwd: project, env, encoding: "utf8" });
  const settingsOnly = run(["doctor", "--no-discovery", "--json"]);
  assert.equal(settingsOnly.status, 0, settingsOnly.stderr);
  const report = JSON.parse(settingsOnly.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.checks.find(({ name }) => name === "ollama reachable").status, "skip");
  const shown = run(["config", "show", "--json"], {
    ...cleanEnv,
    TYPESAFE_API_KEY: "package-secret",
  });
  assert.equal(shown.status, 0, shown.stderr);
  assert.doesNotMatch(shown.stdout, /package-secret/);
  assert.equal(JSON.parse(shown.stdout).valid, true);
  const models = runFakeCli(project, ["models", "list", "--json"]);
  assert.equal(models.status, 0, models.stderr);
  assert.ok(JSON.parse(models.stdout).models.some(({ name }) => name === "fixture:1b"));
  const example = run(["init", "--provider", "ollama"]);
  assert.equal(example.status, 0, example.stderr);
  assert.match(example.stdout, /^DECISION_PROVIDER=ollama$/m);
  const unchosen = run(["init"]);
  assert.equal(unchosen.status, 2);
  assert.equal(unchosen.stdout, "");
  const doctor = runFakeCli(project, ["doctor"]);
  assert.equal(doctor.status, 0, doctor.stderr);
  assert.match(doctor.stdout, /^PASS\s+ollama capability/m);
}

// One evaluation record. The fixture provider answers "yes", fails on "fixture-fail" and
// waits on "fixture-hang".
function evalRecord(id, state, value) {
  return JSON.stringify({
    id,
    dataset_version: "smoke@1",
    tags: [],
    state,
    questions: {
      label: { type: "choice", instructions: "Pick.", criteria: { yes: null, no: null } },
    },
    expected: { type: "choice", question: "label", value },
  });
}

// The arguments of a fake-provider evaluation of dataset, written to outDir.
function evalArgs(dataset, outDir) {
  const target = ["--provider", "ollama", "--model", "fixture:1b"];
  return ["eval", "--dataset", dataset, ...target, "--seed", "1", "--out-dir", outDir];
}

// verdict eval writes a new report with known metrics. The consumer project is a Git
// checkout, and the report must not record its commit as the source of the package.
function checkCliEval(project) {
  const git = (args) =>
    run(
      "git",
      ["-c", "user.name=check", "-c", "user.email=check@example.invalid", ...args],
      project,
    );
  git(["init", "-q"]);
  git(["commit", "-q", "--allow-empty", "-m", "consumer"]);
  writeFileSync(
    join(project, "smoke.jsonl"),
    [evalRecord("success", "affirmative", "yes"), evalRecord("failure", "fixture-fail", "no")].join(
      "\n",
    ),
  );
  const first = runFakeCli(project, evalArgs("smoke.jsonl", "eval-run"));
  assert.equal(first.status, 0, first.stderr);
  const report = JSON.parse(readFileSync(join(project, "eval-run", "report.json"), "utf8"));
  assert.equal(report.metrics.accuracy.value, 1);
  assert.equal(report.metrics.counts.failed, 1);
  assert.deepEqual(report.source, { commit: null, dirty: null });
  assert.ok(
    readFileSync(join(project, "eval-run", "report.md"), "utf8").startsWith("# Evaluation"),
  );
  const again = runFakeCli(project, evalArgs("smoke.jsonl", "eval-run"));
  assert.equal(again.status, 1);
  assert.equal(again.stdout, "");
  const usage = runFakeCli(project, ["eval", "--bogus"]);
  assert.equal(usage.status, 2);
  assert.equal(usage.stdout, "");

  // The criteria have no rule for the smoke task, so the report is incomparable with itself.
  const reportPath = join("eval-run", "report.json");
  const compareArgs = ["eval", "compare", "--baseline", reportPath, "--candidate", reportPath];
  const criteria = join(root, "eval/datasets/criteria.v1.json");
  const compared = runFakeCli(project, [
    ...compareArgs,
    "--criteria",
    criteria,
    "--out-dir",
    "eval-compare",
  ]);
  assert.equal(compared.status, 5, compared.stderr);
  // The CLI resolves the output directory from the real working directory.
  const printed = join(realpathSync(project), "eval-compare", "comparison.json");
  assert.equal(compared.stdout, `${printed}\n`);
  const comparison = JSON.parse(
    readFileSync(join(project, "eval-compare", "comparison.json"), "utf8"),
  );
  assert.equal(comparison.result, "incomparable");
  const compareUsage = runFakeCli(project, compareArgs);
  assert.equal(compareUsage.status, 2);
  assert.equal(compareUsage.stdout, "");
}

// A consumer resolves each schema through the package exports, and the CLI shows the same
// schemas without settings.
function checkSchemas(verdict, project) {
  const listed = spawnSync(verdict, ["schema", "list"], {
    cwd: project,
    env: cleanEnv,
    encoding: "utf8",
  });
  assert.equal(listed.status, 0, listed.stderr);
  const ids = JSON.parse(listed.stdout).map(({ id }) => id);
  assert.ok(ids.includes("decide.request.v1"));
  for (const id of ids) {
    const resolved = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
console.log(require.resolve(${JSON.stringify(`${name}/schemas/${id}.json`)}));`,
      ],
      { cwd: project, env: cleanEnv, encoding: "utf8" },
    );
    assert.equal(resolved.status, 0, `${id}: ${resolved.stderr}`);
    const shown = spawnSync(verdict, ["schema", "show", id], {
      cwd: project,
      env: cleanEnv,
      encoding: "utf8",
    });
    assert.equal(shown.status, 0, `${id}: ${shown.stderr}`);
    assert.deepEqual(
      JSON.parse(shown.stdout),
      JSON.parse(readFileSync(resolved.stdout.trim(), "utf8")),
      id,
    );
  }
}

// SIGINT and SIGTERM cancel an in-flight decision and an evaluation with exit codes 130
// and 143, and a cancelled evaluation writes no report.
async function checkCliCancellation(project) {
  const cli = join(project, "node_modules", name, "dist/cli.js");
  writeFileSync(join(project, "hang.jsonl"), evalRecord("hang", "fixture-hang", "yes"));
  const cases = [
    { signal: "SIGINT", expected: 130, args: ["run"] },
    { signal: "SIGTERM", expected: 143, args: ["run"] },
    { signal: "SIGINT", expected: 130, args: evalArgs("hang.jsonl", "eval-sigint") },
    { signal: "SIGTERM", expected: 143, args: evalArgs("hang.jsonl", "eval-sigterm") },
  ];
  const reportOf = (args) => join(project, args.at(-1), "report.json");
  for (const { signal, expected, args } of cases) {
    const child = spawn(process.execPath, ["--import", fixture, cli, ...args], {
      cwd: project,
      env: fakeEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const watchdog = setTimeout(() => child.kill("SIGKILL"), 15_000);
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => {
      if (chunk.includes("fixture: request started")) child.kill(signal);
    });
    child.stdin.end(JSON.stringify({ template, state: { task: "hang" } }));
    const [code] = await once(child, "close");
    clearTimeout(watchdog);
    assert.equal(code, expected, `${args[0]} ${signal}`);
    assert.equal(stdout, "", `${args[0]} ${signal}`);
    if (args[0] === "eval") assert.equal(existsSync(reportOf(args)), false, signal);
  }
}

try {
  let tarballPath = givenTarball;
  if (tarballPath) {
    step(`using ${tarballPath}`);
  } else {
    step("packing");
    run("pnpm", ["pack", "--pack-destination", work], root);
    const tarball = readdirSync(work).find((file) => file.endsWith(".tgz"));
    assert.ok(tarball, "pnpm pack wrote no tarball");
    tarballPath = join(work, tarball);
  }

  step("checking tarball contents");
  const files = run("tar", ["-tzf", tarballPath], work)
    .split("\n")
    .filter(Boolean)
    .map((entry) => entry.replace(/^package\//, ""));
  for (const file of requiredFiles) assert.ok(files.includes(file), `missing ${file}`);
  const unexpected = files.filter((file) => !allowedFile.test(file));
  assert.deepEqual(unexpected, [], "unexpected files in the tarball");

  step("installing the tarball in a clean project");
  const project = join(work, "project");
  run("mkdir", ["-p", project], work);
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ name: "consumer", private: true, type: "module" }),
  );
  run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error", tarballPath], project);

  step("importing the SDK");
  const sdk = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `const { createDecisionEngine, isDecisionModelTool } = await import(${JSON.stringify(name)});
const engine = createDecisionEngine({ env: {} });
const template = { id: "engineering.task-route", version: 1 };
const valid = await engine.validate({ template, state: { task: "x" } });
const methods = ["decide", "classify", "boolean", "score", "batch", "gate", "run", "validate", "templates", "providers", "actionPolicy", "cascade", "consensus", "createMcpServer"].filter((method) => typeof engine[method] === "function");
const gate = engine.gate({ answers: { risk: { noul: 0.9 } }, policy: { noul: { risk: { block_above: 0.8 } } } });
console.log(JSON.stringify({ count: engine.templates().templates.length, valid: valid.valid, tool: isDecisionModelTool("mcp__decision-models__decision_run"), methods: methods.length, gate: gate.action }));`,
    ],
    { cwd: project, env: cleanEnv, encoding: "utf8" },
  );
  assert.equal(sdk.status, 0, sdk.stderr);
  assert.equal(sdk.stderr, "");
  assert.deepEqual(JSON.parse(sdk.stdout), {
    count: 6,
    valid: true,
    tool: true,
    methods: 14,
    gate: "block",
  });

  step("type-checking a consumer against the declarations");
  writeFileSync(
    join(project, "consumer.ts"),
    `import { createDecisionEngine, type DecisionEngine, type DecisionResponse } from "${name}";
const engine: DecisionEngine = createDecisionEngine({ env: {} });
export async function route(task: string): Promise<DecisionResponse> {
  const { result } = await engine.run({ template: { id: "engineering.task-route", version: 1 }, state: { task } });
  return result;
}
export async function assess(signal: AbortSignal) {
  const labels: DecisionResponse = await engine.classify({ state: "x", labels: { a: "A", b: "B" } }, { signal });
  const judged: DecisionResponse = await engine.boolean({ state: "x", question: "Is it risky?" });
  const scored: DecisionResponse = await engine.score({ state: "x", instructions: "Rate it.", criteria: ["low", "high"] });
  const { results } = await engine.batch({ states: ["x"], questions: { risky: { type: "noul", instructions: "Is it risky?" } }, failure_mode: "partial" });
  const gated: "allow" | "review" | "block" = engine.gate({ answers: {} }).action;
  const cascade: "accepted" | "abstained" = (await engine.cascade({ cascade: { id: "engineering.task-route.cascade", version: 1 }, state: { task: "x" } })).status;
  const consensus = await engine.consensus({ consensus: { id: "engineering.action-risk.consensus", version: 1 }, state: {} }, { signal });
  return [labels, judged, scored, results.length, gated, cascade, consensus.status] as const;
}
`,
  );
  run(
    process.execPath,
    [
      join(root, "node_modules/typescript/bin/tsc"),
      "--noEmit",
      "--strict",
      "--module",
      "NodeNext",
      "--moduleResolution",
      "NodeNext",
      "--target",
      "ES2022",
      "--types",
      "node",
      "--typeRoots",
      join(root, "node_modules/@types"),
      "consumer.ts",
    ],
    project,
  );

  step("running the CLI");
  const verdict = join(project, "node_modules/.bin/verdict");
  const templates = spawnSync(verdict, ["templates"], {
    cwd: project,
    env: cleanEnv,
    encoding: "utf8",
  });
  assert.equal(templates.status, 0, templates.stderr);
  assert.equal(JSON.parse(templates.stdout).templates.length, 6);
  const invalid = spawnSync(verdict, ["validate"], {
    cwd: project,
    env: cleanEnv,
    input: JSON.stringify({ template: { id: "engineering.task-route", version: 1 }, state: {} }),
    encoding: "utf8",
  });
  assert.equal(invalid.status, 5, invalid.stderr);

  const { version } = JSON.parse(
    readFileSync(join(project, "node_modules", name, "package.json"), "utf8"),
  );
  step("checking CLI help and version without settings");
  const requestCommands = checkCliHelp(verdict, project, version);
  step("running every CLI command with a fake provider");
  checkCliCommands(project, requestCommands);
  step("running an evaluation");
  checkCliEval(project);
  step("cancelling a CLI decision and an evaluation");
  await checkCliCancellation(project);
  step("running the CLI diagnostics");
  checkCliDiagnostics(verdict, project);

  step("finding the JSON Schemas");
  checkSchemas(verdict, project);

  step("starting the MCP server");
  // The server must report the version of the installed package, not a copied constant.
  await checkMcpServer(verdict, ["serve"], project, version);
  await checkMcpServer(
    process.execPath,
    [join(project, "node_modules", name, "dist/index.js")],
    project,
    version,
  );

  step("passed");
} finally {
  rmSync(work, { recursive: true, force: true });
}
