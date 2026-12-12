import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  fromJsonSchema,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { fixtureEngine } from "./fixtures/engine.js";

function openStdio(
  t: TestContext,
  entry = new URL("../src/index.ts", import.meta.url),
  env: NodeJS.ProcessEnv = {},
) {
  const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(entry)], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = once(child, "close");
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  const watchdog = setTimeout(() => child.kill(), 5_000);
  t.after(async () => {
    child.stdin.end();
    try {
      assert.deepEqual(await closed, [0, null], stderr);
      assert.equal((await lines.next()).done, true, "Unexpected trailing stdout");
    } finally {
      clearTimeout(watchdog);
    }
  });

  function send(message: object) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }

  let sequence = 0;
  return {
    send,
    diagnostics: () => stderr,
    async request(method: string, params: object) {
      const id = ++sequence;
      send({ id, method, params });
      const line = await lines.next();
      assert.equal(line.done, false, stderr);
      const response: { jsonrpc: string; id: number; result?: unknown; error?: unknown } =
        JSON.parse(line.value);
      assert.equal(response.jsonrpc, "2.0");
      assert.equal(response.id, id);
      assert.equal(response.error, undefined);
      return response.result;
    },
  };
}

const defaultPolicy = { id: "engineering-default", version: 1 };

const clientInfo = { name: "decision-protocol-test", version: "1.0.0" };

async function initializeLegacy(client: ReturnType<typeof openStdio>) {
  const result = await client.request("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo,
  });
  assert.match(JSON.stringify(result), /2025-11-25/);
  client.send({ method: "notifications/initialized" });
}

void test("stdio returns a structured gate result alongside equivalent JSON text", async (t) => {
  const client = openStdio(t);
  await initializeLegacy(client);
  const result = await client.request("tools/call", {
    name: "decision_gate",
    arguments: { answers: {} },
  });
  const expected = { action: "review", reasons: ["Policy has no effective rules"] };
  assert.deepEqual(result, {
    content: [{ type: "text", text: JSON.stringify(expected, null, 2) }],
    structuredContent: expected,
  });
  t.after(() => assert.match(client.diagnostics(), /Decision Models MCP server running on stdio/));
});

const advertisedToolSchema = z.object({
  name: z.string(),
  outputSchema: z.looseObject({ type: z.literal("object") }),
  annotations: z.object({ readOnlyHint: z.boolean(), openWorldHint: z.boolean() }),
});
const successSchema = z.object({
  content: z.array(z.object({ type: z.literal("text"), text: z.string() })).length(1),
  structuredContent: z.json(),
  _meta: z.record(z.string(), z.json()).optional(),
});
const errorSchema = z.object({
  content: z.array(z.object({ type: z.literal("text"), text: z.string() })).length(1),
  isError: z.literal(true),
  structuredContent: z.undefined().optional(),
});

