import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as z from "zod/v4";

import {
  ACTION_POLICY_MODULE_ENV,
  decisionPolicy,
  resolveActionPolicyModuleHref,
} from "../integrations/pi/decision-policy.js";

type ToolCallHandler = (
  event: { toolName: string; input: Record<string, unknown> },
  ctx: {
    hasUI: boolean;
    signal?: AbortSignal;
    ui: {
      notify(message: string, level?: "info" | "warning" | "error"): void;
      confirm(title: string, message: string, options?: { signal?: AbortSignal }): Promise<boolean>;
      setStatus?(key: string, text: string | undefined): void;
      setWorkingMessage?(message?: string): void;
    };
  },
) => Promise<unknown>;

function captureToolCallHandler(register: (pi: ExtensionAPI) => void): ToolCallHandler {
  let toolCallHandler: ToolCallHandler | undefined;
  const pi = {
    on(event: string, handler: ToolCallHandler) {
      if (event === "tool_call") toolCallHandler = handler;
      return () => undefined;
    },
  };
  register(pi as ExtensionAPI);
  assert.equal(typeof toolCallHandler, "function");
  return toolCallHandler!;
}

const testDir = dirname(fileURLToPath(import.meta.url));

const repoExtensionUrl = pathToFileURL(
  resolve(testDir, "../integrations/pi/decision-policy.ts"),
).href;

const builtPolicyPath = resolve(testDir, "../dist/public.js");
const legacyPolicyPath = resolve(testDir, "../dist/action-policy.js");
const fixturePolicyPath = resolve(testDir, "fixtures/action-policy-stub.js");

void test("Pi passes cancellation to policy inference and confirmation and does not start after abort", async () => {
  const event = { toolName: "bash", input: { command: "git status" } };
  for (const phase of ["before", "load", "inference", "confirmation"] as const) {
    const controller = new AbortController();
    const { signal } = controller;
    const calls: string[] = [];
    const handler = captureToolCallHandler((pi) =>
      decisionPolicy(pi, {
        env: {},
        async loadPolicy() {
          calls.push("load");
          if (phase === "load") controller.abort();
          return {
            isDecisionModelTool: () => false,
            async evaluateActionPolicy(request) {
              calls.push("inference");
              const context = "context" in request ? request.context : undefined;
              assert.deepEqual(context, { signal });
              if (phase === "inference") controller.abort();
              return { action: "review", reasons: [] };
            },
          };
        },
      }),
    );
    if (phase === "before") controller.abort();
    const result = await handler(event, {
      signal,
      hasUI: true,
      ui: {
        notify: () => assert.fail("No cancellation notification expected"),
        async confirm(_title, _message, options) {
          calls.push("confirmation");
          assert.equal(options?.signal, signal);
          controller.abort();
          return true;
        },
      },
    });
    assert.deepEqual(
      calls,
      ["load", "inference", "confirmation"].slice(
        0,
        ["before", "load", "inference", "confirmation"].indexOf(phase),
      ),
    );
    assert.match(JSON.stringify(result) ?? "", /"block":true/);
  }
});

void test("repo extension path resolves to the built public SDK module", () => {
  const href = resolveActionPolicyModuleHref({
    env: {},
    extensionModuleUrl: repoExtensionUrl,
  });

  assert.equal(href, pathToFileURL(builtPolicyPath).href);
});

void test("copied extension without override points outside the repository build", () => {
  const copiedExtensionUrl = pathToFileURL(resolve("/tmp/pi-extensions/decision-policy.ts")).href;

  const href = resolveActionPolicyModuleHref({
    env: {},
    extensionModuleUrl: copiedExtensionUrl,
  });

  assert.equal(href, pathToFileURL(resolve("/tmp/pi-extensions", "../../dist/public.js")).href);
  assert.notEqual(href, pathToFileURL(builtPolicyPath).href);
});

