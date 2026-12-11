import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
// --import takes a URL, because Node.js on Windows rejects an absolute path.
const fixtureUrl = (path: string) => new URL(path, import.meta.url).href;
const providerFixture = ["--import", "tsx", "--import", fixtureUrl("./fixtures/cli-provider.mjs")];
const env = {
  DECISION_PROVIDER: "ollama",
  OLLAMA_DECISION_MODEL: "fixture:1b",
  OLLAMA_ALLOWED_MODELS: "fixture:1b",
};

// Runs the CLI with only the given settings, so the host environment cannot leak in.
function cli(args: string[], settings: NodeJS.ProcessEnv = env, loader = providerFixture) {
  const child = spawnSync(process.execPath, [...loader, file("../src/cli.ts"), ...args], {
    env: { PATH: process.env.PATH, ...settings },
    encoding: "utf8",
    timeout: 10_000,
  });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

type Setting = { name: string; source: "environment" | "default"; value?: string };

void test("config show reports setting sources and redacts secrets", () => {
  const secret = "ts-secret-value-123";
  const settings = {
    ...env,
    DECISION_ALLOWED_PROVIDERS: "ollama,typesafe",
    TYPESAFE_API_KEY: secret,
    DECISION_TYPO_SETTING: "secret-looking-value",
  };
  const shown = cli(["config", "show", "--json"], settings);
  assert.equal(shown.status, 0, shown.stderr);
  assert.doesNotMatch(shown.stdout + shown.stderr, /ts-secret-value-123|secret-looking-value/);

  const report = JSON.parse(shown.stdout) as {
    valid: boolean;
    settings: Setting[];
    unknown: string[];
  };
  assert.equal(report.valid, true);
  const byName = new Map(report.settings.map((setting) => [setting.name, setting]));
  assert.deepEqual(byName.get("OLLAMA_DECISION_MODEL"), {
    name: "OLLAMA_DECISION_MODEL",
    source: "environment",
    value: "fixture:1b",
  });
  assert.deepEqual(byName.get("TYPESAFE_API_KEY"), {
    name: "TYPESAFE_API_KEY",
    source: "environment",
    value: "[redacted]",
  });
  assert.deepEqual(byName.get("OLLAMA_BASE_URL"), { name: "OLLAMA_BASE_URL", source: "default" });
  assert.deepEqual(report.unknown, ["DECISION_TYPO_SETTING"]);

  const text = cli(["config", "show"], settings);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^OLLAMA_DECISION_MODEL\s+environment\s+fixture:1b$/m);
  assert.match(text.stdout, /^TYPESAFE_API_KEY\s+environment\s+\[redacted\]$/m);
  assert.doesNotMatch(text.stdout, /ts-secret-value-123|secret-looking-value/);
});

// .env.example documents every setting, so config show must list the same names. A new
// setting added to only one of them would otherwise show as unknown or go unreported.
void test("config show lists exactly the settings in .env.example", () => {
  const documented = readFileSync(file("../.env.example"), "utf8")
    .split("\n")
    .map((line) => /^#? ?([A-Z][A-Z0-9_]*)=/.exec(line)?.[1])
    .filter((name) => name !== undefined);
  const shown = cli(["config", "show", "--json"]);
  assert.equal(shown.status, 0, shown.stderr);
  const { settings } = JSON.parse(shown.stdout) as { settings: Setting[] };
  assert.deepEqual(new Set(settings.map(({ name }) => name)), new Set(documented));
});

void test("config show reports an invalid configuration and exits 3", () => {
  const shown = cli(["config", "show", "--json"], { ...env, DECISION_PROVIDER: "missing" });
  assert.equal(shown.status, 3, shown.stderr);
  const report = JSON.parse(shown.stdout) as { valid: boolean; error: string };
  assert.equal(report.valid, false);
  assert.match(report.error, /DECISION_PROVIDER/);

  // A URL with credentials is invalid, and its password must not appear in the report.
  const url = cli(["config", "show", "--json"], {
    ...env,
    OLLAMA_BASE_URL: "http://user:url-password@127.0.0.1:11434",
  });
  assert.equal(url.status, 3, url.stderr);
  assert.doesNotMatch(url.stdout + url.stderr, /url-password/);
  const { settings } = JSON.parse(url.stdout) as { settings: Setting[] };
  assert.equal(
    settings.find(({ name }) => name === "OLLAMA_BASE_URL")?.value,
    "http://[redacted]@127.0.0.1:11434",
  );
});

void test("models list reports each model's readiness and the providers without models", () => {
  const settings = {
    ...env,
    OLLAMA_ALLOWED_MODELS: "fixture:1b,plain:1b,absent:1b",
    DECISION_ALLOWED_PROVIDERS: "ollama,typesafe",
    TYPESAFE_API_KEY: "bad-key",
  };
  const listed = cli(["models", "list", "--json"], settings);
  assert.equal(listed.status, 0, listed.stderr);
  assert.doesNotMatch(listed.stdout, /bad-key/);
  const report = JSON.parse(listed.stdout) as {
    models: Array<Record<string, unknown>>;
    unavailable: Array<{ provider: string; readiness: string }>;
  };
  assert.deepEqual(report.models, [
    {
      provider: "ollama",
      name: "fixture:1b",
      default: true,
      status: "ready",
      locality: "local",
      revision: "a".repeat(64),
    },
    {
      provider: "ollama",
      name: "plain:1b",
      default: false,
      status: "unsupported",
      locality: "local",
    },
    { provider: "ollama", name: "absent:1b", default: false, status: "missing", locality: "local" },
  ]);
  assert.deepEqual(
    report.unavailable.map(({ provider, readiness }) => [provider, readiness]),
    [
      ["typesafe", "unauthenticated"],
      ["opencode-go", "not_configured"],
    ],
  );

  const text = cli(["models", "list"], settings);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^ollama\s+plain:1b\s+unsupported\s+local$/m);
  assert.match(text.stdout, /^typesafe\s+unauthenticated\s+TypeSafe rejected the credentials\.$/m);
});