for (const era of ["legacy", "modern"] as const) {
  void test(`${era} stdio advertises and returns each tool's structured contract`, async (t) => {
    const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
      DECISION_PROVIDER: "invalid-environment-for-the-injected-server",
    });
    const meta = {
      [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
      [CLIENT_INFO_META_KEY]: clientInfo,
      [CLIENT_CAPABILITIES_META_KEY]: {},
    };
    const request = (method: string, params: object) =>
      client.request(method, era === "modern" ? { ...params, _meta: meta } : params);
    if (era === "legacy") {
      await initializeLegacy(client);
    } else {
      const discovery = z
        .object({ supportedVersions: z.array(z.string()) })
        .parse(await request("server/discover", {}));
      assert.ok(discovery.supportedVersions.includes("2026-07-28"));
    }

    const { tools } = z
      .object({ tools: z.array(advertisedToolSchema) })
      .parse(await request("tools/list", {}));
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    assert.equal(byName.size, 14);
    assert.deepEqual(byName.get("decision_gate")?.annotations, {
      readOnlyHint: true,
      openWorldHint: false,
    });
    assert.deepEqual(byName.get("decision_decide")?.annotations, {
      readOnlyHint: false,
      openWorldHint: true,
    });

    const call = (name: string, args: object) => request("tools/call", { name, arguments: args });
    async function success(name: string, args: object, expected: unknown, expectedText = expected) {
      const advertised = byName.get(name);
      assert.ok(advertised, `${name} is missing`);
      const result = successSchema.parse(await call(name, args));
      const validation = await fromJsonSchema(advertised.outputSchema)["~standard"].validate(
        result.structuredContent,
      );
      assert.equal(validation.issues, undefined, name);
      assert.deepEqual(result.structuredContent, expected);
      assert.deepEqual(JSON.parse(result.content[0].text), expectedText);
    }

    const taskRoute = { id: "engineering.task-route", version: 1 };
    const testDepth = { id: "engineering.test-depth", version: 1 };
    const uri = "decision-template://registry/engineering.task-route/1";
    const resources = z
      .object({ resources: z.array(z.object({ uri: z.string(), mimeType: z.string() })) })
      .parse(await request("resources/list", {})).resources;
    assert.deepEqual(resources.map((entry) => entry.uri).sort(), [
      "decision-template://registry/engineering.action-risk/1",
      "decision-template://registry/engineering.compatibility/1",
      "decision-template://registry/engineering.pr-risk/1",
      "decision-template://registry/engineering.security-sensitivity/1",
      uri,
      "decision-template://registry/engineering.test-depth/1",
    ]);
    assert.ok(resources.every((entry) => entry.mimeType === "application/json"));

    const templateList = successSchema.parse(await call("decision_templates", {}));
    const { templates } = z
      .object({
        templates: z.array(z.object({ id: z.string(), version: z.number(), uri: z.string() })),
      })
      .parse(templateList.structuredContent);
    assert.deepEqual(
      templates.map(({ id, version }) => ({ id, version })),
      [
        { id: "engineering.action-risk", version: 1 },
        { id: "engineering.compatibility", version: 1 },
        { id: "engineering.pr-risk", version: 1 },
        { id: "engineering.security-sensitivity", version: 1 },
        taskRoute,
        testDepth,
      ],
    );
    assert.deepEqual(
      templates.map((entry) => entry.uri),
      resources.map((entry) => entry.uri),
    );
    await success("decision_templates", {}, templateList.structuredContent);
    const riskTemplate = { id: "engineering.action-risk", version: 1 };
    const bundled = { version: 1, source: "bundled" };
    await success(
      "decision_profiles",
      {},
      {
        policies: [
          { id: "engineering-default", template: riskTemplate, ...bundled },
          { id: "engineering-strict", template: riskTemplate, ...bundled },
        ],
        cascades: [{ id: "engineering.task-route.cascade", template: taskRoute, ...bundled }],
        consensuses: [
          { id: "engineering.action-risk.consensus", template: riskTemplate, ...bundled },
        ],
      },
    );

    const definition = z
      .object({ contents: z.array(z.object({ uri: z.literal(uri), text: z.string() })).length(1) })
      .parse(await request("resources/read", { uri }));
    const parsedTemplate = z
      .object({
        id: z.literal(taskRoute.id),
        version: z.literal(1),
        questions: z.record(z.string(), z.json()),
      })
      .parse(JSON.parse(definition.contents[0].text));
    const state = { task: "Explain the compiler output." };
    await success(
      "decision_validate",
      { template: taskRoute, state },
      { template: taskRoute, valid: true },
    );
    await success(
      "decision_validate",
      { template: taskRoute, state: { task: 42 } },
      {
        template: taskRoute,
        valid: false,
        message: "State does not match the template schema.",
      },
    );

    const target = { state, provider: "typesafe", model: "inspect-request" };
    const equivalent = successSchema.parse(
      await call("decision_decide", {
        ...target,
        questions: parsedTemplate.questions,
      }),
    );
    const inspected = z.object({ usage: z.string() }).parse(equivalent.structuredContent);
    assert.deepEqual(JSON.parse(inspected.usage), { state, questions: parsedTemplate.questions });
    await success(
      "decision_run",
      { ...target, template: taskRoute },
      {
        template: taskRoute,
        result: equivalent.structuredContent,
      },
    );
    const invalid = errorSchema.parse(
      await call("decision_run", {
        template: taskRoute,
        state: "provider error",
      }),
    );
    assert.equal(invalid.content[0].text, "State does not match the template schema.");
    for (const template of [{ id: taskRoute.id }, { ...taskRoute, version: 2 }]) {
      errorSchema.parse(await call("decision_run", { template, state }));
    }

    // The fixture reports no model revisions, so no cascade stage counts as calibrated.
    const cascade = { id: "engineering.task-route.cascade", version: 1 };
    await success(
      "decision_cascade",
      { cascade, state },
      {
        cascade,
        template: taskRoute,
        status: "abstained",
        stages: ["strands-decider:2b", "d3:4b"].map((model) => ({
          provider: "ollama",
          model,
          outcome: "uncalibrated",
        })),
      },
    );
    const badState = errorSchema.parse(
      await call("decision_cascade", { cascade, state: "provider error" }),
    );
    assert.equal(badState.content[0].text, "State does not match the template schema.");
    errorSchema.parse(
      await call("decision_cascade", { cascade: { ...cascade, version: 2 }, state }),
    );

    // The fixture gives each member the same answers, so the bundled members agree.
    const consensus = { id: "engineering.action-risk.consensus", version: 1 };
    const actionRisk = { id: "engineering.action-risk", version: 1 };
    const actionState = { tool_name: "Bash", tool_input: { command: "git status" } };
    const agreed = successSchema.parse(
      await call("decision_consensus", { consensus, state: actionState }),
    );
    const consensusTool = byName.get("decision_consensus");
    assert.ok(consensusTool);
    const consensusValidation = await fromJsonSchema(consensusTool.outputSchema)[
      "~standard"
    ].validate(agreed.structuredContent);
    assert.equal(consensusValidation.issues, undefined);
    const agreedContent = z
      .object({
        consensus: z.json(),
        template: z.json(),
        status: z.string(),
        result: z.object({ provider: z.string(), model: z.string() }).loose(),
        members: z.array(z.object({ model: z.string(), outcome: z.string() }).loose()),
      })
      .parse(agreed.structuredContent);
    assert.deepEqual(agreedContent.consensus, consensus);
    assert.deepEqual(agreedContent.template, actionRisk);
    assert.equal(agreedContent.status, "agreed");
    assert.deepEqual(
      [agreedContent.result.provider, agreedContent.result.model],
      ["ollama", "d1-omni:600m"],
    );
    assert.deepEqual(
      agreedContent.members.map(({ model, outcome }) => [model, outcome]),
      [
        ["d1-omni:600m", "ok"],
        ["d3:4b", "ok"],
      ],
    );
    assert.deepEqual(JSON.parse(agreed.content[0].text), agreed.structuredContent);
    errorSchema.parse(
      await call("decision_consensus", { consensus: { ...consensus, version: 2 }, state }),
    );

    const questions = { flag: { type: "noul", instructions: "Apply the flag?" } };
    const response = {
      provider: "ollama",
      model: "fixture-model",
      usage: { input_tokens: 12 },
    };
    await success(
      "decision_decide",
      { state: "fixture", questions, provider: "typesafe", model: "custom" },
      {
        ...response,
        provider: "typesafe",
        model: "custom",
        answers: { flag: { type: "noul", noul: 0.1 } },
      },
    );
    await success(
      "decision_classify",
      { state: "fixture", labels: { keep: null, discard: null } },
      {
        ...response,
        answers: { classification: { type: "choice", choice: "keep", confidence: 0.95 } },
      },
    );
    await success(
      "decision_boolean",
      { state: "fixture", question: "Apply the flag?" },
      {
        ...response,
        answers: { judgement: { type: "noul", noul: 0.1 } },
      },
    );
    await success(
      "decision_score",
      { state: "fixture", instructions: "Score the item", criteria: ["Low", "High"] },
      {
        ...response,
        answers: { score: { type: "score", score: 0.5, legend: { "0": "Low", "1": "High" } } },
      },
    );
    const batch = [0.1, 0.8].map((noul) => ({
      ...response,
      answers: { flag: { type: "noul", noul } },
    }));
    await success(
      "decision_batch",
      { states: ["first", "second"], questions },
      { results: batch },
      batch,
    );
    const partial = [
      { index: 0, status: "ok", result: batch[0] },
      { index: 1, status: "error", code: "transport" },
      { index: 2, status: "ok", result: batch[1] },
    ];
    await success(
      "decision_batch",
      { states: ["first", "provider error", "second"], questions, failure_mode: "partial" },
      { results: partial },
      partial,
    );
    const failedBatch = errorSchema.parse(
      await call("decision_batch", { states: ["first", "provider error"], questions }),
    );
    assert.equal(failedBatch.content[0].text, "Fixture provider unavailable.");
    await success(
      "decision_gate",
      { answers: {} },
      {
        action: "review",
        reasons: ["Policy has no effective rules"],
      },
    );
    await success(
      "decision_providers",
      {},
      {
        default: "ollama",
        providers: ["ollama", "typesafe"].map((id) => ({
          id,
          description: `${id} fixture provider`,
          ok: true,
          readiness: "unknown",
        })),
      },
    );

    const action = { tool_name: "Bash", tool_input: { command: "git status" } };
    await success("decision_action_policy", action, {
      action: "allow",
      status: "skipped",
      reasonCode: "out_of_scope",
      profile: defaultPolicy,
      reasons: ["Action did not match the configured decision-review scope."],
      evaluated: false,
    });
    await success(
      "decision_action_policy",
      { ...action, scope: "all" },
      {
        action: "allow",
        reasons: [],
        evaluated: true,
        status: "evaluated",
        profile: defaultPolicy,
        reasonCode: "policy_allow",
        provider: "ollama",
        model: "fixture-model",
        answers: {
          risk: { type: "choice", choice: "routine", confidence: 0.95 },
          destructive: { type: "noul", noul: 0.1 },
          production: { type: "noul", noul: 0.1 },
          irreversible: { type: "noul", noul: 0.1 },
          sensitive: { type: "noul", noul: 0.1 },
        },
      },
    );
    await success("decision_action_policy", { ...action, output: "codex_pre_tool_use" }, {});
    await success(
      "decision_action_policy",
      { ...action, output: "codex_pre_tool_use", scope: "all", model: "policy-block" },
      {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason:
            "Decision model policy blocked this action: risk: choice 'block' is blocked",
        },
      },
    );
    await success(
      "decision_action_policy",
      { ...action, output: "codex_pre_tool_use", scope: "all", model: "policy-review" },
      {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          additionalContext:
            "Decision model policy marked this action for review: risk: choice 'review' requires review. " +
            "Do not bypass normal Codex permission checks. If the action is consequential and Codex does not request approval, ask the user before performing it.",
        },
      },
    );

    errorSchema.parse(await call("decision_batch", { states: [], questions }));
    const providerError = errorSchema.parse(
      await call("decision_decide", { state: "provider error", questions }),
    );
    assert.equal(providerError.content[0].text, "Fixture provider unavailable.");
  });
}

