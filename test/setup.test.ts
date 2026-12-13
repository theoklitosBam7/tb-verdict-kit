import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));

type Sandbox = { home: string; project: string; bin: string };

// A home directory, a project directory and fake host programs that print a version.
function sandbox(t: TestContext, versions: Record<string, string> = {}): Sandbox {
  // The real path, because macOS reports the working directory under /private.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "verdict-setup-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const box = { home: join(root, "home"), project: join(root, "project"), bin: join(root, "bin") };
  for (const directory of Object.values(box)) mkdirSync(directory);
  const output = { claude: "2.1.333 (Claude Code)", codex: "codex-cli 0.177.1", ...versions };
  for (const [program, version] of Object.entries(output)) {
    const path = join(box.bin, program);
    writeFileSync(path, `#!/bin/sh\necho '${version}'\n`);
    chmodSync(path, 0o755);
  }
  return box;
}

function verdict(box: Sandbox, args: string[], settings: NodeJS.ProcessEnv = {}) {
  const child = spawnSync(
    process.execPath,
    ["--import", import.meta.resolve("tsx"), file("../src/cli.ts"), ...args],
    {
      cwd: box.project,
      env: { PATH: `${box.bin}:${process.env.PATH}`, HOME: box.home, ...settings },
      encoding: "utf8",
      timeout: 10_000,
    },
  );
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

// Every file under a directory, so a test can prove that a preview wrote nothing.
function filesUnder(directory: string): string[] {
  return readdirSync(directory, { recursive: true, encoding: "utf8" }).sort();
}

void test("setup previews the Claude Code hook and writes no file", (t) => {
  const box = sandbox(t);
  const shown = verdict(box, ["setup", "claude-code", "--scope", "project"]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /\.claude\/settings\.json/);
  assert.match(shown.stdout, /"tool": "decision_action_policy"/);
  assert.match(shown.stdout, /--apply/);
  assert.deepEqual(filesUnder(box.project), []);
  assert.deepEqual(filesUnder(box.home), []);
});

void test("setup --apply keeps other settings, backs up the file and rolls back", (t) => {
  const box = sandbox(t);
  const settingsFile = join(box.project, ".claude", "settings.local.json");
  mkdirSync(dirname(settingsFile));
  const otherGroup = { matcher: "Read", hooks: [{ type: "command", command: "true" }] };
  const original = JSON.stringify({
    permissions: { allow: ["Bash(git status)"], defaultMode: "default" },
    hooks: { PreToolUse: [otherGroup], Stop: [] },
    model: "sonnet",
  });
  writeFileSync(settingsFile, original, { mode: 0o640 });
  chmodSync(settingsFile, 0o640);

  const applied = verdict(box, ["setup", "claude-code", "--scope", "local", "--apply"]);
  assert.equal(applied.status, 0, applied.stderr);
  const settings = JSON.parse(readFileSync(settingsFile, "utf8")) as {
    permissions: unknown;
    model: string;
    hooks: { PreToolUse: Array<{ matcher: string }>; Stop: unknown[] };
  };
  assert.deepEqual(settings.permissions, {
    allow: ["Bash(git status)"],
    defaultMode: "default",
  });
  assert.equal(settings.model, "sonnet");
  assert.deepEqual(settings.hooks.Stop, []);
  assert.deepEqual(
    settings.hooks.PreToolUse.map(({ matcher }) => matcher),
    ["Read", "Bash|PowerShell|Edit|Write"],
  );
  assert.equal(statSync(settingsFile).mode & 0o777, 0o640);

  const backups = readdirSync(dirname(settingsFile)).filter((name) => name.includes("backup"));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(dirname(settingsFile), backups[0]), "utf8"), original);

  // A second apply finds the hook and writes nothing.
  const again = verdict(box, ["setup", "claude-code", "--scope", "local", "--apply"]);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already has/);
  assert.equal(readdirSync(dirname(settingsFile)).length, 2);

  // The printed rollback command restores the original file.
  const rollback = /^ {2}(mv .+)$/m.exec(applied.stdout)?.[1];
  assert.ok(rollback, applied.stdout);
  const restored = spawnSync("/bin/sh", ["-c", rollback], { cwd: box.project, encoding: "utf8" });
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(readFileSync(settingsFile, "utf8"), original);
});

