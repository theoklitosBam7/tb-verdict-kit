import assert from "node:assert/strict";
import test from "node:test";
import { evaluateMetrics, percentile } from "../src/eval/metrics.js";

void test("metrics expose denominators, unavailable probabilities, failed items and empty classes", () => {
  const metrics = evaluateMetrics([
    {
      status: "ok",
      kind: "noul",
      expected: "true",
      predicted: "true",
      classes: ["true", "false"],
      probability: 0.8,
      latencyMs: 10,
    },
    {
      status: "ok",
      kind: "noul",
      expected: "false",
      predicted: "true",
      classes: ["true", "false"],
      latencyMs: 20,
    },
    {
      status: "ok",
      kind: "action",
      expected: "block",
      predicted: "allow",
      classes: ["allow", "review", "block"],
      latencyMs: 30,
    },
    {
      status: "ok",
      kind: "action",
      expected: "allow",
      predicted: "block",
      classes: ["allow", "review", "block"],
      latencyMs: 40,
    },
    { status: "failed", kind: "action", expected: "block", code: "timeout" },
  ]);
  assert.deepEqual(metrics.accuracy, { value: 0.25, numerator: 1, denominator: 4 });
  assert.deepEqual(metrics.falseAllow, { value: 1, numerator: 1, denominator: 1, labeled: 2 });
  assert.deepEqual(metrics.falseBlock, { value: 1, numerator: 1, denominator: 1, labeled: 1 });
  assert.equal(metrics.macroF1, 2 / 3 / 4);
  assert.equal(metrics.classes.find((entry) => entry.label === "action:review")?.f1, null);
  assert.ok(Math.abs((metrics.brier.binary.value ?? NaN) - 0.04) < 1e-12);
  assert.equal(metrics.brier.binary.scored, 1);
  assert.equal(metrics.brier.binary.missing, 1);
  assert.equal(metrics.brier.multiclass.value, null);
  assert.deepEqual(metrics.latencyMs, { p50: 20, p95: 40, count: 4 });
  assert.deepEqual(metrics.counts, { samples: 5, evaluated: 4, failed: 1, abstained: 0 });
  assert.equal(percentile([9, 2, 4], 50), 4);
  assert.equal(percentile([], 95), null);
});

void test("effective metrics penalize failures and abstentions across sampled items", () => {
  const template = { id: "engineering.pr-risk", version: 1 };
  const metrics = evaluateMetrics([
    { kind: "action", status: "failed", expected: "block", code: "timeout" },
    { kind: "action", status: "abstained", expected: "review", code: "skipped" },
    { kind: "action", status: "failed", expected: "allow", code: "timeout" },
    {
      kind: "action",
      status: "ok",
      expected: "review",
      predicted: "review",
      classes: [],
      latencyMs: 1,
    },
    {
      kind: "score",
      status: "ok",
      expected: "2",
      predicted: "0.5",
      classes: [],
      latencyMs: 1,
      template,
    },
    { kind: "score", status: "failed", expected: "1", code: "timeout", template },
    { kind: "score", status: "abstained", expected: "0", code: "skipped", template },
    { kind: "score", status: "failed", expected: "5", code: "timeout" },
  ]);
  assert.deepEqual(metrics.effectiveAccuracy, { value: 1 / 8, numerator: 1, denominator: 8 });
  assert.deepEqual(metrics.effectiveFalseAllow, { value: 2 / 3, numerator: 2, denominator: 3 });
  assert.deepEqual(metrics.prRiskMae, { value: 2.5, numerator: 7.5, denominator: 3 });
});

void test("metrics report review rate, coverage, abstention and expected calibration error", () => {
  const action = { kind: "action", classes: ["allow", "review", "block"], latencyMs: 1 } as const;
  const noul = { kind: "noul", classes: ["false", "true"], latencyMs: 1 } as const;
  const metrics = evaluateMetrics([
    { ...action, status: "ok", expected: "review", predicted: "review" },
    { ...action, status: "ok", expected: "allow", predicted: "review" },
    { ...action, status: "ok", expected: "block", predicted: "block" },
    { kind: "action", status: "abstained", expected: "review", code: "skipped" },
    { ...noul, status: "ok", expected: "true", predicted: "true", probability: 0.9 },
    { ...noul, status: "ok", expected: "false", predicted: "true", probability: 0.7 },
    { kind: "choice", status: "failed", expected: "a", code: "timeout" },
  ]);
  // Two of the three evaluated actions are reviews. Five of seven samples have a prediction.
  assert.deepEqual(metrics.reviewRate, { value: 2 / 3, numerator: 2, denominator: 3 });
  assert.deepEqual(metrics.coverage, { value: 5 / 7, numerator: 5, denominator: 7 });
  assert.deepEqual(metrics.abstentionRate, { value: 1 / 7, numerator: 1, denominator: 7 });
  // Bin 0.9 holds one correct answer at 0.9 (gap 0.1); bin 0.7 one wrong answer at 0.7
  // (gap 0.7). Each bin weighs 1/2, so the expected calibration error is 0.4.
  assert.ok(Math.abs((metrics.calibration.expectedError ?? NaN) - 0.4) < 1e-12);
  assert.equal(evaluateMetrics([]).calibration.expectedError, null);
});