for (const [source, env] of [
  ["environment", { DECISION_ACTION_POLICY_FAILURE_MODE: "block" }],
  ["strict profile", { DECISION_POLICY_PROFILE: "engineering-strict@1" }],
] as const) {
  void test(`Codex hook denies an oversized patch with block mode from ${source}`, async (t) => {
    const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
      ...env,
    });
    await initializeLegacy(client);

    const result = successSchema.parse(
      await client.request("tools/call", {
        name: "decision_action_policy",
        arguments: {
          tool_name: "apply_patch",
          tool_input: "x".repeat(33 * 1024),
          output: "codex_pre_tool_use",
        },
      }),
    );
    assert.equal(
      z
        .object({ hookSpecificOutput: z.object({ permissionDecision: z.string() }) })
        .parse(result.structuredContent).hookSpecificOutput.permissionDecision,
      "deny",
    );
  });
}

void test("Codex hook denies a handled provider timeout in block mode", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "decision-timeout-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "audit.jsonl");
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
    DECISION_ACTION_POLICY_FAILURE_MODE: "block",
    DECISION_TELEMETRY_FILE: file,
  });
  await initializeLegacy(client);

  const result = successSchema.parse(
    await client.request("tools/call", {
      name: "decision_action_policy",
      arguments: {
        tool_name: "Bash",
        tool_input: { command: "git status" },
        scope: "all",
        output: "codex_pre_tool_use",
        model: "policy-timeout",
      },
    }),
  );
  assert.deepEqual(result.structuredContent, {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        "Decision model policy blocked this action: Decision policy failed (timeout)",
    },
  });
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  const { status, outcome, action, errorCode, attempts } = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(
    { status, outcome, action, errorCode, attempts },
    {
      status: "error",
      outcome: "failed",
      action: "block",
      errorCode: "timeout",
      attempts: [{ provider: "ollama", model: "policy-timeout", outcome: "timeout" }],
    },
  );
});

for (const mode of ["native", "review"] as const) {
  void test(`invalid provider answers require policy review in ${mode} mode`, async (t) => {
    const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
      DECISION_ACTION_POLICY_FAILURE_MODE: mode,
    });
    await initializeLegacy(client);

    const call = (output: string, extra: object = {}) =>
      client.request("tools/call", {
        name: "decision_action_policy",
        arguments: {
          tool_name: "Bash",
          tool_input: { command: "git status" },
          scope: "all",
          output,
          model: "policy-invalid",
          ...extra,
        },
      });

    const result = successSchema.parse(await call("result", { failureMode: "native" }));
    assert.deepEqual(result.structuredContent, {
      status: "failed",
      action: "review",
      evaluated: false,
      reasonCode: "invalid_response",
      profile: defaultPolicy,
      reasons: ["Decision policy failed (invalid_response)"],
    });
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);

    const hook = successSchema.parse(await call("codex_pre_tool_use"));
    const { hookSpecificOutput } = z
      .object({
        hookSpecificOutput: z.strictObject({
          hookEventName: z.literal("PreToolUse"),
          additionalContext: z.string(),
        }),
      })
      .parse(hook.structuredContent);
    assert.match(hookSpecificOutput.additionalContext, /invalid_response/);
  });
}

void test("MCP rejects reserved JSON keys and excessive nesting without a stack overflow", async (t) => {
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url));
  await initializeLegacy(client);
  const flag = { type: "noul", instructions: "Apply the flag?" };
  const questions = { flag };
  const badInputs = [
    { state: JSON.parse('{"nested":[{"__proto__":1}]}'), questions, message: /__proto__/ },
    { state: "fixture", questions: { flag, ["__proto__"]: flag }, message: /__proto__/ },
    {
      state: JSON.parse(`${"[".repeat(2000)}0${"]".repeat(2000)}`),
      questions,
      message: /nesting depth/,
    },
  ];
  for (const { message, ...args } of badInputs) {
    const error = errorSchema.parse(
      await client.request("tools/call", {
        name: "decision_decide",
        arguments: args,
      }),
    );
    assert.match(error.content[0].text, message);
  }
});