void test("setup --apply creates a missing hook file with private permissions", (t) => {
  const box = sandbox(t);
  const applied = verdict(box, ["setup", "codex", "--scope", "user", "--apply"]);
  assert.equal(applied.status, 0, applied.stderr);
  const hooksFile = join(box.home, ".codex", "hooks.json");
  assert.equal(statSync(hooksFile).mode & 0o777, 0o600);
  const written = JSON.parse(readFileSync(hooksFile, "utf8")) as unknown;
  assert.deepEqual(written, {
    hooks: {
      PreToolUse: [
        JSON.parse(readFileSync(file("../integrations/codex/hooks.json"), "utf8")).hooks
          .PreToolUse[0],
      ],
    },
  });
  // Codex runs a new hook only after the user trusts it.
  assert.match(applied.stdout, /\/hooks/);
  assert.match(applied.stdout, /^ {2}rm '.+hooks\.json'$/m);
});

// Dotfile managers link settings files into a repository. Setup must change the linked
// file and keep the link.
void test("setup --apply changes the target of a symlinked hook file", (t) => {
  const box = sandbox(t);
  const dotfiles = join(box.home, "dotfiles");
  mkdirSync(dotfiles);
  const target = join(dotfiles, "settings.json");
  const original = JSON.stringify({ model: "sonnet" });
  writeFileSync(target, original);
  mkdirSync(join(box.home, ".claude"));
  const link = join(box.home, ".claude", "settings.json");
  symlinkSync(target, link);

  const applied = verdict(box, ["setup", "claude-code", "--scope", "user", "--apply"]);
  assert.equal(applied.status, 0, applied.stderr);
  assert.ok(lstatSync(link).isSymbolicLink(), "the link is still a link");
  const changed = JSON.parse(readFileSync(target, "utf8")) as { model: string; hooks: unknown };
  assert.equal(changed.model, "sonnet");
  assert.ok(changed.hooks);
  const backups = readdirSync(dotfiles).filter((name) => name.includes("backup"));
  assert.equal(backups.length, 1);

  const rollback = /^ {2}(mv .+)$/m.exec(applied.stdout)?.[1];
  assert.ok(rollback, applied.stdout);
  const restored = spawnSync("/bin/sh", ["-c", rollback], { encoding: "utf8" });
  assert.equal(restored.status, 0, restored.stderr);
  assert.ok(lstatSync(link).isSymbolicLink(), "rollback keeps the link");
  assert.equal(readFileSync(link, "utf8"), original);
});