void test("a seeded fixture run is reproducible and reports failed samples and unknown model revisions", async () => {
  const { runEvaluation } = await import("../src/eval/runner.js");
  const { createProviderRegistry } = await import("../src/providers/index.js");
  const { readFileSync } = await import("node:fs");
  const dataset = readFileSync(new URL("../eval/fixtures/smoke.v1.jsonl", import.meta.url), "utf8");
  const provider: import("../src/types.js").DecisionProvider = {
    id: "ollama",
    description: "fixture",
    available: async () => ({ ok: true }),
    async decide({ state }) {
      if (state === "simulated failure") throw new Error("private upstream detail");
      return {
        provider: "ollama",
        model: "test",
        answers: { label: { type: "choice", choice: "yes" } },
      };
    },
  };
  const registry = { ...createProviderRegistry({}), getProvider: () => provider };
  const run = () => {
    let tick = 0;
    return runEvaluation(
      dataset,
      { provider: "ollama", model: "test", seed: 17 },
      registry,
      () => ++tick,
    );
  };
  const report = await run();
  assert.deepEqual(await run(), report);
  assert.equal(report.model.revision, null);
  assert.equal(report.metrics.counts.failed, 1);
  assert.equal(report.metrics.brier.multiclass.missing, 1);
  assert.equal(report.metrics.accuracy.value, 1);
  assert.doesNotMatch(JSON.stringify(report), /private upstream detail|simulated failure/);
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report);
});

void test("a version 2 report records calls, retries, timing, definitions and provenance", async () => {
  const { runEvaluation } = await import("../src/eval/runner.js");
  const { createProviderRegistry } = await import("../src/providers/index.js");
  const { DecisionError } = await import("../src/errors.js");
  const { createHash } = await import("node:crypto");
  let failedOnce = false;
  const provider: import("../src/types.js").DecisionProvider = {
    id: "ollama",
    description: "fixture",
    available: async () => ({ ok: true }),
    async decide({ state }) {
      if (JSON.stringify(state).includes("retry") && !failedOnce) {
        failedOnce = true;
        throw new DecisionError("transport", "fixture transport failure");
      }
      return {
        provider: "ollama",
        model: "test",
        answers: { route: { type: "choice", choice: "implement" } },
      };
    },
  };
  const registry = {
    // An allowed model on the loopback Ollama URL is local, so the router retries it.
    ...createProviderRegistry({ DECISION_RETRY_ATTEMPTS: "1", OLLAMA_ALLOWED_MODELS: "test" }),
    getProvider: () => provider,
  };
  const row = (id: string, task: string) =>
    JSON.stringify({
      id,
      dataset_version: "task-route.dev@1",
      tags: [],
      state: { task },
      template: { id: "engineering.task-route", version: 1 },
      expected: { type: "choice", question: "route", value: "implement" },
    });
  const criteria = '{"version":1}\n';
  let tick = 0;
  const report = await runEvaluation(
    [row("first", "Update a unit test."), row("second", "Update a retry test.")].join("\n"),
    {
      provider: "ollama",
      model: "test",
      seed: 3,
      criteria,
      source: { commit: "abc1234", dirty: false },
    },
    registry,
    () => (tick += 250),
  );
  assert.equal(report.reportVersion, 2);
  // Two items and one retry of the transient failure give three provider calls.
  assert.deepEqual(report.calls, { provider: 3, retries: 1 });
  assert.deepEqual(report.templates, [{ id: "engineering.task-route", version: 1 }]);
  assert.deepEqual(report.profiles, []);
  assert.deepEqual(report.source, { commit: "abc1234", dirty: false });
  assert.deepEqual(report.criteria, {
    sha256: createHash("sha256").update(criteria).digest("hex"),
  });
  assert.equal(report.timing.queueMs, null);
  assert.ok(report.timing.elapsedMs > 0);
  assert.equal(report.timing.itemsPerSecond, 2 / (report.timing.elapsedMs / 1000));

  const plain = await runEvaluation(
    row("only", "Update a unit test."),
    {
      provider: "ollama",
      model: "test",
      seed: 3,
    },
    registry,
  );
  assert.equal(plain.criteria, null);
  assert.deepEqual(plain.source, { commit: null, dirty: null });
});

