// Packs the package, installs the tarball in a clean temporary project, and checks the
// tarball contents, the SDK, its type declarations, the CLI and the MCP server.
// Run with `pnpm run package:check`. It needs the npm registry for the dependencies.
// Pass the path of an existing tarball to check it instead of packing a new one:
// `node scripts/check-package.mjs <tarball>`. The release workflow checks the tarball it publishes.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
];
const allowedFile =
  /^(package\.json|README\.md|LICENSE|dist\/.+\.(js|d\.ts)|(policies|templates|config\/routing)\/[^/]+\.json)$/;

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

  step("starting the MCP server");
  // The server must report the version of the installed package, not a copied constant.
  const { version } = JSON.parse(
    readFileSync(join(project, "node_modules", name, "package.json"), "utf8"),
  );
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