void test("setup refuses files and host versions it cannot verify", (t) => {
  const cases: Array<{
    name: string;
    versions?: Record<string, string>;
    files?: Record<string, string>;
    args: string[];
    error: RegExp;
  }> = [
    {
      name: "invalid JSON",
      files: { ".claude/settings.json": "{ // comment\n}" },
      args: ["claude-code", "--scope", "project"],
      error: /not valid JSON.*integrations\/claude-code\/README\.md/,
    },
    {
      name: "PreToolUse that is not a list",
      files: { ".claude/settings.json": '{"hooks":{"PreToolUse":{}}}' },
      args: ["claude-code", "--scope", "project"],
      error: /hooks\.PreToolUse value is not a list/,
    },
    {
      name: "Codex hooks in config.toml",
      files: { ".codex/config.toml": '[[hooks.PreToolUse]]\nmatcher = "Bash"\n' },
      args: ["codex", "--scope", "project"],
      error: /config\.toml also declares hooks/,
    },
    {
      name: "Codex hooks as keys of the hooks table",
      files: { ".codex/config.toml": "[hooks]\nSessionStart = [{ hooks = [] }]\n" },
      args: ["codex", "--scope", "project"],
      error: /config\.toml also declares hooks/,
    },
    {
      name: "a TOML file",
      files: {},
      args: ["codex", "--file", ".codex/config.toml"],
      error: /edits only JSON files/,
    },
    {
      name: "an older host",
      versions: { claude: "2.1.300 (Claude Code)" },
      args: ["claude-code", "--scope", "project"],
      error: /2\.1\.300 is older than 2\.1\.333.*Upgrade Claude Code/,
    },
    {
      name: "an unreadable version",
      versions: { codex: "codex-cli unknown" },
      args: ["codex", "--scope", "project"],
      error: /Could not read the Codex version/,
    },
  ];
  for (const { name, versions, files = {}, args, error } of cases) {
    const box = sandbox(t, versions);
    for (const [path, content] of Object.entries(files)) {
      mkdirSync(dirname(join(box.project, path)), { recursive: true });
      writeFileSync(join(box.project, path), content);
    }
    const before = filesUnder(box.project);
    const refused = verdict(box, ["setup", ...args, "--apply"]);
    assert.equal(refused.status, 3, `${name}: ${refused.stdout}${refused.stderr}`);
    assert.equal(refused.stdout, "", name);
    assert.match(refused.stderr, error, name);
    assert.deepEqual(filesUnder(box.project), before, name);
  }
});

// Codex records each hook that the user trusts in config.toml. A trust record declares
// no hook, so it must not stop setup.
void test("setup codex ignores the hook trust records in config.toml", (t) => {
  const box = sandbox(t);
  const codex = join(box.project, ".codex");
  mkdirSync(codex);
  const config = [
    "[features]",
    "hooks = true",
    "",
    '[hooks.state."/home/user/.codex/hooks.json:pre_tool_use:0:0"]',
    'trusted_hash = "sha256:0000"',
    "",
  ].join("\n");
  writeFileSync(join(codex, "config.toml"), config);
  const applied = verdict(box, ["setup", "codex", "--scope", "project", "--apply"]);
  assert.equal(applied.status, 0, applied.stderr);
  assert.match(readFileSync(join(codex, "hooks.json"), "utf8"), /decision_action_policy/);
  assert.equal(readFileSync(join(codex, "config.toml"), "utf8"), config);
});

void test("setup warns about a newer host and needs an explicit file", (t) => {
  const box = sandbox(t, { claude: "2.1.340 (Claude Code)" });
  const newer = verdict(box, ["setup", "claude-code", "--scope", "user"]);
  assert.equal(newer.status, 0, newer.stderr);
  assert.match(newer.stdout, /2\.1\.340 is newer than 2\.1\.333/);

  for (const args of [
    ["claude-code"],
    ["claude-code", "--scope", "everywhere"],
    ["codex", "--scope", "local"],
  ]) {
    const refused = verdict(box, ["setup", ...args]);
    assert.equal(refused.status, 2, `${args.join(" ")}: ${refused.stderr}`);
    assert.match(refused.stderr, /--scope|--file/, args.join(" "));
  }
  // The hint lists only the scopes that the host has.
  const codex = verdict(box, ["setup", "codex"]);
  assert.equal(codex.status, 2, codex.stderr);
  assert.match(codex.stderr, /--scope user or project/);
  assert.doesNotMatch(codex.stderr, /local/);
  assert.deepEqual(filesUnder(box.home), []);
});

void test("setup pi only previews the commands", (t) => {
  const box = sandbox(t, { pi: "1.10.0" });
  const shown = verdict(box, ["setup", "pi"]);
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /^ {2}pi mcp add decision-models --exposure codemode/m);
  assert.match(shown.stdout, /decision-policy\.ts/);
  assert.equal(verdict(box, ["setup", "pi", "--apply"]).status, 2);
  const json = verdict(box, ["setup", "pi", "--json"]);
  assert.equal(json.status, 0, json.stderr);
  const report = JSON.parse(json.stdout) as { host: string; version: string; commands: string[] };
  assert.equal(report.host, "pi");
  assert.equal(report.version, "1.10.0");
  assert.match(report.commands[0], /^pi mcp add decision-models /);
  assert.match(report.commands[1], /^ln -s .+decision-policy\.ts /);
  assert.deepEqual(filesUnder(box.home), []);
});