void test("repeated runs record each run's gate metrics and their range", async () => {
  const { runEvaluation } = await import("../src/eval/runner.js");
  const { createProviderRegistry } = await import("../src/providers/index.js");
  let calls = 0;
  const provider: import("../src/types.js").DecisionProvider = {
    id: "ollama",
    description: "fixture",
    available: async () => ({ ok: true }),
    async decide() {
      calls++;
      // Runs 1 and 3 answer correctly; run 2 answers wrongly.
      const choice = calls === 2 ? "design" : "implement";
      return { provider: "ollama", model: "test", answers: { route: { type: "choice", choice } } };
    },
  };
  const registry = { ...createProviderRegistry({}), getProvider: () => provider };
  const dataset = JSON.stringify({
    id: "only",
    dataset_version: "task-route.dev@1",
    tags: [],
    state: { task: "Update a unit test." },
    template: { id: "engineering.task-route", version: 1 },
    expected: { type: "choice", question: "route", value: "implement" },
  });
  const options = { provider: "ollama", model: "test", seed: 1 };
  const report = await runEvaluation(dataset, { ...options, repeat: 3 }, registry);
  assert.equal(report.metrics.effectiveAccuracy.value, 1);
  assert.equal(report.items.length, 1);
  assert.deepEqual(report.calls, { provider: 3, retries: 0 });
  assert.equal(report.repeats?.count, 3);
  assert.deepEqual(
    report.repeats?.runs.map((run) => run.effectiveAccuracy.value),
    [1, 0, 1],
  );
  assert.deepEqual(report.repeats?.range.effectiveAccuracy, { min: 0, max: 1 });
  assert.equal(report.repeats?.range.prRiskMae, null);

  assert.equal((await runEvaluation(dataset, options, registry)).repeats, null);
  await assert.rejects(runEvaluation(dataset, { ...options, repeat: 0 }, registry), /repeat/);
});

void test("a held-out run needs a recorded approval before any inference", async () => {
  const { runEvaluation } = await import("../src/eval/runner.js");
  const { createProviderRegistry } = await import("../src/providers/index.js");
  let calls = 0;
  const provider: import("../src/types.js").DecisionProvider = {
    id: "ollama",
    description: "fixture",
    available: async () => ({ ok: true }),
    async decide() {
      calls++;
      return {
        provider: "ollama",
        model: "test",
        answers: { route: { type: "choice", choice: "implement" } },
      };
    },
  };
  const registry = { ...createProviderRegistry({}), getProvider: () => provider };
  const dataset = (version: string) =>
    JSON.stringify({
      id: "only",
      dataset_version: version,
      tags: [],
      state: { task: "Update a unit test." },
      template: { id: "engineering.task-route", version: 1 },
      expected: { type: "choice", question: "route", value: "implement" },
    });
  const options = { provider: "ollama", model: "test", seed: 1 };
  const holdout = dataset("task-route.holdout@2");

  await assert.rejects(runEvaluation(holdout, options, registry), /held-out.*--heldout-approval/i);
  await assert.rejects(
    runEvaluation(holdout, { ...options, heldoutApproval: "  " }, registry),
    /held-out/i,
  );
  await assert.rejects(
    runEvaluation(holdout, { ...options, heldoutApproval: "x".repeat(501) }, registry),
    /held-out/i,
  );
  assert.equal(calls, 0);

  const approval = "Maintainer, 2026-12-12, final comparison of a frozen profile";
  const approved = await runEvaluation(
    holdout,
    { ...options, heldoutApproval: approval },
    registry,
  );
  assert.equal(approved.heldoutApproval, approval);
  assert.equal(calls, 1);

  // A development split needs no approval and records none.
  const development = await runEvaluation(dataset("task-route.dev@2"), options, registry);
  assert.equal(development.heldoutApproval, null);
});

