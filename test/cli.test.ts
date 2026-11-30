import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
const loader = ["--import", "tsx", "--import", file("./fixtures/cli-provider.mjs")];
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
    [["run"], JSON.stringify({ template, state: { task: "fail" } }), {}, 4],
  ];
  for (const [args, input, extraEnv, expected] of cases) {
    const result = cli(args, input, extraEnv);
    assert.equal(result.status, expected, `${args.join(" ")}: ${result.stderr}`);
    assert.equal(result.stdout, "", args.join(" "));
    assert.notEqual(result.stderr.trim(), "", args.join(" "));
  }
});

void test("SIGINT cancels an in-flight decision with exit code 130", async () => {
  const child = spawn(process.execPath, [...loader, file("../src/cli.ts"), "run"], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 10_000);
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
    if (chunk.includes("fixture: request started")) child.kill("SIGINT");
  });
  child.stdin.end(JSON.stringify({ template, state: { task: "hang" } }));
  const [code] = await once(child, "close");
  clearTimeout(watchdog);
  assert.equal(code, 130, stderr);
  assert.equal(stdout, "");
});

void test("CLI run and MCP decision_run return the same decision for the same input", async () => {
  const input = { template, state: { task: "Fix a typo." } };
  const fromCli = cli(["run"], JSON.stringify(input));
  assert.equal(fromCli.status, 0, fromCli.stderr);

  const server = spawn(process.execPath, [...loader, file("../src/cli.ts"), "serve"], {
    env,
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
  send({ id: 2, method: "tools/call", params: { name: "decision_run", arguments: input } });
  const response = JSON.parse((await lines.next()).value as string);
  server.stdin.end();
  await once(server, "close");
  clearTimeout(watchdog);

  assert.deepEqual(response.result.structuredContent, JSON.parse(fromCli.stdout));
});
