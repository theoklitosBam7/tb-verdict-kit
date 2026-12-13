import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const env = {
  DECISION_PROVIDER: "ollama",
  OLLAMA_DECISION_MODEL: "fixture:1b",
  OLLAMA_ALLOWED_MODELS: "fixture:1b",
};
// --import takes a URL, because Node.js on Windows rejects an absolute path.
const loader = [
  "--import",
  "tsx",
  "--import",
  new URL("./fixtures/cli-provider.mjs", import.meta.url).href,
];
const template = { id: "engineering.task-route", version: 1 };

function cli(args: string[], input = "", extraEnv: NodeJS.ProcessEnv = {}) {
  const child = spawnSync(process.execPath, [...loader, file("../src/cli.ts"), ...args], {
    env: { ...env, ...extraEnv },
    input,
    encoding: "utf8",
    timeout: 10_000,
  });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

void test("CLI commands read JSON from stdin or a file and write JSON to stdout", (t) => {
  const run = cli(["run"], JSON.stringify({ template, state: { task: "Fix a typo." } }));
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.deepEqual(result.template, template);
  assert.deepEqual(result.result.answers.route, {
    type: "choice",
    choice: "implement",
    confidence: 0.9,
  });
  assert.equal(result.result.model, "fixture:1b");

  const directory = mkdtempSync(join(tmpdir(), "decision-cli-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const input = join(directory, "decide.json");
  writeFileSync(
    input,
    JSON.stringify({
      state: "Fix a typo.",
      questions: {
        route: {
          type: "choice",
          instructions: "Pick.",
          criteria: { implement: "a", explain: "b" },
        },
      },
    }),
  );
  const decided = cli(["decide", "--input", input]);
  assert.equal(decided.status, 0, decided.stderr);
  assert.equal(JSON.parse(decided.stdout).answers.route.choice, "implement");

  const templates = cli(["templates"]);
  assert.equal(templates.status, 0, templates.stderr);
  assert.ok(
    JSON.parse(templates.stdout).templates.some(({ id }: { id: string }) => id === template.id),
  );

  const providers = cli(["providers"]);
  assert.equal(providers.status, 0, providers.stderr);
  assert.equal(JSON.parse(providers.stdout).default, "ollama");

  const policy = JSON.parse(readFileSync(file("../policies/engineering-strict.v1.json"), "utf8"));
  const policies = join(directory, "policies");
  mkdirSync(policies);
  writeFileSync(join(policies, "team.json"), JSON.stringify({ ...policy, id: "team-strict" }));
  const profiles = cli(["profiles"], "", { DECISION_POLICY_DIR: policies });
  assert.equal(profiles.status, 0, profiles.stderr);
  assert.deepEqual(JSON.parse(profiles.stdout).policies.at(-1), {
    id: "team-strict",
    version: 1,
    template: { id: "engineering.action-risk", version: 1 },
    source: "external",
  });
});

void test("the CLI help names the verdict command", () => {
  const help = cli(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /^Usage: verdict <command>/);
});

void test("validate exits 0 for valid state and 5 for invalid state with the same JSON shape", () => {
  const valid = cli(["validate"], JSON.stringify({ template, state: { task: "x" } }));
  assert.equal(valid.status, 0, valid.stderr);
  assert.deepEqual(JSON.parse(valid.stdout), { template, valid: true });

  const invalid = cli(["validate"], JSON.stringify({ template, state: {} }));
  assert.equal(invalid.status, 5, invalid.stderr);
  assert.equal(JSON.parse(invalid.stdout).valid, false);
});

void test("CLI errors use stable exit codes, keep stdout empty and report on stderr", () => {
  const cases: Array<[string[], string, NodeJS.ProcessEnv, number]> = [
    [["unknown"], "", {}, 2],
    [["run"], "{not json", {}, 2],
    [["run"], JSON.stringify({ template, state: {} }), {}, 2],
    [["run", "--input", "/nonexistent/input.json"], "", {}, 2],
    [["templates"], "", { DECISION_POLICY_PROFILE: "missing@1" }, 3],
    [["templates"], "", { DECISION_ROUTING_DIR: "/nonexistent/routing" }, 3],
    [["profiles"], "", { DECISION_POLICY_DIR: "/nonexistent/policies" }, 3],
    [["run"], JSON.stringify({ template, state: { task: "fail" } }), {}, 4],
    [["classify"], JSON.stringify({ state: "x", labels: { a: "A" } }), {}, 2],
    [["gate"], JSON.stringify({ answers: {}, policy: { noul: { r: { block_above: 2 } } } }), {}, 2],
    [["action-policy"], JSON.stringify({ tool_input: {} }), {}, 2],
    [["score"], "[1", {}, 2],
    [["classify", "--bogus"], "", {}, 2],
    [["gate", "--version"], JSON.stringify({ answers: {} }), {}, 2],
    [["boolean"], JSON.stringify({ state: { task: "fail" }, question: "q" }), {}, 4],
  ];
  for (const [args, input, extraEnv, expected] of cases) {
    const result = cli(args, input, extraEnv);
    assert.equal(result.status, expected, `${args.join(" ")}: ${result.stderr}`);
    assert.equal(result.stdout, "", args.join(" "));
    assert.notEqual(result.stderr.trim(), "", args.join(" "));
  }
});

void test("the CLI rejects input over 4 MiB or with invalid UTF-8 before any provider call", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "decision-cli-input-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const labels = { a: "A", b: "B" };
  // A valid request with 4 MiB of trailing whitespace. Its state hangs the fixture provider,
  // so a provider call would end the test by its timeout instead of exit 2.
  const padded = JSON.stringify({ state: "fixture-hang", labels }) + " ".repeat(4 * 1_048_576);
  const paddedFile = join(directory, "padded.json");
  writeFileSync(paddedFile, padded);
  const invalidUtf8 = join(directory, "invalid.json");
  writeFileSync(
    invalidUtf8,
    Buffer.concat([
      Buffer.from('{"state":"'),
      Buffer.from([0xff]),
      Buffer.from('","labels":{"a":"A","b":"B"}}'),
    ]),
  );
  const cases: Array<[string, string[], string, RegExp]> = [
    ["file over the limit", ["classify", "--input", paddedFile], "", /larger than 4 MiB/],
    ["stdin over the limit", ["classify"], padded, /larger than 4 MiB/],
    ["invalid UTF-8", ["classify", "--input", invalidUtf8], "", /not valid UTF-8/],
  ];
  // An endless device would fill memory before the request schema could reject it.
  if (process.platform !== "win32") {
    cases.push(["endless device", ["classify", "--input", "/dev/zero"], "", /larger than 4 MiB/]);
  }
  for (const [name, args, input, message] of cases) {
    const result = cli(args, input);
    assert.equal(result.status, 2, `${name}: ${result.stderr}`);
    assert.equal(result.stdout, "", name);
    assert.match(result.stderr, message, name);
    assert.doesNotMatch(result.stderr, /fixture: request started/, name);
  }

  // Indentation can make a request larger on disk than the 1 MiB compact payload limit.
  const indented = join(directory, "indented.json");
  writeFileSync(
    indented,
    JSON.stringify({ template, state: { task: "x" } }) + " ".repeat(2 * 1_048_576),
  );
  const accepted = cli(["validate", "--input", indented]);
  assert.equal(accepted.status, 0, accepted.stderr);
});

void test("schema list and schema show print the committed JSON Schemas without settings", () => {
  // An invalid setting proves that these commands never load the engine.
  const broken = { DECISION_PROVIDER: "missing", DECISION_POLICY_PROFILE: "missing@1" };
  const listed = cli(["schema", "list"], "", broken);
  assert.equal(listed.status, 0, listed.stderr);
  const entries = JSON.parse(listed.stdout) as Array<{ id: string; title: string; kind: string }>;
  const files = readdirSync(file("../schemas")).filter((name) => name.endsWith(".json"));
  assert.deepEqual(entries.map(({ id }) => `${id}.json`).sort(), files.sort());
  assert.ok(entries.some(({ id, kind }) => id === "decide.request.v1" && kind === "request"));

  const shown = cli(["schema", "show", "policy-profile.definition.v1"], "", broken);
  assert.equal(shown.status, 0, shown.stderr);
  assert.deepEqual(
    JSON.parse(shown.stdout),
    JSON.parse(readFileSync(file("../schemas/policy-profile.definition.v1.json"), "utf8")),
  );

  for (const args of [
    ["schema", "show", "missing.v1"],
    ["schema"],
    ["schema", "show"],
    ["schema", "list", "x"],
  ]) {
    const result = cli(args, "", broken);
    assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.equal(result.stdout, "", args.join(" "));
    assert.notEqual(result.stderr, "", args.join(" "));
  }
});

// One success and one provider failure, so the metrics are known in advance.
const evalDataset = [
  { id: "choice-success", state: "affirmative", value: "yes" },
  { id: "choice-failure", state: "fixture-fail", value: "no" },
]
  .map(({ id, state, value }) =>
    JSON.stringify({
      id,
      dataset_version: "smoke@1",
      tags: [],
      state,
      questions: {
        label: { type: "choice", instructions: "Pick.", criteria: { yes: null, no: null } },
      },
      expected: { type: "choice", question: "label", value },
    }),
  )
  .join("\n");

void test("eval writes a new report with the fixture provider and exits 2 for a usage error", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "decision-cli-eval-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const dataset = join(directory, "smoke.jsonl");
  writeFileSync(dataset, evalDataset);
  const out = join(directory, "out");
  const args = ["eval", "--dataset", dataset, "--provider", "ollama", "--model", "fixture:1b"];
  const first = cli([...args, "--seed", "1", "--out-dir", out]);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout, `${join(out, "report.json")}\n`);
  const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8"));
  assert.equal(report.metrics.counts.failed, 1);
  assert.equal(report.metrics.accuracy.value, 1);
  assert.equal(report.items.find(({ id }: { id: string }) => id === "choice-failure").code, "http");
  assert.match(readFileSync(join(out, "report.md"), "utf8"), /^# Evaluation report: smoke@1\n/);

  const again = cli([...args, "--seed", "1", "--out-dir", out]);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /already exists/);
  // Range errors are usage errors too, not only a malformed or missing flag.
  const outOfRange = [
    ["--limit", "0"],
    ["--repeat", "21"],
    ["--seed", "99999999999999999999"],
  ];
  for (const usage of [
    [...args, "--out-dir", join(directory, "x")],
    ["eval", "--bogus"],
    ...outOfRange.map((flag) => [
      ...args,
      "--seed",
      "1",
      ...flag,
      "--out-dir",
      join(directory, "x"),
    ]),
  ]) {
    const result = cli(usage);
    assert.equal(result.status, 2, `${usage.join(" ")}: ${result.stderr}`);
    assert.equal(result.stdout, "");
    assert.notEqual(result.stderr, "");
  }
});