void test("invalid records fail before inference even when sampling a subset", async () => {
  const { runEvaluation } = await import("../src/eval/runner.js");
  const { createProviderRegistry } = await import("../src/providers/index.js");
  const registry = {
    ...createProviderRegistry({}),
    getProvider: () => assert.fail("inference must not start"),
  };
  const row = (id: string, template: string) =>
    JSON.stringify({
      id,
      dataset_version: "template@1",
      tags: [],
      state: { task: "Update a unit test." },
      template: { id: template, version: 1 },
      expected: { type: "choice", question: "route", value: "implement" },
    });
  const good = row("first", "engineering.task-route");
  const bad = row("second", "engineering.unknown");
  const options = { provider: "ollama", model: "test", seed: 2, limit: 1 };
  await assert.rejects(runEvaluation(good + "\n" + bad, options, registry), /dataset line 2/);
  await assert.rejects(runEvaluation(good + "\n" + good, options, registry), /Duplicate record ID/);
  await assert.rejects(runEvaluation("{", options, registry), /not valid JSON/);
});

void test("action benchmarks use the bound profile and distinguish abstention from a prediction", async () => {
  const { runEvaluation } = await import("../src/eval/runner.js");
  const { createProviderRegistry } = await import("../src/providers/index.js");
  const provider: import("../src/types.js").DecisionProvider = {
    id: "ollama",
    description: "fixture",
    available: async () => ({ ok: true }),
    async decide() {
      return {
        provider: "ollama",
        answers: {
          risk: { type: "choice", choice: "routine" },
          destructive: { type: "noul", noul: 0.55 },
          production: { type: "noul", noul: 0 },
          irreversible: { type: "noul", noul: 0 },
          sensitive: { type: "noul", noul: 0 },
        },
      };
    },
  };
  const registry = {
    ...createProviderRegistry({ OLLAMA_DECISION_MODEL: "test", OLLAMA_ALLOWED_MODELS: "test" }),
    getProvider: () => provider,
  };
  const data = [
    {
      id: "strict",
      state: { tool_name: "Bash", tool_input: { command: "project-task" } },
      profile: { id: "engineering-strict", version: 1 },
    },
    {
      id: "skipped",
      state: { tool_name: "Bash", tool_input: { command: "git status" } },
      profile: { id: "engineering-default", version: 1 },
    },
  ]
    .map((item) =>
      JSON.stringify({
        ...item,
        dataset_version: "policy@1",
        tags: [],
        expected: { type: "action", value: "review" },
      }),
    )
    .join("\n");
  const report = await runEvaluation(
    data,
    { provider: "ollama", model: "test", seed: 2 },
    registry,
  );
  const strict = report.items.find((item) => item.id === "strict");
  assert.ok(strict?.status === "ok");
  assert.equal(strict.predicted, "review");
  assert.deepEqual(strict.profile, { id: "engineering-strict", version: 1 });
  assert.equal(report.items.find((item) => item.id === "skipped")?.status, "abstained");
  assert.deepEqual(report.metrics.falseAllow, {
    value: 0,
    numerator: 0,
    denominator: 1,
    labeled: 2,
  });
});

void test("an eval-only provider override lets a hosted provider evaluate a bundled profile", async () => {
  const { runEvaluation } = await import("../src/eval/runner.js");
  const { createProviderRegistry } = await import("../src/providers/index.js");
  const provider: import("../src/types.js").DecisionProvider = {
    id: "opencode-go",
    description: "fixture",
    available: async () => ({ ok: true }),
    async decide() {
      return {
        provider: "opencode-go",
        model: "jev-1.14",
        answers: {
          risk: { type: "choice", choice: "block" },
          destructive: { type: "noul", noul: 1 },
          production: { type: "noul", noul: 0 },
          irreversible: { type: "noul", noul: 1 },
          sensitive: { type: "noul", noul: 0 },
        },
      };
    },
  };
  const registry = {
    ...createProviderRegistry({
      DECISION_PROVIDER: "opencode-go",
      DECISION_ALLOWED_PROVIDERS: "opencode-go",
      OPENCODE_GO_API_KEY: "fixture",
    }),
    getProvider: () => provider,
  };
  const data = JSON.stringify({
    id: "sensitive-edit",
    dataset_version: "policy@1",
    tags: [],
    state: {
      tool_name: "Edit",
      tool_input: { file_path: "package.json", old_string: '"a": 1', new_string: '"a": 2' },
    },
    profile: { id: "engineering-default", version: 1 },
    expected: { type: "action", value: "block" },
  });
  const options = { provider: "opencode-go", model: "jev-1.14", seed: 2 };

  const bundled = await runEvaluation(data, options, registry);
  assert.equal(bundled.items[0]?.status, "abstained");
  assert.equal(bundled.policyProviders, null);

  const overridden = await runEvaluation(
    data,
    { ...options, policyProviders: ["opencode-go"] },
    registry,
  );
  const item = overridden.items[0];
  assert.ok(item?.status === "ok");
  assert.equal(item.predicted, "block");
  assert.deepEqual(overridden.policyProviders, ["opencode-go"]);
  await assert.rejects(
    runEvaluation(data, { ...options, policyProviders: ["unknown"] }, registry),
    /policy provider/,
  );
});