void test("native policy failures and recursive skips make no Codex permission decision", async (t) => {
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url));
  await initializeLegacy(client);
  const call = (tool_name: string, output: string) =>
    client.request("tools/call", {
      name: "decision_action_policy",
      arguments: {
        tool_name,
        tool_input: { command: "git status" },
        scope: "all",
        output,
        model: "policy-timeout",
      },
    });

  const native = successSchema.parse(await call("Bash", "codex_pre_tool_use"));
  assert.deepEqual(native.structuredContent, {});
  assert.deepEqual(native._meta?.["decision-models/policy"], {
    profile: defaultPolicy,
    reasonCode: "timeout",
  });
  const skipped = successSchema.parse(
    await call("mcp__decision_models__decision_decide", "result"),
  );
  assert.deepEqual(skipped.structuredContent, {
    action: "allow",
    status: "skipped",
    evaluated: false,
    reasonCode: "recursive_tool",
    profile: defaultPolicy,
    reasons: ["Action did not match the configured decision-review scope."],
  });
});

void test("the Codex matcher sends unknown shell commands to the trusted strict scope", async (t) => {
  const { readFile } = await import("node:fs/promises");
  const hookFile = await readFile(
    new URL("../integrations/codex/hooks.json", import.meta.url),
    "utf8",
  );
  const group = z
    .object({
      hooks: z.object({
        PreToolUse: z
          .array(
            z.object({
              matcher: z.string(),
              hooks: z
                .array(z.object({ tool: z.string(), input: z.record(z.string(), z.json()) }))
                .length(1),
            }),
          )
          .length(1),
      }),
    })
    .parse(JSON.parse(hookFile)).hooks.PreToolUse[0];
  const matcher = new RegExp(group.matcher);
  assert.ok(matcher.test("Bash"));
  assert.ok(matcher.test("apply_patch"));
  assert.equal(matcher.test("mcp__decision_models__decision_action_policy"), false);

  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
    DECISION_ACTION_POLICY_SCOPE: "strict",
  });
  await initializeLegacy(client);
  const hook = group.hooks[0];
  const result = successSchema.parse(
    await client.request("tools/call", {
      name: hook.tool,
      arguments: {
        ...hook.input,
        tool_name: "Bash",
        tool_input: { command: "project-task --check" },
        model: "policy-review",
      },
    }),
  );
  assert.match(JSON.stringify(result.structuredContent), /requires review/);
  assert.doesNotMatch(JSON.stringify(result.structuredContent), /permissionDecision/);
});

// Strict, so a field that Codex renames or adds, or a required field it drops, fails here and
// prompts a new recording. tool_target_is_remote appears only on apply_patch calls.
const codexFixture = z
  .object({
    host: z.literal("codex"),
    version: z.string(),
    records: z
      .array(
        z.strictObject({
          hookInput: z.strictObject({
            session_id: z.string(),
            turn_id: z.string(),
            transcript_path: z.string(),
            cwd: z.string(),
            hook_event_name: z.literal("PreToolUse"),
            model: z.string(),
            permission_mode: z.string(),
            tool_name: z.string(),
            tool_input: z.record(z.string(), z.json()),
            tool_use_id: z.string(),
            tool_target_is_remote: z.boolean().optional(),
          }),
          mcpToolArguments: z.strictObject({
            tool_name: z.string(),
            tool_input: z.record(z.string(), z.json()),
          }),
        }),
      )
      .min(1),
  })
  .parse(
    JSON.parse(
      readFileSync(new URL("./fixtures/hosts/codex-0.177.1.json", import.meta.url), "utf8"),
    ),
  );

void test("the Codex hook file maps recorded calls to deny or model context, never to ask", async (t) => {
  const group = z
    .object({
      hooks: z.object({
        PreToolUse: z
          .array(
            z.object({
              matcher: z.string(),
              hooks: z
                .array(z.object({ tool: z.string(), input: z.record(z.string(), z.string()) }))
                .length(1),
            }),
          )
          .length(1),
      }),
    })
    .parse(
      JSON.parse(
        readFileSync(new URL("../integrations/codex/hooks.json", import.meta.url), "utf8"),
      ),
    ).hooks.PreToolUse[0];
  // The recorded arguments below replace these placeholders, so check the mapping itself.
  assert.deepEqual(group.hooks[0].input, {
    tool_name: "${tool_name}",
    tool_input: "${tool_input}",
    output: "codex_pre_tool_use",
  });
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url));
  await initializeLegacy(client);

  for (const { hookInput, mcpToolArguments } of codexFixture.records) {
    // Codex substitutes "${tool_input}" as an object, unlike Claude Code's JSON text.
    assert.equal(mcpToolArguments.tool_name, hookInput.tool_name);
    assert.deepEqual(mcpToolArguments.tool_input, hookInput.tool_input);
    assert.ok(new RegExp(group.matcher).test(hookInput.tool_name), hookInput.tool_name);

    const call = (model: string) =>
      client.request("tools/call", {
        name: group.hooks[0].tool,
        arguments: { ...group.hooks[0].input, ...mcpToolArguments, scope: "all", model },
      });
    const blocked = successSchema.parse(await call("policy-block"));
    assert.deepEqual(blocked.structuredContent, {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          "Decision model policy blocked this action: risk: choice 'block' is blocked",
      },
    });
    const reviewed = successSchema.parse(await call("policy-review"));
    assert.match(JSON.stringify(reviewed.structuredContent), /additionalContext/);
    assert.doesNotMatch(JSON.stringify(reviewed.structuredContent), /permissionDecision/);
  }
});

// Strict, so a field that Claude Code renames, adds or drops fails here and prompts a new recording.
const claudeCodeFixture = z
  .object({
    host: z.literal("claude-code"),
    version: z.string(),
    records: z
      .array(
        z.strictObject({
          hookInput: z.strictObject({
            session_id: z.string(),
            transcript_path: z.string(),
            cwd: z.string(),
            prompt_id: z.string(),
            permission_mode: z.string(),
            effort: z.strictObject({ level: z.string() }),
            hook_event_name: z.literal("PreToolUse"),
            tool_name: z.string(),
            tool_input: z.record(z.string(), z.json()),
            tool_use_id: z.string(),
          }),
          mcpToolArguments: z.strictObject({ tool_name: z.string(), tool_input: z.string() }),
        }),
      )
      .min(1),
  })
  .parse(
    JSON.parse(
      readFileSync(new URL("./fixtures/hosts/claude-code-2.1.333.json", import.meta.url), "utf8"),
    ),
  );