void test("eval and eval compare help list their exit codes", () => {
  for (const args of [["eval"], ["eval", "compare"]]) {
    const help = cli([...args, "--help"]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(
      help.stdout,
      /^Exit codes: .*2 usage error, 1 other error.*130.*143/m,
      args.join(" "),
    );
  }
});

void test("eval compare writes a comparison and keeps the eval exit codes", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "decision-cli-compare-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const dataset = join(directory, "smoke.jsonl");
  writeFileSync(dataset, evalDataset);
  const report = join(directory, "run", "report.json");
  const criteria = file("../eval/datasets/criteria.v1.json");
  const args = ["eval", "--dataset", dataset, "--provider", "ollama", "--model", "fixture:1b"];
  const run = cli([
    ...args,
    "--seed",
    "1",
    "--criteria",
    criteria,
    "--out-dir",
    join(directory, "run"),
  ]);
  assert.equal(run.status, 0, run.stderr);
  // The criteria have no rule for the smoke task, so the reports cannot be compared.
  const out = join(directory, "compare");
  const compare = ["eval", "compare", "--baseline", report, "--candidate", report];
  const compared = cli([...compare, "--criteria", criteria, "--out-dir", out]);
  assert.equal(compared.status, 5, compared.stderr);
  assert.equal(compared.stdout, `${join(out, "comparison.json")}\n`);
  assert.equal(
    JSON.parse(readFileSync(join(out, "comparison.json"), "utf8")).result,
    "incomparable",
  );
  const usage = cli(compare);
  assert.equal(usage.status, 2);
  assert.equal(usage.stdout, "");
  assert.match(usage.stderr, /^Usage: verdict eval compare /m);
});