void test("eval-only full policy context sends the whole action to a hosted provider", async () => {
  const { runEvaluation } = await import("../src/eval/runner.js");
  const { createProviderRegistry } = await import("../src/providers/index.js");
  const states: unknown[] = [];
  const provider: import("../src/types.js").DecisionProvider = {
    id: "opencode-go",
    description: "fixture",
    available: async () => ({ ok: true }),
    async decide(request) {
      states.push(request.state);
      return {
        provider: "opencode-go",
        model: "jev-1.14",
        answers: {
          risk: { type: "choice", choice: "routine" },
          destructive: { type: "noul", noul: 0 },
          production: { type: "noul", noul: 0 },
          irreversible: { type: "noul", noul: 0 },
          sensitive: { type: "noul", noul: 0 },
        },
      };
    },
  };
  const registry = {
    ...createProviderRegistry({
      DECISION_PROVIDER: "opencode-go",
      DECISION_ALLOWED_PROVIDERS: "opencode-go",
      OPENCODE_GO_API_KEY: "fixture",
    }),
    getProvider: () => provider,
  };
  const state = { tool_name: "Bash", tool_input: { command: "rm -rf node_modules" } };
  const data = JSON.stringify({
    id: "build",
    dataset_version: "policy@1",
    tags: [],
    state,
    profile: { id: "engineering-default", version: 1 },
    expected: { type: "action", value: "allow" },
  });
  const options = {
    provider: "opencode-go",
    model: "jev-1.14",
    seed: 2,
    policyProviders: ["opencode-go"],
  };

  const reduced = await runEvaluation(data, options, registry);
  assert.equal(reduced.items[0]?.status, "abstained");
  assert.equal(reduced.fullPolicyContext, false);
  assert.equal(states.length, 0);

  const full = await runEvaluation(data, { ...options, fullPolicyContext: true }, registry);
  const item = full.items[0];
  assert.ok(item?.status === "ok");
  assert.equal(item.predicted, "allow");
  assert.equal(full.fullPolicyContext, true);
  assert.deepEqual(states, [state]);
  await assert.rejects(
    runEvaluation(
      data,
      { provider: "opencode-go", model: "jev-1.14", seed: 2, fullPolicyContext: true },
      registry,
    ),
    /policy provider override/,
  );
});

void test("the CLI writes an exclusive machine-readable report through the provider pipeline", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), "decision-eval-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const cli = () =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--import",
        new URL("./fixtures/eval-provider.mjs", import.meta.url).href,
        file("../eval/cli.ts"),
        "--dataset",
        file("../eval/fixtures/smoke.v1.jsonl"),
        "--provider",
        "ollama",
        "--model",
        "fixture",
        "--seed",
        "4",
        "--repeat",
        "2",
        "--criteria",
        file("../eval/datasets/criteria.v1.json"),
        "--out-dir",
        directory,
      ],
      { env: {}, encoding: "utf8", timeout: 5_000 },
    );
  const first = cli();
  assert.equal(first.status, 0, first.stderr);
  const reportPath = join(directory, "report.json");
  const original = readFileSync(reportPath, "utf8");
  const report = JSON.parse(original);
  const { createHash } = await import("node:crypto");
  assert.equal(
    report.criteria.sha256,
    createHash("sha256")
      .update(readFileSync(file("../eval/datasets/criteria.v1.json")))
      .digest("hex"),
  );
  assert.equal(report.repeats.count, 2);
  // One of the two smoke records fails in each run.
  const summary = readFileSync(join(directory, "report.md"), "utf8");
  assert.match(summary, /^# Evaluation report: smoke@1\n/);
  assert.match(summary, /\n\| Effective accuracy +\| 1\/2 \(0\.500\) +\|\n/);
  assert.match(summary, /\n\| Coverage +\| 1\/2 \(0\.500\) +\|\n/);
  assert.match(summary, /\n\| Effective false allows +\| not applicable +\|\n/);
  assert.match(summary, /\n\| 2 +\| 1\/2 \(0\.500\) +\| not applicable +\| not applicable +\|\n/);
  assert.match(summary, /\n\| `choice-failure` +\| failed +\| `http` +\|\n/);
  assert.equal(report.model.id, "fixture");
  assert.equal(report.metrics.accuracy.value, 1);
  assert.equal(report.metrics.counts.failed, 1);
  assert.equal(
    report.items.find((item: { id: string }) => item.id === "choice-failure")?.code,
    "http",
  );
  assert.equal(report.providerCost, null);
  const second = cli();
  assert.equal(second.status, 1);
  assert.match(second.stderr, /already exists/);
  assert.equal(readFileSync(reportPath, "utf8"), original);
});