void test("DECISION_ACTION_POLICY_MODULE overrides resolution for copied installs", () => {
  const href = resolveActionPolicyModuleHref({
    env: {
      [ACTION_POLICY_MODULE_ENV]: legacyPolicyPath,
    },
    extensionModuleUrl: pathToFileURL(resolve("/tmp/pi-extensions/decision-policy.ts")).href,
  });

  assert.equal(href, pathToFileURL(legacyPolicyPath).href);
});

void test("the public SDK module provides the functions the Pi extension loads", async () => {
  const sdk = await import("../src/public.js");
  assert.equal(typeof sdk.evaluateActionPolicy, "function");
  assert.equal(typeof sdk.observeActionPolicy, "function");
  assert.equal(sdk.isDecisionModelTool("mcp__decision-models__decision_run"), true);
  assert.equal(sdk.isDecisionModelTool("bash"), false);
});

void test("Pi extension fails open when a copied install cannot resolve the policy module", async () => {
  const notifications: Array<{ message: string; level?: string }> = [];
  const toolCallHandler = captureToolCallHandler((pi) => {
    decisionPolicy(pi, {
      env: {},
      extensionModuleUrl: pathToFileURL(resolve("/tmp/pi-extensions/decision-policy.ts")).href,
    });
  });

  const result = await toolCallHandler(
    {
      toolName: "bash",
      input: { command: "rm -rf /tmp/demo" },
    },
    {
      hasUI: true,
      ui: {
        notify(message, level) {
          notifications.push({ message, level });
        },
        confirm: async () => false,
      },
    },
  );

  assert.equal(result, undefined);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0]?.message ?? "", /Decision policy unavailable/i);
  assert.equal(notifications[0]?.level, "warning");
});

void test("Pi extension fails open when the policy module cannot load", async () => {
  const notifications: Array<{ message: string; level?: string }> = [];
  const toolCallHandler = captureToolCallHandler((pi) => {
    decisionPolicy(pi, {
      env: {},
      loadPolicy: async () => {
        throw new Error("policy module missing");
      },
    });
  });

  const result = await toolCallHandler(
    {
      toolName: "bash",
      input: { command: "rm -rf /tmp/demo" },
    },
    {
      hasUI: true,
      ui: {
        notify(message, level) {
          notifications.push({ message, level });
        },
        confirm: async () => false,
      },
    },
  );

  assert.equal(result, undefined);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0]?.message ?? "", /module_unavailable/);
  assert.equal(notifications[0]?.level, "warning");
});

void test("Pi extension blocks when the policy returns block", async () => {
  const toolCallHandler = captureToolCallHandler((pi) => {
    decisionPolicy(pi, {
      loadPolicy: async () => ({
        isDecisionModelTool: () => false,
        evaluateActionPolicy: async () => ({
          action: "block" as const,
          reasons: ["destructive production change"],
          evaluated: true,
        }),
      }),
    });
  });

  const result = await toolCallHandler(
    {
      toolName: "bash",
      input: { command: "kubectl delete deployment payments -n production" },
    },
    {
      hasUI: true,
      ui: {
        notify() {},
        confirm: async () => true,
      },
    },
  );

  assert.deepEqual(result, {
    block: true,
    reason: "Decision model policy blocked this tool call: destructive production change",
  });
});

void test("Pi extension dynamically imports a policy module from DECISION_ACTION_POLICY_MODULE", async () => {
  const notifications: Array<{ message: string; level?: string }> = [];
  const toolCallHandler = captureToolCallHandler((pi) => {
    decisionPolicy(pi, {
      env: {
        [ACTION_POLICY_MODULE_ENV]: fixturePolicyPath,
      },
      // Simulate a copied extension path; the env override must win.
      extensionModuleUrl: pathToFileURL(resolve("/tmp/pi-extensions/decision-policy.ts")).href,
    });
  });

  const result = await toolCallHandler(
    {
      toolName: "bash",
      input: { command: "rm -rf /tmp/demo" },
    },
    {
      hasUI: true,
      ui: {
        notify(message, level) {
          notifications.push({ message, level });
        },
        confirm: async () => true,
      },
    },
  );

  assert.deepEqual(result, {
    block: true,
    reason: "Decision model policy blocked this tool call: fixture blocked bash",
  });
  assert.equal(notifications.length, 0);
});

