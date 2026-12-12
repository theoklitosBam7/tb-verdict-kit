import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { fixtureEngine } from "./fixtures/engine.js";

function bundled(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(new URL(`../${path}`, import.meta.url), "utf8"));
}

function profileDirectory(t: TestContext, files: Record<string, unknown>): string {
  const directory = mkdtempSync(join(tmpdir(), "decision-profiles-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(directory, name), JSON.stringify(content));
  }
  return directory;
}

void test("DECISION_POLICY_DIR adds a policy profile that the engine can select", async (t) => {
  const strict = bundled("policies/engineering-strict.v1.json");
  const directory = profileDirectory(t, {
    "team.json": { ...strict, id: "team-strict", version: 2 },
  });
  const { engine } = fixtureEngine({
    DECISION_POLICY_DIR: directory,
    DECISION_POLICY_PROFILE: "team-strict@2",
  });
  const result = await engine.actionPolicy({
    tool_name: "Bash",
    tool_input: { command: "rm -rf build" },
  });
  assert.deepEqual("profile" in result && result.profile, { id: "team-strict", version: 2 });
});

void test("DECISION_ROUTING_DIR adds a cascade and a consensus profile by their shape", async (t) => {
  const cascade = { id: "team.route.cascade", version: 3 };
  const consensus = { id: "team.risk.consensus", version: 4 };
  const directory = profileDirectory(t, {
    "a.json": { ...bundled("config/routing/engineering.task-route.cascade.v1.json"), ...cascade },
    "b.json": {
      ...bundled("config/routing/engineering.action-risk.consensus.v1.json"),
      ...consensus,
    },
  });
  const { engine } = fixtureEngine({ DECISION_ROUTING_DIR: directory });

  const routed = await engine.cascade({ cascade, state: { task: "Fix a typo." } });
  assert.deepEqual(routed.cascade, cascade);
  const agreed = await engine.consensus({
    consensus,
    state: { tool_name: "Bash", tool_input: { command: "rm -rf build" } },
  });
  assert.deepEqual(agreed.consensus, consensus);
});

void test("the engine lists bundled and external profiles with their source", (t) => {
  const actionRisk = { id: "engineering.action-risk", version: 1 };
  const taskRoute = { id: "engineering.task-route", version: 1 };
  const policies = profileDirectory(t, {
    "team.json": { ...bundled("policies/engineering-strict.v1.json"), id: "team-strict" },
  });
  const routing = profileDirectory(t, {
    "a.json": {
      ...bundled("config/routing/engineering.task-route.cascade.v1.json"),
      id: "team.route.cascade",
      version: 2,
    },
    "b.json": {
      ...bundled("config/routing/engineering.action-risk.consensus.v1.json"),
      id: "team.risk.consensus",
    },
  });
  const { engine } = fixtureEngine({
    DECISION_POLICY_DIR: policies,
    DECISION_ROUTING_DIR: routing,
  });

  assert.deepEqual(engine.profiles(), {
    policies: [
      { id: "engineering-default", version: 1, template: actionRisk, source: "bundled" },
      { id: "engineering-strict", version: 1, template: actionRisk, source: "bundled" },
      { id: "team-strict", version: 1, template: actionRisk, source: "external" },
    ],
    cascades: [
      { id: "engineering.task-route.cascade", version: 1, template: taskRoute, source: "bundled" },
      { id: "team.route.cascade", version: 2, template: taskRoute, source: "external" },
    ],
    consensuses: [
      {
        id: "engineering.action-risk.consensus",
        version: 1,
        template: actionRisk,
        source: "bundled",
      },
      { id: "team.risk.consensus", version: 1, template: actionRisk, source: "external" },
    ],
  });
});

void test("the example profiles in docs/examples load as external profiles", () => {
  const examples = new URL("../docs/examples/profiles/", import.meta.url);
  const { engine } = fixtureEngine({
    DECISION_POLICY_DIR: fileURLToPath(new URL("policies", examples)),
    DECISION_ROUTING_DIR: fileURLToPath(new URL("routing", examples)),
  });
  const external = Object.fromEntries(
    Object.entries(engine.profiles()).map(([kind, entries]) => [
      kind,
      entries.filter(({ source }) => source === "external").map(({ id }) => id),
    ]),
  );
  assert.deepEqual(external, {
    policies: ["example.database", "example.frontend", "example.production", "example.release"],
    cascades: [],
    consensuses: ["example.security.consensus"],
  });
});

function assertStartupFails(env: Record<string, string>, message: RegExp, secret: string) {
  assert.throws(
    () => fixtureEngine(env),
    (error: Error & { code?: string }) => {
      assert.equal(error.code, "configuration");
      assert.match(error.message, message);
      assert.ok(!error.message.includes(secret), error.message);
      return true;
    },
  );
}

void test("a profile file that is not a regular UTF-8 JSON file stops startup", (t) => {
  const strict = bundled("policies/engineering-strict.v1.json");
  const valid = JSON.stringify({ ...strict, id: "team-strict" });
  const cases: Array<[string, (directory: string) => void]> = [
    [
      "symlink",
      (directory) => symlinkSync(join(directory, "real.txt"), join(directory, "link.json")),
    ],
    ["subdirectory", (directory) => mkdirSync(join(directory, "nested.json"))],
    ["invalid JSON", (directory) => writeFileSync(join(directory, "bad.json"), "{ secret-content")],
    [
      "invalid UTF-8",
      (directory) =>
        writeFileSync(
          join(directory, "bad.json"),
          Buffer.concat([
            Buffer.from(valid.slice(0, -1) + ',"x":"'),
            Buffer.from([0xff]),
            Buffer.from('"}'),
          ]),
        ),
    ],
  ];
  for (const [name, create] of cases) {
    const directory = profileDirectory(t, {});
    writeFileSync(join(directory, "real.txt"), valid);
    create(directory);
    for (const setting of ["DECISION_POLICY_DIR", "DECISION_ROUTING_DIR"]) {
      assert.doesNotThrow(() => fixtureEngine({ [setting]: profileDirectory(t, {}) }), name);
      assertStartupFails(
        { [setting]: directory },
        new RegExp(`${setting}.*(regular|JSON)`),
        directory,
      );
    }
  }
});

void test("a profile directory over its file, size or nesting limits stops startup", (t) => {
  const padded = (bytes: number) => JSON.stringify({ pad: "x".repeat(bytes - 10) });
  const nested = (depth: number) => "[".repeat(depth) + "]".repeat(depth);
  const files = (count: number, content: string) =>
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`${index}.json`, content]));
  const cases: Array<[Record<string, string>, RegExp]> = [
    [files(65, "{}"), /at most 64 files/],
    [{ "big.json": padded(131_073) }, /at most 128 KiB/],
    [files(17, padded(131_000)), /at most 2 MiB/],
    [{ "deep.json": nested(33) }, /at most 32 levels/],
  ];
  for (const [contents, message] of cases) {
    const directory = profileDirectory(t, {});
    for (const [file, content] of Object.entries(contents)) {
      writeFileSync(join(directory, file), content);
    }
    for (const setting of ["DECISION_POLICY_DIR", "DECISION_ROUTING_DIR"]) {
      const expected = new RegExp(`${setting}.*${message.source}`);
      assertStartupFails({ [setting]: directory }, expected, directory);
    }
  }

  // Files at each limit pass the directory check and reach profile validation.
  const atLimit = profileDirectory(t, {});
  writeFileSync(join(atLimit, "a.json"), padded(131_072));
  writeFileSync(join(atLimit, "b.json"), nested(32));
  assertStartupFails({ DECISION_POLICY_DIR: atLimit }, /Invalid policy profile/, atLimit);
});