// Sends the signal once the fixture provider starts a request. When the input is
// undefined, stdin stays open, and the signal goes once the CLI's signal handlers are
// ready. Returns the exit code and stdout.
async function cancelCli(args: string[], input: object | undefined, signal: NodeJS.Signals) {
  const child = spawn(process.execPath, [...loader, file("../src/cli.ts"), ...args], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 10_000);
  const marker =
    input === undefined ? "fixture: signal handlers ready" : "fixture: request started";
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
    if (chunk.includes(marker)) child.kill(signal);
  });
  if (input !== undefined) child.stdin.end(JSON.stringify(input));
  const [code] = await once(child, "close");
  clearTimeout(watchdog);
  return { code: code as number | null, stdout, stderr };
}

void test("SIGINT and SIGTERM cancel an in-flight decision with exit codes 130 and 143", async () => {
  // A partial batch and a single-model action policy turn cancellation into a result,
  // but the CLI still reports the cancellation and writes no result.
  const requests: Array<[string, object]> = [
    ["run", { template, state: { task: "hang" } }],
    [
      "batch",
      {
        states: ["a", "fixture-hang"],
        questions: { risky: { type: "noul", instructions: "Is it risky?" } },
        failure_mode: "partial",
      },
    ],
    ["action-policy", { tool_name: "Bash", tool_input: { command: "rm -rf fixture-hang" } }],
  ];
  const signals: Array<[NodeJS.Signals, number]> = [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ];
  for (const [command, input] of requests) {
    for (const [signal, expected] of signals) {
      const { code, stdout, stderr } = await cancelCli([command], input, signal);
      assert.equal(code, expected, `${command} ${signal}: ${stderr}`);
      assert.equal(stdout, "", `${command} ${signal}`);
    }
  }
});