void test("Pi blocks a missing policy module in block mode and skips its own decision tools", async () => {
  let attempts = 0;
  const handler = captureToolCallHandler((pi) => {
    decisionPolicy(pi, {
      env: { DECISION_ACTION_POLICY_FAILURE_MODE: "block" },
      loadPolicy: async () => {
        attempts++;
        throw new Error("sensitive internal details");
      },
    });
  });
  const ctx = {
    hasUI: false,
    ui: {
      notify: () => assert.fail("No notification in a headless session"),
      confirm: async () => assert.fail("Block mode should not prompt"),
    },
  };

  assert.equal(
    await handler({ toolName: "mcp__decision_models__decision_decide", input: {} }, ctx),
    undefined,
  );
  assert.equal(attempts, 0);
  assert.deepEqual(await handler({ toolName: "bash", input: { command: "git status" } }, ctx), {
    block: true,
    reason:
      "Decision model policy blocked this tool call: Decision policy failed (module_unavailable)",
  });
  assert.equal(attempts, 1);
});

void test("Pi review of a policy failure requires a successful interactive confirmation", async () => {
  const handler = captureToolCallHandler((pi) => {
    decisionPolicy(pi, {
      env: { DECISION_ACTION_POLICY_FAILURE_MODE: "review" },
      loadPolicy: async () => {
        throw new Error("missing module");
      },
    });
  });
  const event = { toolName: "bash", input: { command: "git status" } };
  for (const outcome of ["approved", "rejected", "headless", "ui_error"] as const) {
    const prompts: string[] = [];
    const result = await handler(event, {
      hasUI: outcome !== "headless",
      ui: {
        notify: () => assert.fail("Review mode uses confirmation"),
        async confirm(_title, message) {
          prompts.push(message);
          if (outcome === "ui_error") throw new Error("UI disconnected");
          return outcome === "approved";
        },
      },
    });
    assert.equal(prompts.length, outcome === "headless" ? 0 : 1);
    if (prompts.length > 0) assert.match(prompts[0], /module_unavailable/);
    if (outcome === "approved") {
      assert.equal(result, undefined);
    } else {
      assert.ok(result && typeof result === "object" && "block" in result);
      assert.equal(result.block, true);
    }
  }
});

void test("Pi passes the trusted strict scope and blocks a review without UI", async () => {
  const handler = captureToolCallHandler((pi) => {
    decisionPolicy(pi, {
      env: { DECISION_ACTION_POLICY_SCOPE: "strict" },
      loadPolicy: async () => ({
        isDecisionModelTool: () => false,
        async evaluateActionPolicy(request) {
          const scope = "scope" in request ? request.scope : undefined;
          return scope === "strict"
            ? { action: "review", reasons: ["unknown command"] }
            : { action: "allow", reasons: [] };
        },
      }),
    });
  });
  const result = await handler(
    { toolName: "bash", input: { command: "project-task --check" } },
    {
      hasUI: false,
      ui: {
        notify: () => assert.fail("Headless review should not notify"),
        confirm: async () => assert.fail("Headless review should not prompt"),
      },
    },
  );
  assert.deepEqual(result, {
    block: true,
    reason:
      "Decision model policy requires review, but this Pi session has no approval UI: unknown command",
  });
});