void test("Claude Code hook asks the user to confirm a review result from recorded hook arguments", async (t) => {
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url));
  await initializeLegacy(client);
  const recorded = claudeCodeFixture.records[0].mcpToolArguments;

  const result = successSchema.parse(
    await client.request("tools/call", {
      name: "decision_action_policy",
      arguments: {
        ...recorded,
        output: "claude_code_pre_tool_use",
        scope: "all",
        model: "policy-review",
      },
    }),
  );
  assert.deepEqual(result.structuredContent, {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "ask",
      permissionDecisionReason:
        "Decision model policy requires review: risk: choice 'review' requires review",
    },
  });
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
});

void test("Claude Code hook parses the JSON string tool input before applying the default scope", async (t) => {
  // Claude Code substitutes "${tool_input}" as compact JSON text, not as an object.
  for (const { hookInput, mcpToolArguments } of claudeCodeFixture.records) {
    assert.equal(mcpToolArguments.tool_name, hookInput.tool_name);
    assert.equal(mcpToolArguments.tool_input, JSON.stringify(hookInput.tool_input));
  }
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url));
  await initializeLegacy(client);

  const result = successSchema.parse(
    await client.request("tools/call", {
      name: "decision_action_policy",
      arguments: {
        tool_name: "Bash",
        tool_input: JSON.stringify({ command: "rm -rf build", description: "Remove build output" }),
        output: "claude_code_pre_tool_use",
        model: "policy-block",
      },
    }),
  );
  assert.deepEqual(result.structuredContent, {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason:
        "Decision model policy blocked this action: risk: choice 'block' is blocked",
    },
  });
});

// Claude Code matcher rules: only letters, digits, _, -, spaces, commas and | form a list of
// exact names; anything else is an unanchored JavaScript regular expression.
function claudeCodeMatcherMatches(matcher: string, toolName: string): boolean {
  if (matcher === "" || matcher === "*") return true;
  if (/^[A-Za-z0-9_\-\s,|]+$/.test(matcher)) {
    return matcher.split(/[|,]/).some((name) => name.trim() === toolName);
  }
  return new RegExp(matcher).test(toolName);
}

void test("the Claude Code hook file sends recorded shell and edit calls to the policy tool without recursion", async (t) => {
  const hookFile = JSON.parse(
    readFileSync(new URL("../integrations/claude-code/hooks.json", import.meta.url), "utf8"),
  );
  const group = z
    .object({
      hooks: z.object({
        PreToolUse: z
          .array(
            z.object({
              matcher: z.string(),
              hooks: z
                .array(
                  z.strictObject({
                    type: z.literal("mcp_tool"),
                    server: z.literal("decision-models"),
                    tool: z.literal("decision_action_policy"),
                    input: z.record(z.string(), z.string()),
                    timeout: z.number(),
                    statusMessage: z.string(),
                  }),
                )
                .length(1),
            }),
          )
          .length(1),
      }),
    })
    .parse(hookFile).hooks.PreToolUse[0];

  for (const name of ["Bash", "PowerShell", "Edit", "Write"]) {
    assert.ok(claudeCodeMatcherMatches(group.matcher, name), name);
  }
  for (const name of [
    "Read",
    "NotebookEdit",
    "mcp__decision-models__decision_action_policy",
    "mcp__plugin_tools_decision-models__decision_action_policy",
  ]) {
    assert.equal(claudeCodeMatcherMatches(group.matcher, name), false, name);
  }

  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
    DECISION_ACTION_POLICY_SCOPE: "strict",
  });
  await initializeLegacy(client);
  const hook = group.hooks[0];
  for (const { hookInput, mcpToolArguments } of claudeCodeFixture.records) {
    // Apply the substitution recorded from the host: whole-field placeholders become JSON text.
    const substituted = Object.fromEntries(
      Object.entries(hook.input).map(([key, value]) => [
        key,
        value.replace(/^\$\{(tool_name|tool_input)\}$/, (_match, field: string) =>
          field === "tool_name" ? hookInput.tool_name : JSON.stringify(hookInput.tool_input),
        ),
      ]),
    );
    assert.deepEqual(
      { tool_name: substituted.tool_name, tool_input: substituted.tool_input },
      mcpToolArguments,
    );
    const result = successSchema.parse(
      await client.request("tools/call", {
        name: hook.tool,
        arguments: { ...substituted, model: "policy-review" },
      }),
    );
    assert.equal(
      z
        .object({ hookSpecificOutput: z.object({ permissionDecision: z.string() }) })
        .parse(result.structuredContent).hookSpecificOutput.permissionDecision,
      "ask",
      hookInput.tool_name,
    );
  }
});

void test("Claude Code hook leaves allowed actions and native failures to Claude Code permissions", async (t) => {
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url));
  await initializeLegacy(client);
  const call = (extra: object) =>
    client.request("tools/call", {
      name: "decision_action_policy",
      arguments: {
        ...claudeCodeFixture.records[0].mcpToolArguments,
        output: "claude_code_pre_tool_use",
        scope: "all",
        ...extra,
      },
    });

  const allowed = successSchema.parse(await call({}));
  assert.deepEqual(allowed.structuredContent, {});
  assert.deepEqual(allowed._meta?.["decision-models/policy"], {
    profile: defaultPolicy,
    reasonCode: "policy_allow",
  });
  const timedOut = successSchema.parse(await call({ model: "policy-timeout" }));
  assert.deepEqual(timedOut.structuredContent, {});
  assert.deepEqual(timedOut._meta?.["decision-models/policy"], {
    profile: defaultPolicy,
    reasonCode: "timeout",
  });
});

for (const [failureMode, permissionDecision] of [
  ["native", "ask"],
  ["block", "deny"],
] as const) {
  void test(`Claude Code hook returns ${permissionDecision} for malformed tool input in ${failureMode} mode`, async (t) => {
    const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
      DECISION_ACTION_POLICY_FAILURE_MODE: failureMode,
    });
    await initializeLegacy(client);

    for (const tool_input of [
      "rm -rf build",
      '["rm -rf build"]',
      "null",
      null,
      ["rm -rf build"],
      5,
    ]) {
      const result = successSchema.parse(
        await client.request("tools/call", {
          name: "decision_action_policy",
          arguments: { tool_name: "Bash", tool_input, output: "claude_code_pre_tool_use" },
        }),
      );
      assert.deepEqual(result.structuredContent, {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision,
          permissionDecisionReason:
            permissionDecision === "deny"
              ? "Decision model policy blocked this action: Invalid action policy tool input"
              : "Decision model policy requires review: Invalid action policy tool input",
        },
      });
    }
  });
}