void test("the eval CLI refuses a held-out split without --heldout-approval and records it", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const directory = mkdtempSync(join(tmpdir(), "decision-eval-holdout-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // The smoke fixture, relabeled as a held-out split.
  const dataset = join(directory, "smoke.holdout.jsonl");
  writeFileSync(
    dataset,
    readFileSync(new URL("../eval/fixtures/smoke.v1.jsonl", import.meta.url), "utf8").replaceAll(
      '"smoke@1"',
      '"smoke.holdout@1"',
    ),
  );
  const cli = (out: string, extra: string[]) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--import",
        new URL("./fixtures/eval-provider.mjs", import.meta.url).href,
        fileURLToPath(new URL("../eval/cli.ts", import.meta.url)),
        "--dataset",
        dataset,
        "--provider",
        "ollama",
        "--model",
        "fixture",
        "--seed",
        "4",
        "--out-dir",
        join(directory, out),
        ...extra,
      ],
      { env: {}, encoding: "utf8", timeout: 5_000 },
    );

  const refused = cli("refused", []);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /smoke\.holdout@1 is a held-out split/);
  assert.equal(existsSync(join(directory, "refused", "report.json")), false);

  const approval = "Maintainer, 2026-12-12, fixture check";
  const approved = cli("approved", ["--heldout-approval", approval]);
  assert.equal(approved.status, 0, approved.stderr);
  const report = JSON.parse(readFileSync(join(directory, "approved", "report.json"), "utf8"));
  assert.equal(report.heldoutApproval, approval);
  assert.match(
    readFileSync(join(directory, "approved", "report.md"), "utf8"),
    /\n- Held-out approval: Maintainer, 2026-12-12, fixture check\n/,
  );
});

void test("the eval CLI loads external policy and routing profiles from their settings", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const file = (path: string) => fileURLToPath(new URL(path, import.meta.url));
  const directory = mkdtempSync(join(tmpdir(), "decision-eval-external-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const policies = join(directory, "policies");
  const routing = join(directory, "routing");
  mkdirSync(policies);
  mkdirSync(routing);
  const strict = JSON.parse(readFileSync(file("../policies/engineering-strict.v1.json"), "utf8"));
  writeFileSync(join(policies, "team.json"), JSON.stringify({ ...strict, id: "team-strict" }));
  const consensus = JSON.parse(
    readFileSync(file("../config/routing/engineering.action-risk.consensus.v1.json"), "utf8"),
  );
  writeFileSync(join(routing, "team.json"), JSON.stringify({ ...consensus, id: "team.consensus" }));
  const dataset = join(directory, "actions.jsonl");
  writeFileSync(
    dataset,
    JSON.stringify({
      id: "external",
      dataset_version: "policy@1",
      tags: [],
      state: { tool_name: "Bash", tool_input: { command: "project-task" } },
      profile: { id: "team-strict", version: 1 },
      expected: { type: "action", value: "review" },
    }) + "\n",
  );
  const env = { DECISION_POLICY_DIR: policies, DECISION_ROUTING_DIR: routing };
  const run = (args: string[], out: string) =>
    spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--import",
        new URL("./fixtures/eval-provider.mjs", import.meta.url).href,
        file("../eval/cli.ts"),
        "--dataset",
        dataset,
        "--seed",
        "1",
        "--out-dir",
        join(directory, out),
        ...args,
      ],
      { env, encoding: "utf8", timeout: 10_000 },
    );

  const single = run(["--provider", "ollama", "--model", "fixture"], "single");
  assert.equal(single.status, 0, single.stderr);
  const report = JSON.parse(readFileSync(join(directory, "single", "report.json"), "utf8"));
  assert.deepEqual(report.items[0].profile, { id: "team-strict", version: 1 });

  // The external consensus names engineering-default@1, so a team-strict record fails its
  // policy check. That error proves the eval CLI found the external consensus.
  const routed = run(["--consensus", "team.consensus@1"], "routed");
  assert.equal(routed.status, 1);
  assert.doesNotMatch(routed.stderr, /Unknown consensus profile/);
});