void test("Pi blocks when the loaded module cannot apply the configured policy profile", async () => {
  for (const loadPolicy of [
    async () => ({
      isDecisionModelTool: () => false,
      evaluateActionPolicy: async () => ({ action: "allow" as const, reasons: [] }),
    }),
    async () => {
      throw new Error("missing module");
    },
  ]) {
    const handler = captureToolCallHandler((pi) => {
      decisionPolicy(pi, {
        env: { DECISION_POLICY_PROFILE: "engineering-strict@1" },
        loadPolicy,
      });
    });

    const result = await handler(
      { toolName: "bash", input: { command: "project-task" } },
      {
        hasUI: false,
        ui: {
          notify: () => assert.fail("No notification UI"),
          confirm: async () => assert.fail("No confirmation UI"),
        },
      },
    );
    assert.deepEqual(result, {
      block: true,
      reason: "Decision policy profile could not be loaded or applied.",
    });
  }
});

void test("Pi observe mode leaves tool execution to the host when the policy module is missing", async (t) => {
  const log = t.mock.method(console, "error", () => {});
  const handler = captureToolCallHandler((pi) => {
    decisionPolicy(pi, {
      env: {
        DECISION_ACTION_POLICY_MODE: "observe",
        DECISION_POLICY_PROFILE: "engineering-strict@1",
      },
      loadPolicy: async () => {
        throw new Error("private module path");
      },
    });
  });
  const result = await handler(
    { toolName: "bash", input: { command: "private command" } },
    {
      hasUI: true,
      ui: {
        notify: () => assert.fail("observe must not notify"),
        confirm: async () => assert.fail("observe must not prompt"),
      },
    },
  );
  assert.equal(result, undefined);
  assert.equal(log.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(String(log.mock.calls[0].arguments[0])), {
    event: "decision_policy_observation",
    adapter: "pi",
    status: "failed",
    reasonCode: "module_unavailable",
    outcome: "would_block",
  });
});

void test("Pi observe mode ignores policy advice and disabled mode skips loading", async () => {
  for (const mode of ["observe", "disabled"] as const) {
    let loaded = 0;
    let observed = 0;
    const handler = captureToolCallHandler((pi) => {
      decisionPolicy(pi, {
        env: { DECISION_ACTION_POLICY_MODE: mode },
        loadPolicy: async () => {
          loaded++;
          return {
            isDecisionModelTool: () => false,
            evaluateActionPolicy: async () => assert.fail("enforcement path used"),
            async observeActionPolicy(_request, adapter) {
              assert.equal(adapter, "pi");
              observed++;
              return { action: "block" };
            },
          };
        },
      });
    });
    const result = await handler(
      { toolName: "bash", input: { command: "project-task" } },
      {
        hasUI: true,
        ui: {
          notify: () => assert.fail("unexpected UI notification"),
          confirm: async () => assert.fail("unexpected approval prompt"),
        },
      },
    );
    assert.equal(result, undefined);
    assert.equal(loaded, mode === "observe" ? 1 : 0);
    assert.equal(observed, loaded);
  }
});

void test("Pi status option shows the checked command while the policy runs and the result after", async () => {
  const events: string[] = [];
  const handler = captureToolCallHandler((pi) =>
    decisionPolicy(pi, {
      env: {},
      status: true,
      loadPolicy: async () => ({
        isDecisionModelTool: () => false,
        async evaluateActionPolicy() {
          events.push("inference");
          return { status: "evaluated", action: "review", reasons: ["risk: review"] };
        },
      }),
    }),
  );

  await handler(
    { toolName: "bash", input: { command: "npx ng deploy" } },
    {
      hasUI: true,
      ui: {
        notify: () => undefined,
        confirm: async () => {
          events.push("confirmation");
          return true;
        },
        setWorkingMessage: (message) => events.push(`working:${message ?? "<default>"}`),
        setStatus: (key, text) => events.push(`status:${key}:${text ?? "<clear>"}`),
      },
    },
  );

  const working = events.indexOf("working:Decision policy: checking bash: npx ng deploy...");
  const inference = events.indexOf("inference");
  const restored = events.indexOf("working:<default>");
  const confirmation = events.indexOf("confirmation");
  assert.ok(working >= 0 && working < inference, events.join("\n"));
  assert.ok(inference < restored && restored < confirmation, events.join("\n"));
  const footer = events.filter((event) => event.startsWith("status:decision-policy:")).at(-1);
  assert.match(
    footer ?? "",
    /^status:decision-policy:Decision policy: \? review · bash: npx ng deploy · \d+\.\d s$/,
  );
});

