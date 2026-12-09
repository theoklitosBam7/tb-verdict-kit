import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { fileURLToPath } from "node:url";

const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));

// Runs the CLI without a terminal and with no settings, in the given directory.
function cli(args: string[], settings: NodeJS.ProcessEnv = {}, cwd = process.cwd()) {
  // A resolved loader path works from any directory, such as an empty temporary one.
  const loader = ["--import", import.meta.resolve("tsx")];
  const child = spawnSync(process.execPath, [...loader, file("../src/cli.ts"), ...args], {
    cwd,
    env: { PATH: process.env.PATH, ...settings },
    encoding: "utf8",
    timeout: 10_000,
  });
  return { status: child.status, stdout: child.stdout, stderr: child.stderr };
}

// The settings that an example sets, ignoring comments.
function parseExample(text: string): Record<string, string> {
  return Object.fromEntries(
    text
      .split("\n")
      .map((line) => /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line))
      .filter((match) => match !== null)
      .map(([, name, value]) => [name, value]),
  );
}

function configShow(settings: NodeJS.ProcessEnv) {
  const shown = cli(["config", "show", "--json"], settings);
  return JSON.parse(shown.stdout) as { valid: boolean; error?: string };
}

void test("init writes a valid Ollama example to stdout and no file", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "verdict-init-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const result = cli(["init", "--provider", "ollama"], {}, directory);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readdirSync(directory), []);

  const settings = parseExample(result.stdout);
  assert.equal(settings.DECISION_PROVIDER, "ollama");
  assert.equal(settings.DECISION_ALLOWED_PROVIDERS, "ollama");
  // Action policy sends full tool input only to an approved local model.
  assert.equal(settings.OLLAMA_ALLOWED_MODELS, settings.OLLAMA_DECISION_MODEL);
  const shown = configShow(settings);
  assert.equal(shown.valid, true, shown.error);
});

void test("init leaves the API key of a hosted provider empty and commented out", () => {
  for (const [provider, prefix] of [
    ["typesafe", "TYPESAFE"],
    ["opencode-go", "OPENCODE_GO"],
  ]) {
    const result = cli(["init", "--provider", provider]);
    assert.equal(result.status, 0, `${provider}: ${result.stderr}`);
    assert.match(result.stdout, new RegExp(`^# ${prefix}_API_KEY=$`, "m"));
    const settings = parseExample(result.stdout);
    assert.equal(settings[`${prefix}_API_KEY`], undefined, provider);
    assert.equal(settings.DECISION_PROVIDER, provider);
    assert.equal(settings[`${prefix}_ALLOWED_MODELS`], settings[`${prefix}_DECISION_MODEL`]);
    // The example becomes a valid configuration once the operator adds a key.
    const configured = configShow({ ...settings, [`${prefix}_API_KEY`]: "key" });
    assert.equal(configured.valid, true, `${provider}: ${configured.error}`);
  }
});

void test("init needs an explicit provider outside a terminal", () => {
  for (const args of [["init"], ["init", "--provider", "unknown"]]) {
    const result = cli(args);
    assert.equal(result.status, 2, args.join(" "));
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /--provider/);
  }
});

void test("askProvider asks until it gets a supported provider", async () => {
  const { askProvider } = await import("../src/init.js");
  const ask = async (answers: string) => {
    const input = new PassThrough();
    const output = new PassThrough();
    let shown = "";
    output.on("data", (chunk: Buffer) => (shown += chunk.toString()));
    input.end(answers);
    return { provider: await askProvider(input, output), shown };
  };
  assert.equal((await ask("\n")).provider, "ollama");
  const retried = await ask("nope\nopencode-go\n");
  assert.equal(retried.provider, "opencode-go");
  assert.match(retried.shown, /nope/);
  await assert.rejects(ask("nope\n"), /--provider/);
});

// Without cancellation the prompt waits forever, so the timeout fails the test instead.
void test("askProvider stops waiting when the signal aborts", { timeout: 2_000 }, async () => {
  const { askProvider } = await import("../src/init.js");
  // The input stays open, as a terminal does while it waits for the user.
  const input = new PassThrough();
  const controller = new AbortController();
  const answer = askProvider(input, new PassThrough(), controller.signal);
  controller.abort();
  await assert.rejects(answer, { name: "DecisionError", code: "cancelled" });
});