// The package does not ship integrations/, so setup carries copies of the hook groups.
void test("setup adds the same hook group as each integration's hooks.json", (t) => {
  const box = sandbox(t);
  for (const [host, scope] of [
    ["claude-code", "user"],
    ["codex", "user"],
  ]) {
    assert.equal(verdict(box, ["setup", host, "--scope", scope, "--apply"]).status, 0, host);
    const bundled = JSON.parse(
      readFileSync(file(`../integrations/${host}/hooks.json`), "utf8"),
    ) as { hooks: unknown };
    const path =
      host === "codex"
        ? join(box.home, ".codex", "hooks.json")
        : join(box.home, ".claude", "settings.json");
    const written = JSON.parse(readFileSync(path, "utf8")) as { hooks: unknown };
    assert.deepEqual(written.hooks, bundled.hooks, host);
  }
});

// docs/compatibility.md lists the host versions that setup compares against.
void test("setup checks the host versions in docs/compatibility.md", async () => {
  const { hostSpecs } = await import("../src/setup.js");
  const table = readFileSync(file("../docs/compatibility.md"), "utf8");
  for (const { label, checkedVersion } of Object.values(hostSpecs)) {
    const row = new RegExp(
      `^\\| ${label}(?: CLI)? +\\|[^|]+\\| ${checkedVersion.replaceAll(".", "\\.")} +\\|`,
      "m",
    );
    assert.match(table, row, label);
  }
});

// Each checked host version has a fixture recorded from that version, so an upgrade
// records the host again before it moves the checked version.
void test("each checked host version has a recorded host fixture", async () => {
  const { hostSpecs } = await import("../src/setup.js");
  for (const [host, { checkedVersion }] of Object.entries(hostSpecs)) {
    const path = file(`./fixtures/hosts/${host}-${checkedVersion}.json`);
    const fixture = JSON.parse(readFileSync(path, "utf8")) as { host: string; version: string };
    assert.deepEqual(
      { host: fixture.host, version: fixture.version },
      { host, version: checkedVersion },
    );
  }
});

type Check = { name: string; status: string; detail: string };

// doctor --host with complete provider settings and no discovery, so only host checks vary.
function hostDoctor(box: Sandbox, host: string, settings: NodeJS.ProcessEnv = {}) {
  const result = verdict(box, ["doctor", "--no-discovery", "--json", "--host", host], {
    OLLAMA_DECISION_MODEL: "fixture:1b",
    OLLAMA_ALLOWED_MODELS: "fixture:1b",
    ...settings,
  });
  const report = JSON.parse(result.stdout || "{}") as { ok: boolean; checks?: Check[] };
  const checks = new Map((report.checks ?? []).map((check) => [check.name, check]));
  return { ...result, report, check: (name: string) => checks.get(name) };
}

void test("doctor --host reports the installed hook, its timeout and the permission mode", (t) => {
  const box = sandbox(t);
  assert.equal(verdict(box, ["setup", "claude-code", "--scope", "project", "--apply"]).status, 0);
  writeFileSync(
    join(box.project, ".claude", "settings.local.json"),
    JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }),
  );
  // Local settings override the user settings, so doctor reports acceptEdits.
  mkdirSync(join(box.home, ".claude"));
  writeFileSync(
    join(box.home, ".claude", "settings.json"),
    JSON.stringify({ permissions: { defaultMode: "plan" } }),
  );

  const installed = hostDoctor(box, "claude-code");
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(installed.check("claude-code version")?.status, "pass");
  assert.equal(installed.check("claude-code hook")?.status, "pass");
  assert.match(installed.check("claude-code hook")?.detail ?? "", /\.claude\/settings\.json/);
  assert.equal(installed.check("claude-code matcher")?.status, "pass");
  assert.equal(installed.check("claude-code timeout")?.status, "pass");
  assert.match(installed.check("claude-code failure")?.detail ?? "", /permissions decide/);
  assert.match(installed.check("claude-code permissions")?.detail ?? "", /acceptEdits/);

  // A hook that stops waiting before the server's own deadline only warns.
  const slow = hostDoctor(box, "claude-code", { DECISION_ACTION_POLICY_TIMEOUT_MS: "40000" });
  assert.equal(slow.status, 0, slow.stderr);
  assert.equal(slow.check("claude-code timeout")?.status, "warn");

  const missing = hostDoctor(box, "codex");
  assert.equal(missing.status, 6, missing.stderr);
  assert.equal(missing.report.ok, false);
  assert.equal(missing.check("codex hook")?.status, "fail");
  assert.match(missing.check("codex hook")?.detail ?? "", /verdict setup codex/);
});