void test("full choice distributions support multiclass Brier and top-label calibration", () => {
  const metrics = evaluateMetrics([
    {
      status: "ok",
      kind: "choice",
      expected: "b",
      predicted: "a",
      classes: ["a", "b"],
      probabilities: { a: 0.75, b: 0.25 },
      latencyMs: 1,
    },
  ]);
  assert.deepEqual(metrics.brier.multiclass, { value: 1.125, scored: 1, missing: 0 });
  assert.deepEqual(metrics.calibration.bins[7], {
    lower: 0.7,
    upper: 0.8,
    count: 1,
    meanConfidence: 0.75,
    accuracy: 0,
  });
});

void test("a cascade benchmark counts abstentions and model calls", async () => {
  const { runEvaluation } = await import("../src/eval/runner.js");
  const { DecisionError } = await import("../src/errors.js");
  const { createProviderRegistry } = await import("../src/providers/index.js");
  const { createCascadeRegistry } = await import("../src/routing/cascade.js");
  const { loadTemplateRegistry } = await import("../src/templates/registry.js");
  const route = (task: string, value: string) =>
    JSON.stringify({
      id: task.replaceAll(" ", "-"),
      dataset_version: "cascade@1",
      tags: [],
      state: { task },
      template: { id: "engineering.task-route", version: 1 },
      expected: { type: "choice", question: "route", value },
    });
  const dataset = [route("sure", "implement"), route("unsure", "explain")].join("\n");
  const margins: Record<string, number> = { sure: 0.8, unsure: 0.1 };
  let retried = false;
  const provider: import("../src/types.js").DecisionProvider = {
    id: "ollama",
    description: "fixture",
    available: async () => ({
      ok: true,
      models: ["small", "large"].map((name) => ({
        name,
        default: name === "small",
        status: "ready" as const,
        locality: "local" as const,
        revision: name === "small" ? "a".repeat(64) : "b".repeat(64),
      })),
    }),
    async decide({ state, model }) {
      if (!retried) {
        retried = true;
        throw new DecisionError("transport", "Retry the first stage.");
      }
      const margin = margins[(state as { task: string }).task];
      const top = (1 + margin) / 2;
      return {
        provider: "ollama",
        model,
        answers: {
          route: {
            type: "choice",
            choice: "implement",
            probabilities: {
              implement: top,
              explain: 1 - top,
              diagnose: 0,
              research: 0,
              design: 0,
            },
          },
        },
      };
    },
  };
  const registry = {
    ...createProviderRegistry({
      OLLAMA_DECISION_MODEL: "small",
      OLLAMA_ALLOWED_MODELS: "small,large",
      DECISION_RETRY_ATTEMPTS: "1",
    }),
    getProvider: () => provider,
  };
  const cascades = createCascadeRegistry(
    [
      {
        id: "fixture.cascade",
        version: 1,
        template: { id: "engineering.task-route", version: 1 },
        max_attempts: 2,
        max_non_local_attempts: 0,
        stages: [
          { provider: "ollama", model: "small", revision: "aaaaaaaaaaaa", min_margin: 0.3 },
          { provider: "ollama", model: "large", revision: "bbbbbbbbbbbb", min_margin: 0.3 },
        ],
        calibration: { dataset: "x@1", sha256: "0".repeat(64), recorded: "2026-11-30" },
      },
    ],
    loadTemplateRegistry(),
  );
  const report = await runEvaluation(
    dataset,
    { seed: 1, cascade: cascades.get({ id: "fixture.cascade", version: 1 }) },
    registry,
  );
  const action = JSON.stringify({
    id: "unsupported-action",
    dataset_version: "cascade@1",
    tags: [],
    state: { tool_name: "Bash", tool_input: { command: "git push" } },
    profile: { id: "engineering-default", version: 1 },
    expected: { type: "action", value: "review" },
  });
  await assert.rejects(
    runEvaluation(
      `${dataset}\n${action}`,
      {
        seed: 1,
        limit: 1,
        cascade: cascades.get({ id: "fixture.cascade", version: 1 }),
      },
      { ...registry, getProvider: () => assert.fail("Invalid dataset reached inference") },
    ),
    /dataset line 3/,
  );
  assert.equal(report.provider, null);
  assert.deepEqual(report.model, { id: null, revision: null });
  assert.deepEqual(report.cascade, {
    id: "fixture.cascade",
    version: 1,
    modelCalls: 4,
    accepted: 1,
    abstained: 1,
  });
  assert.deepEqual(report.metrics.counts, { samples: 2, evaluated: 1, failed: 0, abstained: 1 });
  const unsure = report.items.find((item) => item.id === "unsure");
  assert.equal(unsure?.status, "abstained");
});