void test("the production stdio entry point exposes an operator template as a resource and validation target", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "decision-template-mcp-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const definition = {
    id: "local.example",
    version: 3,
    description: "Validate a local example.",
    state_schema: { type: "string", minLength: 2 },
    questions: { check: { type: "noul", instructions: "Does the example pass?" } },
  };
  writeFileSync(join(directory, "custom.json"), JSON.stringify(definition));
  const client = openStdio(t, undefined, { DECISION_TEMPLATE_DIR: directory });
  await initializeLegacy(client);

  const uri = "decision-template://registry/local.example/3";
  const result = z
    .object({ contents: z.array(z.object({ uri: z.literal(uri), text: z.string() })).length(1) })
    .parse(await client.request("resources/read", { uri }));
  assert.deepEqual(JSON.parse(result.contents[0].text), definition);
  const template = { id: definition.id, version: definition.version };
  const validated = successSchema.parse(
    await client.request("tools/call", {
      name: "decision_validate",
      arguments: { template, state: "valid local state" },
    }),
  );
  assert.deepEqual(validated.structuredContent, { template, valid: true });
});

void test("a caller cannot weaken the launch-selected policy profile", async (t) => {
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
    DECISION_POLICY_PROFILE: "engineering-strict@1",
    DECISION_ACTION_POLICY_FAILURE_MODE: "native",
  });
  await initializeLegacy(client);
  const profile = { id: "engineering-strict", version: 1 };
  const args = {
    tool_name: "Bash",
    tool_input: { command: "project-task" },
    scope: "consequential",
    model: "policy-timeout",
    profile: "engineering-default@1",
  };
  const call = (arguments_: object) =>
    client.request("tools/call", { name: "decision_action_policy", arguments: arguments_ });

  const result = successSchema.parse(await call(args));
  assert.deepEqual(result.structuredContent, {
    profile,
    evaluated: false,
    status: "failed",
    action: "block",
    reasonCode: "timeout",
    reasons: ["Decision policy failed (timeout)"],
  });
  const restricted = successSchema.parse(await call({ ...args, provider: "typesafe" }));
  assert.deepEqual(restricted.structuredContent, {
    profile,
    evaluated: false,
    status: "skipped",
    action: "review",
    reasonCode: "provider_restricted",
    reasons: ["The action policy profile restricts this decision provider"],
  });
});

void test("an unknown or unversioned policy profile stops the stdio server at startup", () => {
  for (const selection of ["engineering-strict", "engineering-strict@2", ""]) {
    const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
    const processResult = spawnSync(process.execPath, ["--import", "tsx", entry], {
      env: { DECISION_POLICY_PROFILE: selection },
      input: "",
      encoding: "utf8",
      timeout: 5_000,
    });
    assert.equal(processResult.status, 1, processResult.stderr);
    assert.equal(processResult.stdout, "");
    assert.match(
      processResult.stderr,
      /DECISION_POLICY_PROFILE must name an installed profile and version/,
    );
  }
});

void test("Codex observe mode reports a block without returning a hook decision", async (t) => {
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
    DECISION_ACTION_POLICY_MODE: "observe",
  });
  await initializeLegacy(client);
  const result = successSchema.parse(
    await client.request("tools/call", {
      name: "decision_action_policy",
      arguments: {
        tool_name: "Bash",
        tool_input: { command: "private-action-input" },
        scope: "all",
        output: "codex_pre_tool_use",
        model: "policy-block",
        mode: "enforce",
      },
    }),
  );
  assert.deepEqual(result.structuredContent, {});
  assert.equal(result.content[0].text, "{}");
  assert.deepEqual(result._meta?.["decision-models/policy"], {
    event: "decision_policy_observation",
    adapter: "codex",
    status: "evaluated",
    profile: defaultPolicy,
    provider: "ollama",
    model: "policy-block",
    reasonCode: "policy_block",
    outcome: "would_block",
  });
  t.after(() => {
    assert.match(client.diagnostics(), /"event":"decision_policy_observation"/);
    assert.doesNotMatch(client.diagnostics(), /private-action-input/);
  });
});

void test("Claude Code observe mode reports a block as a claude-code observation without a hook decision", async (t) => {
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
    DECISION_ACTION_POLICY_MODE: "observe",
  });
  await initializeLegacy(client);
  const result = successSchema.parse(
    await client.request("tools/call", {
      name: "decision_action_policy",
      arguments: {
        tool_name: "Bash",
        tool_input: JSON.stringify({ command: "rm -rf private-action-input" }),
        output: "claude_code_pre_tool_use",
        model: "policy-block",
      },
    }),
  );
  assert.deepEqual(result.structuredContent, {});
  assert.deepEqual(result._meta?.["decision-models/policy"], {
    event: "decision_policy_observation",
    adapter: "claude-code",
    status: "evaluated",
    profile: defaultPolicy,
    provider: "ollama",
    model: "policy-block",
    reasonCode: "policy_block",
    outcome: "would_block",
  });
  t.after(() => {
    assert.match(client.diagnostics(), /"adapter":"claude-code"/);
    assert.doesNotMatch(client.diagnostics(), /private-action-input/);
  });
});

void test("Codex consensus observations report evaluated members without action data", async (t) => {
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
    DECISION_ACTION_POLICY_MODE: "observe",
    DECISION_ACTION_POLICY_CONSENSUS: "engineering.action-risk.consensus@1",
  });
  await initializeLegacy(client);
  const result = successSchema.parse(
    await client.request("tools/call", {
      name: "decision_action_policy",
      arguments: {
        tool_name: "Bash",
        tool_input: { command: "git push private-action-input split-block" },
        output: "codex_pre_tool_use",
      },
    }),
  );
  const expected = {
    event: "decision_policy_observation",
    adapter: "codex",
    status: "evaluated",
    profile: defaultPolicy,
    consensus: { id: "engineering.action-risk.consensus", version: 1 },
    members: [
      { provider: "ollama", model: "d1-omni:600m" },
      { provider: "ollama", model: "d3:4b" },
    ],
    reasonCode: "consensus_block",
    outcome: "would_block",
  };
  assert.deepEqual(result.structuredContent, {});
  assert.deepEqual(result._meta?.["decision-models/policy"], expected);
  t.after(() => {
    const line = client
      .diagnostics()
      .split("\n")
      .find((entry) => entry.includes('"event":"decision_policy_observation"'));
    assert.ok(line);
    assert.deepEqual(JSON.parse(line), expected);
    assert.doesNotMatch(client.diagnostics(), /private-action-input/);
  });
});