void test("models list exits 3 for an invalid configuration", () => {
  const listed = cli(["models", "list"], { ...env, DECISION_PROVIDER: "missing" });
  assert.equal(listed.status, 3);
  assert.equal(listed.stdout, "");
  assert.match(listed.stderr, /DECISION_PROVIDER/);
});

type Check = { name: string; status: "pass" | "warn" | "fail" | "skip"; detail: string };
type DoctorReport = { ok: boolean; discovery: boolean; checks: Check[] };

function doctor(settings: NodeJS.ProcessEnv, extra: string[] = [], loader = providerFixture) {
  const result = cli(["doctor", "--json", ...extra], settings, loader);
  const report = JSON.parse(result.stdout) as DoctorReport;
  const check = (name: string) => report.checks.find((entry) => entry.name === name)?.status;
  return { ...result, report, check };
}

void test("doctor passes a ready default provider and skips providers that are not allowed", () => {
  const { check, report, ...result } = doctor(env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(report.ok, true);
  for (const name of [
    "runtime",
    "configuration",
    "ollama settings",
    "ollama reachable",
    "ollama authentication",
    "ollama model",
    "ollama capability",
    "ollama revision",
  ]) {
    assert.equal(check(name), "pass", name);
  }
  assert.equal(check("typesafe"), "skip");
  assert.equal(check("opencode-go"), "skip");

  const text = cli(["doctor"]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^PASS\s+ollama revision\s+aaaaaaaaaaaa$/m);
});

void test("doctor fails at the first failing readiness check of the default provider", () => {
  // Each setting breaks one step: discovery, the installed model, or its capability.
  const cases: Array<[NodeJS.ProcessEnv, string]> = [
    [{ OLLAMA_BASE_URL: "http://127.0.0.1:9" }, "ollama reachable"],
    // An HTTP error leaves readiness unknown, but the provider did not answer discovery.
    [{ OLLAMA_BASE_URL: "http://127.0.0.1:11435" }, "ollama reachable"],
    [{ OLLAMA_DECISION_MODEL: "absent:1b", OLLAMA_ALLOWED_MODELS: "absent:1b" }, "ollama model"],
    [{ OLLAMA_DECISION_MODEL: "plain:1b", OLLAMA_ALLOWED_MODELS: "plain:1b" }, "ollama capability"],
    [{ OLLAMA_ALLOWED_MODELS: "other:1b" }, "ollama settings"],
  ];
  for (const [change, failing] of cases) {
    const { check, report, ...result } = doctor({ ...env, ...change });
    assert.equal(result.status, 6, `${failing}: ${result.stderr}`);
    assert.equal(report.ok, false);
    assert.deepEqual(
      report.checks.filter((check) => check.status === "fail").map(({ name }) => name),
      [failing],
    );
    assert.equal(check("ollama revision"), "skip", failing);
  }
});

void test("doctor warns about another allowed provider without failing, and redacts its key", () => {
  const { check, report, stdout, ...result } = doctor({
    ...env,
    DECISION_ALLOWED_PROVIDERS: "ollama,typesafe",
    TYPESAFE_API_KEY: "bad-key",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(report.ok, true);
  assert.equal(check("typesafe reachable"), "pass");
  assert.equal(check("typesafe authentication"), "warn");
  assert.equal(check("typesafe model"), "skip");
  assert.doesNotMatch(stdout, /bad-key/);
});

void test("doctor --no-discovery makes no network request", () => {
  const settings = {
    ...env,
    DECISION_ALLOWED_PROVIDERS: "ollama,typesafe",
    TYPESAFE_API_KEY: "key",
  };
  const loader = ["--import", "tsx", "--import", fixtureUrl("./fixtures/no-network.mjs")];
  const { check, report, ...result } = doctor(settings, ["--no-discovery"], loader);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /network used/);
  assert.equal(report.discovery, false);
  assert.equal(
    report.checks.find(({ name }) => name === "ollama reachable")?.detail,
    "Skipped with --no-discovery.",
  );
  // The flag skips discovery; it is not local-only mode, so the old name is not accepted.
  assert.equal(cli(["doctor", "--offline"], settings, loader).status, 2);
  assert.equal(check("ollama settings"), "pass");
  assert.equal(check("typesafe settings"), "pass");
  assert.equal(check("ollama reachable"), "skip");
  assert.equal(check("typesafe reachable"), "skip");
});

void test("doctor reports an invalid configuration and exits 3", () => {
  const { check, report, ...result } = doctor({ ...env, DECISION_POLICY_PROFILE: "missing@1" });
  assert.equal(result.status, 3, result.stderr);
  assert.equal(report.ok, false);
  assert.equal(check("configuration"), "fail");
  assert.equal(check("ollama settings"), "skip");
});

void test("doctor without any settings uses the defaults and reports the missing model", () => {
  const { check, ...result } = doctor({});
  assert.equal(result.status, 6, result.stderr);
  assert.equal(check("configuration"), "pass");
  assert.equal(check("ollama model"), "fail");
});

void test("runDoctor fails the runtime check below the required Node.js version", async () => {
  const { runDoctor } = await import("../src/diagnostics.js");
  const report = await runDoctor({ env, nodeVersion: "22.11.0", discovery: false });
  assert.deepEqual(
    report.checks.find(({ name }) => name === "runtime"),
    { name: "runtime", status: "fail", detail: "Node.js 22.11.0 does not meet >=24." },
  );
  assert.equal(report.ok, false);
});