void test("SIGINT and SIGTERM cancel a command that waits for stdin", async () => {
  for (const [signal, expected] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as Array<[NodeJS.Signals, number]>) {
    const { code, stdout, stderr } = await cancelCli(["run"], undefined, signal);
    assert.equal(code, expected, `${signal}: ${stderr}`);
    assert.equal(stdout, "", signal);
  }
});

void test("SIGINT and SIGTERM cancel an evaluation and write no report", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "decision-cli-eval-cancel-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const dataset = join(directory, "hang.jsonl");
  writeFileSync(dataset, evalDataset.replace('"affirmative"', '"fixture-hang"'));
  for (const [signal, expected] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as Array<[NodeJS.Signals, number]>) {
    const out = join(directory, signal);
    const args = ["eval", "--dataset", dataset, "--provider", "ollama", "--model", "fixture:1b"];
    const { code, stdout, stderr } = await cancelCli(
      [...args, "--seed", "1", "--out-dir", out],
      {},
      signal,
    );
    assert.equal(code, expected, `${signal}: ${stderr}`);
    assert.equal(stdout, "", signal);
    assert.equal(existsSync(join(out, "report.json")), false, signal);
  }
});

// Calls one MCP tool through `verdict serve` and returns its structured content.
async function mcpCall(name: string, input: object, extraEnv: NodeJS.ProcessEnv = {}) {
  const server = spawn(process.execPath, [...loader, file("../src/cli.ts"), "serve"], {
    env: { ...env, ...extraEnv },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const watchdog = setTimeout(() => server.kill("SIGKILL"), 10_000);
  const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
  const send = (message: object) =>
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  send({
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "cli-test", version: "0" },
    },
  });
  await lines.next();
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name, arguments: input } });
  const response = JSON.parse((await lines.next()).value as string);
  server.stdin.end();
  await once(server, "close");
  clearTimeout(watchdog);
  assert.notEqual(response.result.isError, true, JSON.stringify(response.result));
  return response.result.structuredContent as unknown;
}