void test("an opted-in cache reuses decision results but not action-policy results", async (t) => {
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
    DECISION_CACHE_TTL_MS: "60000",
  });
  await initializeLegacy(client);
  const call = async (name: string, arguments_: object) =>
    successSchema.parse(await client.request("tools/call", { name, arguments: arguments_ }));
  const cacheStatus = (result: z.infer<typeof successSchema>) =>
    result._meta?.["decision-models/cache"];

  const decideArgs = {
    state: { task: "Update a unit test." },
    questions: {
      route: { type: "choice", instructions: "Route.", criteria: { a: null, b: null } },
    },
    model: "observe-call-count",
  };
  const first = await call("decision_decide", decideArgs);
  const second = await call("decision_decide", decideArgs);
  assert.deepEqual(cacheStatus(first), { status: "miss" });
  assert.deepEqual(cacheStatus(second), { status: "hit" });
  assert.deepEqual(second.structuredContent, first.structuredContent);
  assert.equal(second.content[0].text, first.content[0].text);

  const runArgs = {
    template: { id: "engineering.task-route", version: 1 },
    state: decideArgs.state,
    model: "observe-call-count",
  };
  assert.deepEqual(cacheStatus(await call("decision_run", runArgs)), { status: "miss" });
  assert.deepEqual(cacheStatus(await call("decision_run", runArgs)), { status: "hit" });

  const policyArgs = {
    tool_name: "Bash",
    tool_input: { command: "project-task" },
    scope: "all",
    model: "observe-call-count",
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal(cacheStatus(await call("decision_action_policy", policyArgs)), undefined);
  }
  t.after(() =>
    assert.equal(client.diagnostics().match(/policy fixture reached provider/g)?.length, 4),
  );
});

void test("disabled Codex hooks skip inference while explicit policy calls still run", async (t) => {
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
    DECISION_ACTION_POLICY_MODE: "disabled",
  });
  await initializeLegacy(client);
  const args = {
    tool_name: "Bash",
    tool_input: { command: "project-task" },
    scope: "all",
    model: "observe-call-count",
  };
  const call = (output: string) =>
    client.request("tools/call", {
      name: "decision_action_policy",
      arguments: { ...args, output },
    });
  const hook = successSchema.parse(await call("codex_pre_tool_use"));
  assert.deepEqual(hook.structuredContent, {});
  assert.equal(hook._meta, undefined);
  const direct = successSchema.parse(await call("result"));
  assert.equal(
    z.object({ status: z.string() }).parse(direct.structuredContent).status,
    "evaluated",
  );
  t.after(() =>
    assert.equal(client.diagnostics().match(/policy fixture reached provider/g)?.length, 1),
  );
});

void test("an opted-in consensus profile decides live action policy unless the caller names a model", async (t) => {
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
    DECISION_ACTION_POLICY_CONSENSUS: "engineering.action-risk.consensus@1",
  });
  await initializeLegacy(client);
  const consensus = { id: "engineering.action-risk.consensus", version: 1 };
  const call = (command: string, extra: object = {}) =>
    client.request("tools/call", {
      name: "decision_action_policy",
      arguments: { tool_name: "Bash", tool_input: { command }, scope: "all", ...extra },
    });

  const agreed = successSchema.parse(await call("git status"));
  assert.deepEqual(agreed.structuredContent, {
    profile: defaultPolicy,
    consensus,
    status: "evaluated",
    action: "allow",
    reasonCode: "consensus_allow",
    reasons: ["All consensus members allowed the action"],
    members: ["d1-omni:600m", "d3:4b"].map((model) => ({
      provider: "ollama",
      model,
      status: "evaluated",
      action: "allow",
      reasonCode: "policy_allow",
    })),
  });

  const split = successSchema.parse(
    await call("git status split-block", { output: "codex_pre_tool_use" }),
  );
  assert.deepEqual(split._meta?.["decision-models/policy"], {
    profile: defaultPolicy,
    consensus,
    reasonCode: "consensus_block",
  });
  assert.equal(
    z
      .object({ hookSpecificOutput: z.object({ permissionDecision: z.string() }) })
      .parse(split.structuredContent).hookSpecificOutput.permissionDecision,
    "deny",
  );

  const explicit = successSchema.parse(await call("git status", { model: "fixture-model" }));
  assert.deepEqual(
    z.object({ reasonCode: z.string(), model: z.string() }).parse(explicit.structuredContent),
    { reasonCode: "policy_allow", model: "fixture-model" },
  );
});

void test("an unverified member revision cannot authorize a live action", async (t) => {
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
    DECISION_ACTION_POLICY_CONSENSUS: "engineering.action-risk.consensus@1",
    FIXTURE_CONSENSUS_WRONG_REVISION: "true",
  });
  await initializeLegacy(client);
  const result = successSchema.parse(
    await client.request("tools/call", {
      name: "decision_action_policy",
      arguments: { tool_name: "Bash", tool_input: { command: "git status" }, scope: "all" },
    }),
  );
  assert.equal(z.object({ action: z.string() }).parse(result.structuredContent).action, "review");
});

void test("an unknown or mismatched action-policy consensus profile stops the server at startup", () => {
  const entry = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const unknown = /DECISION_ACTION_POLICY_CONSENSUS must name an installed consensus profile/;
  for (const [env, message] of [
    [{ DECISION_ACTION_POLICY_CONSENSUS: "engineering.action-risk.consensus" }, unknown],
    [{ DECISION_ACTION_POLICY_CONSENSUS: "engineering.action-risk.consensus@2" }, unknown],
    [
      {
        DECISION_ACTION_POLICY_CONSENSUS: "engineering.action-risk.consensus@1",
        DECISION_POLICY_PROFILE: "engineering-strict@1",
        OLLAMA_ALLOWED_MODELS: "d1-omni:600m,d3:4b",
        OLLAMA_DECISION_MODEL: "d3:4b",
      },
      /evaluated policy profile/,
    ],
    // A member outside the model allowlist stops startup before any inference.
    [
      {
        DECISION_ACTION_POLICY_CONSENSUS: "engineering.action-risk.consensus@1",
        OLLAMA_ALLOWED_MODELS: "d3:4b",
        OLLAMA_DECISION_MODEL: "d3:4b",
      },
      /OLLAMA_ALLOWED_MODELS/,
    ],
  ] as const) {
    const processResult = spawnSync(process.execPath, ["--import", "tsx", entry], {
      env,
      input: "",
      encoding: "utf8",
      timeout: 5_000,
    });
    assert.equal(processResult.status, 1, processResult.stderr);
    assert.equal(processResult.stdout, "");
    assert.match(processResult.stderr, message);
  }
});