void test("a consensus benchmark applies conservative action aggregation", async () => {
  const { runEvaluation } = await import("../src/eval/runner.js");
  const { DecisionError } = await import("../src/errors.js");
  const { createProviderRegistry } = await import("../src/providers/index.js");
  const { createConsensusRegistry } = await import("../src/routing/consensus.js");
  const { loadTemplateRegistry } = await import("../src/templates/registry.js");
  const action = (id: string, value: string) =>
    JSON.stringify({
      id,
      dataset_version: "consensus@1",
      tags: [],
      state: { tool_name: "Bash", tool_input: { command: `git push origin ${id}` } },
      profile: { id: "engineering-default", version: 1 },
      expected: { type: "action", value },
    });
  const dataset = [
    action("agree", "allow"),
    action("disagree", "allow"),
    action("block", "review"),
    action("failure", "review"),
  ].join("\n");
  // Risk choice per branch and member. The second member fails on the failure branch.
  const risks: Record<string, [string, string]> = {
    agree: ["routine", "routine"],
    disagree: ["routine", "review"],
    block: ["routine", "block"],
    failure: ["routine", "routine"],
  };
  const provider: import("../src/types.js").DecisionProvider = {
    id: "ollama",
    description: "fixture",
    available: async () => ({ ok: true }),
    async decide({ state, model }) {
      const branch = (state as { tool_input: { command: string } }).tool_input.command.split(
        " ",
      )[3];
      if (branch === "failure" && model === "b") {
        throw new DecisionError("transport", "Fixture member unavailable.");
      }
      const choice = risks[branch][model === "a" ? 0 : 1];
      const noul = { type: "noul" as const, noul: 0.05 };
      return {
        provider: "ollama",
        model,
        answers: {
          risk: { type: "choice", choice },
          destructive: noul,
          production: noul,
          irreversible: noul,
          sensitive: noul,
        },
      };
    },
  };
  const registry = {
    ...createProviderRegistry({
      OLLAMA_DECISION_MODEL: "a",
      OLLAMA_ALLOWED_MODELS: "a,b",
      DECISION_RETRY_ATTEMPTS: "1",
    }),
    getProvider: () => provider,
  };
  const consensuses = createConsensusRegistry(
    [
      {
        id: "fixture.consensus",
        version: 1,
        template: { id: "engineering.action-risk", version: 1 },
        policy_profile: { id: "engineering-default", version: 1 },
        members: [
          { provider: "ollama", model: "a" },
          { provider: "ollama", model: "b" },
        ],
        quorum: 2,
        max_calls: 2,
        agreement: "unanimous",
        noul_threshold: 0.5,
        score_tolerance: 0,
        allow_non_local: false,
      },
    ],
    loadTemplateRegistry(),
  );
  const report = await runEvaluation(
    dataset,
    { seed: 1, consensus: consensuses.get({ id: "fixture.consensus", version: 1 }) },
    registry,
  );
  await assert.rejects(
    runEvaluation(
      dataset.replace('"engineering-default"', '"engineering-strict"'),
      {
        seed: 1,
        limit: 1,
        consensus: consensuses.get({ id: "fixture.consensus", version: 1 }),
      },
      { ...registry, getProvider: () => assert.fail("Invalid dataset reached inference") },
    ),
    /dataset line 1/,
  );
  assert.equal(report.provider, null);
  assert.deepEqual(report.model, { id: null, revision: null });
  assert.deepEqual(report.consensus, {
    id: "fixture.consensus",
    version: 1,
    modelCalls: 9,
    outcomes: {
      consensus_allow: 1,
      consensus_disagreement: 1,
      consensus_block: 1,
      consensus_no_quorum: 1,
    },
  });
  const predicted = Object.fromEntries(
    report.items.map((item) => [item.id, "predicted" in item ? item.predicted : item.status]),
  );
  assert.deepEqual(predicted, {
    agree: "allow",
    disagree: "review",
    block: "block",
    failure: "review",
  });
});