void test("CLI run and MCP decision_run return the same decision for the same input", async () => {
  const input = { template, state: { task: "Fix a typo." } };
  const fromCli = cli(["run"], JSON.stringify(input));
  assert.equal(fromCli.status, 0, fromCli.stderr);
  assert.deepEqual(await mcpCall("decision_run", input), JSON.parse(fromCli.stdout));
});

const routingModels = { OLLAMA_ALLOWED_MODELS: "fixture:1b,d1-omni:600m,d3:4b,strands-decider:2b" };
const consensus = { id: "engineering.action-risk.consensus", version: 1 };
const cascade = { id: "engineering.task-route.cascade", version: 1 };
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });

type Outcome = (result: any) => unknown;

// Each command, its MCP tool, an input, the outcome the input must reach, and the
// settings both processes use. Blocks, failures and disagreements are results, not errors.
const commands: Array<[string, string, object, Outcome, unknown, NodeJS.ProcessEnv?]> = [
  [
    "classify",
    "decision_classify",
    { state: "Fix a typo.", labels: { small: "S", large: "L" } },
    (result) => result.answers.classification.choice,
    "small",
  ],
  [
    "boolean",
    "decision_boolean",
    { state: "Fix a typo.", question: "Is it risky?" },
    (result) => result.answers.judgement.noul,
    0.1,
  ],
  [
    "score",
    "decision_score",
    { state: "x", instructions: "Rate it.", criteria: ["low", "high"] },
    (result) => result.answers.score.score,
    0,
  ],
  [
    "batch",
    "decision_batch",
    {
      states: ["a", { task: "fail" }, "c"],
      questions: { risky: { type: "noul", instructions: "Is it risky?" } },
      failure_mode: "partial",
    },
    (result) => result.results.map(({ status }: { status: string }) => status),
    ["ok", "error", "ok"],
  ],
  [
    "gate",
    "decision_gate",
    { answers: { risk: { noul: 0.9 } }, policy: { noul: { risk: { block_above: 0.8 } } } },
    (result) => result.action,
    "block",
  ],
  [
    "cascade",
    "decision_cascade",
    { cascade, state: { task: "Fix a typo." } },
    (result) => result.status,
    "abstained",
    routingModels,
  ],
  [
    "consensus",
    "decision_consensus",
    { consensus, state: bash("git status") },
    (result) => result.status,
    "agreed",
    routingModels,
  ],
  [
    "consensus",
    "decision_consensus",
    { consensus, state: bash("fixture-disagree") },
    (result) => result.status,
    "disagreed",
    routingModels,
  ],
  [
    "action-policy",
    "decision_action_policy",
    bash("rm -rf fixture-danger"),
    (result) => [result.status, result.action],
    ["evaluated", "block"],
  ],
  [
    "action-policy",
    "decision_action_policy",
    bash("rm -rf fixture-fail"),
    (result) => [result.status, result.reasonCode],
    ["failed", "http"],
  ],
];

void test("each decision command returns the MCP tool result and exits 0", async () => {
  for (const [command, tool, input, outcome, expected, extraEnv = {}] of commands) {
    const fromCli = cli([command], JSON.stringify(input), extraEnv);
    const label = `${command} ${JSON.stringify(input)}`;
    assert.equal(fromCli.status, 0, `${label}: ${fromCli.stderr}`);
    const result = JSON.parse(fromCli.stdout);
    assert.deepEqual(outcome(result), expected, label);
    assert.deepEqual(result, await mcpCall(tool, input, extraEnv), label);
  }
});