void test("setup --json reports the plan and the applied change", (t) => {
  const box = sandbox(t, { claude: "2.1.340 (Claude Code)" });
  const path = join(box.project, ".claude", "settings.json");
  const preview = verdict(box, ["setup", "claude-code", "--scope", "project", "--json"]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.deepEqual(filesUnder(box.project), []);
  const planned = JSON.parse(preview.stdout) as Record<string, unknown>;
  assert.deepEqual(
    { ...planned, group: undefined, register: undefined },
    {
      host: "claude-code",
      version: "2.1.340",
      newer: true,
      path,
      exists: false,
      present: false,
      applied: false,
      group: undefined,
      register: undefined,
    },
  );
  assert.equal((planned.group as { matcher: string }).matcher, "Bash|PowerShell|Edit|Write");
  assert.match(String(planned.register), /^claude mcp add decision-models --scope user -- node /);

  mkdirSync(dirname(path));
  writeFileSync(path, "{}");
  const applied = verdict(box, ["setup", "claude-code", "--scope", "project", "--apply", "--json"]);
  assert.equal(applied.status, 0, applied.stderr);
  const report = JSON.parse(applied.stdout) as Record<string, unknown>;
  assert.equal(report.applied, true);
  assert.equal(report.exists, true);
  assert.match(String(report.backup), /settings\.json\.verdict-backup-/);
  assert.ok(readdirSync(dirname(path)).includes(basename(String(report.backup))));
});

void test("doctor --host skips each host check when the configuration is invalid", (t) => {
  const box = sandbox(t);
  for (const [host, steps] of [
    ["codex", ["version", "hook", "matcher", "timeout", "failure", "permissions"]],
    ["pi", ["version", "extension"]],
  ] as const) {
    const invalid = hostDoctor(box, host, { DECISION_PROVIDER: "missing" });
    assert.equal(invalid.status, 3, invalid.stderr);
    for (const step of steps) assert.equal(invalid.check(`${host} ${step}`)?.status, "skip", step);
    assert.equal(invalid.check(host), undefined);
  }
});

// Each host runs the hooks from every hook file, so doctor checks each copy of the hook.
void test("doctor --host warns about a hook in two files and names the narrow copy", (t) => {
  const box = sandbox(t);
  for (const scope of ["user", "project"]) {
    const applied = verdict(box, ["setup", "claude-code", "--scope", scope, "--apply"]);
    assert.equal(applied.status, 0, applied.stderr);
  }
  const projectFile = join(box.project, ".claude", "settings.json");
  const project = JSON.parse(readFileSync(projectFile, "utf8")) as {
    hooks: { PreToolUse: Array<{ matcher: string }> };
  };
  project.hooks.PreToolUse[0].matcher = "Bash";
  writeFileSync(projectFile, JSON.stringify(project));

  const result = hostDoctor(box, "claude-code");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.check("claude-code hook")?.status, "warn");
  assert.match(result.check("claude-code hook")?.detail ?? "", /runs 2 times/);
  assert.equal(result.check("claude-code matcher")?.status, "warn");
  assert.match(
    result.check("claude-code matcher")?.detail ?? "",
    /\.claude\/settings\.json.*covers Bash,/,
  );
});
