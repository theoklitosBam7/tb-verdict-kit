import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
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
    assert.equal(byName.size, 8);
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
        })),
      },
    );

    const action = { tool_name: "Bash", tool_input: { command: "git status" } };
    await success("decision_action_policy", action, {
      action: "allow",
      status: "skipped",
      reasonCode: "out_of_scope",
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

void test("Codex hook denies a handled provider timeout in block mode", async (t) => {
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
    DECISION_ACTION_POLICY_FAILURE_MODE: "block",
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
});

void test("invalid provider answers report a stable policy failure without trusting a call-time mode", async (t) => {
  const client = openStdio(t, new URL("./fixtures/mcp-server.ts", import.meta.url), {
    DECISION_ACTION_POLICY_FAILURE_MODE: "review",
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
  const skipped = successSchema.parse(
    await call("mcp__decision_models__decision_decide", "result"),
  );
  assert.deepEqual(skipped.structuredContent, {
    action: "allow",
    status: "skipped",
    evaluated: false,
    reasonCode: "recursive_tool",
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