void test("an external profile cannot replace a built-in, and an invalid one stops startup", (t) => {
  const strict = bundled("policies/engineering-strict.v1.json");
  const cascade = bundled("config/routing/engineering.task-route.cascade.v1.json");
  const consensus = bundled("config/routing/engineering.action-risk.consensus.v1.json");
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    [
      "DECISION_POLICY_DIR",
      { "copy.json": strict },
      /Duplicate policy profile engineering-strict@1/,
    ],
    [
      "DECISION_ROUTING_DIR",
      { "copy.json": cascade },
      /Duplicate cascade profile engineering\.task-route\.cascade@1/,
    ],
    [
      "DECISION_ROUTING_DIR",
      { "copy.json": consensus },
      /Duplicate consensus profile engineering\.action-risk\.consensus@1/,
    ],
    [
      "DECISION_POLICY_DIR",
      { "a.json": { ...strict, id: "team" }, "b.json": { ...strict, id: "team" } },
      /Duplicate policy profile team@1/,
    ],
    [
      "DECISION_POLICY_DIR",
      { "a.json": { ...strict, id: "team", template: { id: "missing", version: 1 } } },
      /Invalid rule or template reference in policy profile team@1/,
    ],
    ["DECISION_ROUTING_DIR", { "a.json": { ...strict, id: "team" } }, /cascade or a consensus/],
    [
      "DECISION_ROUTING_DIR",
      { "a.json": { ...cascade, id: "team", stages: [{ provider: "unknown" }] } },
      /Invalid cascade profile/,
    ],
    [
      "DECISION_ROUTING_DIR",
      { "a.json": { ...consensus, id: "team", noul_threshold: 1.5 } },
      /Invalid consensus profile/,
    ],
    ["DECISION_POLICY_DIR", {}, /Could not read DECISION_POLICY_DIR/],
    [
      "DECISION_ROUTING_DIR",
      { "a.json": { ...consensus, id: "team", policy_profile: { id: "missing", version: 1 } } },
      /Consensus profile team@1 names an unknown policy profile/,
    ],
  ];
  for (const [setting, files, message] of cases) {
    const directory = profileDirectory(t, files);
    if (Object.keys(files).length === 0) rmSync(directory, { recursive: true });
    assertStartupFails({ [setting]: directory }, message, directory);
  }
});

void test("files without a .json name are ignored", (t) => {
  const directory = profileDirectory(t, {});
  writeFileSync(join(directory, ".DS_Store"), "\0binary");
  writeFileSync(join(directory, "README.md"), "# Team profiles");
  mkdirSync(join(directory, "drafts"));
  const env = { DECISION_POLICY_DIR: directory, DECISION_ROUTING_DIR: directory };
  assert.doesNotThrow(() => fixtureEngine(env));
});

void test("the host hook entry point reads DECISION_POLICY_DIR", (t) => {
  const strict = bundled("policies/engineering-strict.v1.json");
  const directory = profileDirectory(t, {
    "team.json": { ...strict, id: "team-strict", version: 2 },
  });
  const sdk = new URL("../src/public.ts", import.meta.url).href;
  const child = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `const { evaluateActionPolicy } = await import(${JSON.stringify(sdk)});
       const result = await evaluateActionPolicy({ toolName: "Read", toolInput: {} });
       process.stdout.write(JSON.stringify(result.profile));`,
    ],
    {
      env: { DECISION_POLICY_DIR: directory, DECISION_POLICY_PROFILE: "team-strict@2" },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { id: "team-strict", version: 2 });
});