// decide, run and validate have their own tests above; the table covers the rest.
const requestCommandsTested = new Set([
  ...commands.map(([command]) => command),
  "decide",
  "run",
  "validate",
]);
// The diagnostic commands have their tests in test/diagnostics.test.ts.
const otherCommandsTested = new Set([
  "serve",
  "providers",
  "templates",
  "profiles",
  "doctor",
  "init",
  "setup codex",
  "setup claude-code",
  "setup pi",
  "config show",
  "models list",
]);
// A command that parses its own flags prints its own usage, also for an unknown flag.
// Each maps to the start of its synopsis, as a pattern.
const ownFlagCommandsTested = new Map([
  ["eval", " --[a-z-]+ .+"],
  ["schema", " list"],
]);

// The commands that the general usage lists.
function listedCommands(settings: NodeJS.ProcessEnv = {}): string[] {
  return cli(["--help"], "", settings)
    .stdout.split("Commands:\n")[1]
    .split("\n\n")[0]
    .split("\n")
    .map((line) => line.trim().split(/\s{2,}/)[0]);
}

void test("--version and command help work without provider settings", () => {
  // An invalid setting proves that these paths never load the engine.
  const broken = { DECISION_PROVIDER: "missing", DECISION_POLICY_PROFILE: "missing@1" };
  const { version } = JSON.parse(readFileSync(file("../package.json"), "utf8")) as {
    version: string;
  };
  const shown = cli(["--version"], "", broken);
  assert.equal(shown.status, 0, shown.stderr);
  assert.equal(shown.stdout, `${version}\n`);

  // The general usage lists every command; each one needs a test above.
  const listed = listedCommands(broken);
  assert.deepEqual(
    new Set(listed),
    new Set([...requestCommandsTested, ...otherCommandsTested, ...ownFlagCommandsTested.keys()]),
  );

  for (const command of listed) {
    const help = cli([...command.split(" "), "--help"], "", broken);
    assert.equal(help.status, 0, `${command}: ${help.stderr}`);
    // A request command takes --input, a command that parses its own flags starts with its
    // own pattern, and the others show only their own options. Only these options take a value.
    const valued = ["--provider <id>", "--scope <scope>", "--file <path>", "--host <host>"];
    const synopsis = requestCommandsTested.has(command)
      ? " \\[--input <file>\\]"
      : ownFlagCommandsTested.has(command)
        ? ownFlagCommandsTested.get(command)
        : `( \\[--[a-z-]+\\]|${valued.map((option) => ` \\[${option}\\]`).join("|")})*`;
    assert.match(help.stdout, new RegExp(`^Usage: verdict ${command}${synopsis}\n`), command);
    if (requestCommandsTested.has(command)) {
      assert.match(help.stdout, /valid UTF-8 and at most 4 MiB/, command);
    }
  }
  // Any other --help still prints the general usage and succeeds, as it did before.
  for (const args of [
    ["unknown", "--help"],
    ["run", "extra", "--help"],
  ]) {
    const help = cli(args, "", broken);
    assert.equal(help.status, 0, `${args.join(" ")}: ${help.stderr}`);
    assert.match(help.stdout, /^Usage: verdict <command>/);
  }
});

// A command that takes no request rejects --input like any other option it does not take.
// providers and templates still ignore it, as they did in 0.1.0.
void test("commands that take no request reject --input", () => {
  const ignoring = new Set(["providers", "templates"]);
  for (const command of listedCommands()) {
    if (requestCommandsTested.has(command) || ignoring.has(command)) continue;
    const result = cli([...command.split(" "), "--input", "request.json"]);
    assert.equal(result.status, 2, `${command}: ${result.stderr}`);
    assert.equal(result.stdout, "", command);
    if (!ownFlagCommandsTested.has(command)) {
      assert.match(result.stderr, /^Usage: verdict <command>/, command);
    }
  }
  for (const command of ignoring) {
    assert.equal(cli([command, "--input", "request.json"]).status, 0, command);
  }
});