void test("telemetry records one bounded event per inference call without request data", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "decision-telemetry-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, "audit.jsonl");
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
    DECISION_TELEMETRY_FILE: file,
    DECISION_CACHE_TTL_MS: "60000",
  });
  await initializeLegacy(client);
  const secret = "password=Seeded-Secret-7f3a";
  const questions = { flag: { type: "noul", instructions: "Apply the flag?" } };
  const call = (name: string, args: object) =>
    client.request("tools/call", { name, arguments: args });

  await call("decision_decide", { state: "plain", questions });
  await call("decision_decide", { state: "plain", questions });
  await call("decision_decide", { state: { note: secret }, questions });
  await call("decision_decide", { state: "provider error", questions });
  await call("decision_action_policy", {
    tool_name: "Bash",
    tool_input: { command: `echo ${secret}` },
  });
  await call("decision_templates", {});

  const text = readFileSync(file, "utf8");
  assert.equal(text.includes("Seeded-Secret"), false);
  assert.equal(text.includes("plain"), false);
  if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  const events = text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(new Set(events.map((event) => event.id)).size, events.length);
  for (const event of events) {
    assert.equal(event.event, "decision_telemetry");
    assert.equal(event.version, 1);
    assert.equal(typeof event.time, "string");
    assert.ok(Number.isInteger(event.latencyMs) && (event.latencyMs as number) >= 0);
  }
  const strip = ({ id: _id, time: _time, latencyMs: _latency, ...rest }: Record<string, unknown>) =>
    rest;
  const decided = {
    event: "decision_telemetry",
    version: 1,
    tool: "decision_decide",
    status: "ok",
  };
  assert.deepEqual(events.map(strip), [
    { ...decided, provider: "ollama", model: "fixture-model", cache: "miss" },
    { ...decided, provider: "ollama", model: "fixture-model", cache: "hit" },
    { ...decided, provider: "ollama", model: "fixture-model", cache: "bypass" },
    {
      ...decided,
      status: "error",
      errorCode: "transport",
      attempts: [{ provider: "ollama", model: "fixture-model", outcome: "transport" }],
    },
    {
      event: "decision_telemetry",
      version: 1,
      tool: "decision_action_policy",
      status: "ok",
      profile: defaultPolicy,
      outcome: "skipped",
      action: "allow",
      reasonCode: "out_of_scope",
    },
  ]);
});

void test("the SDK and MCP return the same result for every operation", async (t) => {
  const client = openStdio(t, new URL("./fixtures/sdk-server.ts", import.meta.url));
  await initializeLegacy(client);
  const { engine } = fixtureEngine();
  const call = (name: string, args: object) =>
    client.request("tools/call", { name, arguments: args });

  type Method = Exclude<keyof typeof engine, "createMcpServer">;
  const sdk = (method: Method, input: unknown) =>
    (engine[method] as (input: unknown) => unknown).call(engine, input);

  // The MCP structured result is JSON, so compare the SDK result in its JSON form.
  async function same<M extends Method>(
    name: string,
    method: M,
    input: Parameters<(typeof engine)[M]>[0],
  ) {
    const mcp = successSchema.parse(await call(name, input ?? {}));
    const local: unknown = JSON.parse(JSON.stringify(await sdk(method, input)));
    assert.deepEqual(mcp.structuredContent, local, name);
  }
  async function sameError<M extends Method>(
    name: string,
    method: M,
    input: Parameters<(typeof engine)[M]>[0],
  ) {
    const mcp = errorSchema.parse(await call(name, input ?? {}));
    const expected = { name: "DecisionError", message: mcp.content[0].text };
    await assert.rejects(async () => sdk(method, input), expected, name);
  }

  const template = { id: "engineering.task-route", version: 1 };
  const routeQuestion = {
    route: {
      type: "choice" as const,
      instructions: "Pick a route.",
      criteria: { implement: "Write code", research: "Read first" },
    },
  };
  const riskQuestion = { risky: { type: "noul" as const, instructions: "Is it risky?" } };

  await same("decision_decide", "decide", { state: "Fix a typo.", questions: routeQuestion });
  await same("decision_classify", "classify", {
    state: "Fix a typo.",
    labels: { implement: "Write code", research: "Read first" },
  });
  await same("decision_boolean", "boolean", {
    state: "Delete the cache.",
    question: "Is it risky?",
    true_description: "Data loss is possible.",
  });
  await same("decision_score", "score", {
    state: "Rewrite the router.",
    instructions: "Rate the complexity.",
    criteria: ["trivial", "small", "large"],
  });
  await same("decision_batch", "batch", {
    states: ["first", "provider error", "third"],
    questions: riskQuestion,
    failure_mode: "partial",
  });
  await same("decision_gate", "gate", {
    answers: { risk: { noul: 0.9 }, route: { choice: "migrate" } },
    policy: {
      noul: { risk: { block_above: 0.8 } },
      choice: { route: { allow: ["explain"], review: ["migrate"] } },
    },
  });
  await same("decision_action_policy", "actionPolicy", {
    tool_name: "Bash",
    tool_input: { command: "rm -rf build" },
  });
  await same("decision_providers", "providers", {});
  await same("decision_templates", "templates", undefined);
  await same("decision_profiles", "profiles", undefined);
  await same("decision_validate", "validate", { template, state: { task: 42 } });
  await same("decision_run", "run", { template, state: { task: "Fix a typo." } });
  await same("decision_cascade", "cascade", {
    cascade: { id: "engineering.task-route.cascade", version: 1 },
    state: { task: "Fix a typo." },
  });
  await same("decision_consensus", "consensus", {
    consensus: { id: "engineering.action-risk.consensus", version: 1 },
    state: { tool_name: "Bash", tool_input: { command: "rm -rf build" } },
  });

  await sameError("decision_run", "run", { template, state: { task: 42 } });
  await sameError("decision_decide", "decide", {
    state: "provider error",
    questions: routeQuestion,
  });
});