void test("Pi shows no status without the status option", async () => {
  const handler = captureToolCallHandler((pi) =>
    decisionPolicy(pi, {
      env: {},
      loadPolicy: async () => ({
        isDecisionModelTool: () => false,
        evaluateActionPolicy: async () => ({ action: "block", reasons: ["risk: block"] }),
      }),
    }),
  );
  const result = await handler(
    { toolName: "bash", input: { command: "rm -rf src" } },
    {
      hasUI: true,
      ui: {
        notify: () => undefined,
        confirm: async () => assert.fail("unexpected approval prompt"),
        setWorkingMessage: () => assert.fail("unexpected working message"),
        setStatus: () => assert.fail("unexpected status"),
      },
    },
  );
  assert.match(JSON.stringify(result) ?? "", /"block":true/);
});

void test("Pi status reports a failed check and the configured failure mode still blocks", async () => {
  const statuses: Array<string | undefined> = [];
  let workingMessage: string | undefined;
  const handler = captureToolCallHandler((pi) =>
    decisionPolicy(pi, {
      env: { DECISION_ACTION_POLICY_FAILURE_MODE: "block" },
      status: true,
      loadPolicy: async () => ({
        isDecisionModelTool: () => false,
        evaluateActionPolicy: async () => {
          throw new Error("provider unreachable");
        },
      }),
    }),
  );
  const result = await handler(
    { toolName: "edit", input: { path: "src/environments/environment.prod.ts" } },
    {
      hasUI: true,
      ui: {
        notify: () => undefined,
        confirm: async () => assert.fail("unexpected approval prompt"),
        setWorkingMessage: (message) => {
          workingMessage = message;
        },
        setStatus: (_key, text) => statuses.push(text),
      },
    },
  );
  assert.match(JSON.stringify(result) ?? "", /"block":true/);
  assert.equal(workingMessage, undefined);
  assert.match(
    statuses.at(-1) ?? "",
    /^Decision policy: ✗ failed \(block\) · edit: src\/environments\/environment\.prod\.ts · \d+\.\d s$/,
  );
});

// Strict, so a field that Pi renames, adds or drops fails here and prompts a new recording.
const piFixture = z
  .object({
    host: z.literal("pi"),
    version: z.string(),
    records: z
      .array(
        z.strictObject({
          type: z.literal("tool_call"),
          toolName: z.string(),
          toolCallId: z.string(),
          input: z.record(z.string(), z.json()),
        }),
      )
      .min(1),
  })
  .parse(
    JSON.parse(readFileSync(new URL("./fixtures/hosts/pi-1.10.0.json", import.meta.url), "utf8")),
  );

void test("recorded Pi tool calls reach the policy unchanged and a block stops each one", async () => {
  for (const event of piFixture.records) {
    const requests: Array<{ toolName: string; toolInput: unknown }> = [];
    const handler = captureToolCallHandler((pi) =>
      decisionPolicy(pi, {
        env: {},
        loadPolicy: async () => ({
          isDecisionModelTool: () => false,
          async evaluateActionPolicy(request) {
            requests.push({ toolName: request.toolName, toolInput: request.toolInput });
            return { action: "block" as const, reasons: ["recorded"] };
          },
        }),
      }),
    );
    const result = await handler(event, {
      hasUI: true,
      ui: { notify() {}, confirm: async () => assert.fail("a block must not prompt") },
    });
    assert.deepEqual(requests, [{ toolName: event.toolName, toolInput: event.input }]);
    assert.deepEqual(result, {
      block: true,
      reason: "Decision model policy blocked this tool call: recorded",
    });
  }
});
