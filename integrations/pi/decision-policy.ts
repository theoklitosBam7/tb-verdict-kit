import { dirname, isAbsolute, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";

type FailureMode = "native" | "review" | "block";

type ActionPolicyResult = {
  status?: "evaluated" | "skipped" | "failed";
  profile?: { id: string; version: number };
  action: "allow" | "review" | "block";
  reasons: string[];
};

type ActionPolicyModule = {
  evaluateActionPolicy(request: {
    toolName: string;
    toolInput: unknown;
    failureMode: FailureMode;
    scope: "consequential" | "strict";
  }): Promise<ActionPolicyResult>;
  isDecisionModelTool(toolName: string): boolean;
};

export const ACTION_POLICY_MODULE_ENV = "DECISION_ACTION_POLICY_MODULE";

export type DecisionPolicyExtensionOptions = {
  loadPolicy?: () => Promise<ActionPolicyModule>;
  env?: NodeJS.ProcessEnv;
  extensionModuleUrl?: string | URL;
};

export function resolveActionPolicyModuleHref(
  options: Pick<DecisionPolicyExtensionOptions, "env" | "extensionModuleUrl"> = {},
): string {
  const env = options.env ?? process.env;
  const configured = env[ACTION_POLICY_MODULE_ENV]?.trim();
  if (configured) {
    const absolute = isAbsolute(configured) ? configured : resolve(configured);
    return pathToFileURL(absolute).href;
  }

  const extensionModuleUrl = options.extensionModuleUrl ?? import.meta.url;
  const extensionDir = dirname(fileURLToPath(extensionModuleUrl));
  return pathToFileURL(resolve(extensionDir, "../../dist/action-policy.js")).href;
}

async function importActionPolicyModule(
  options: Pick<DecisionPolicyExtensionOptions, "env" | "extensionModuleUrl"> = {},
): Promise<ActionPolicyModule> {
  const href = resolveActionPolicyModuleHref(options);
  return (await import(href)) as ActionPolicyModule;
}

export function decisionPolicy(pi: ExtensionAPI, options: DecisionPolicyExtensionOptions = {}) {
  // This extension can be copied, and must handle failures before the policy module loads.
  const env = options.env ?? process.env;
  const failureMode = env.DECISION_ACTION_POLICY_FAILURE_MODE ?? "native";
  const scope = env.DECISION_ACTION_POLICY_SCOPE ?? "consequential";
  const selectedProfile = env.DECISION_POLICY_PROFILE;
  const loadPolicy = options.loadPolicy ?? (() => importActionPolicyModule(options));

  pi.on("tool_call", async (event: ToolCallEvent, ctx: ExtensionContext) => {
    if (/^(?:mcp__)?decision[-_]models(?:__|[.:/]|$)/i.test(event.toolName.trim())) return;

    if (failureMode !== "native" && failureMode !== "review" && failureMode !== "block") {
      return {
        block: true,
        reason: "DECISION_ACTION_POLICY_FAILURE_MODE must be native, review, or block.",
      } satisfies ToolCallEventResult;
    }

    if (scope !== "consequential" && scope !== "strict") {
      return {
        block: true,
        reason: "DECISION_ACTION_POLICY_SCOPE must be consequential or strict.",
      } satisfies ToolCallEventResult;
    }

    let result: ActionPolicyResult;
    let failureCode = "module_unavailable";
    try {
      const policy = await loadPolicy();
      failureCode = "internal";
      if (policy.isDecisionModelTool(event.toolName)) return;
      result = await policy.evaluateActionPolicy({
        toolName: event.toolName,
        toolInput: event.input,
        failureMode,
        scope,
      });
      if (selectedProfile !== undefined) {
        const applied = result.profile && `${result.profile.id}@${result.profile.version}`;
        if (applied !== selectedProfile)
          throw new Error("Configured policy profile was not applied.");
      }
    } catch (error) {
      const configurationError =
        error instanceof Error && "code" in error && error.code === "configuration";
      if (configurationError || selectedProfile !== undefined) {
        return {
          block: true,
          reason: "Decision policy profile could not be loaded or applied.",
        } satisfies ToolCallEventResult;
      }
      result = {
        status: "failed",
        action: failureMode === "native" ? "allow" : failureMode,
        reasons: [`Decision policy failed (${failureCode})`],
      };
    }

    if (result.action === "allow") {
      if (result.status === "failed" && ctx.hasUI) {
        ctx.ui.notify(
          `Decision policy unavailable. Using Pi's normal permissions. ${result.reasons.join(" ")}`,
          "warning",
        );
      }
      return;
    }

    const reason = result.reasons.join("; ") || "Decision policy requires review.";
    if (result.action === "block") {
      return {
        block: true,
        reason: `Decision model policy blocked this tool call: ${reason}`,
      } satisfies ToolCallEventResult;
    }

    if (!ctx.hasUI) {
      return {
        block: true,
        reason: `Decision model policy requires review, but this Pi session has no approval UI: ${reason}`,
      } satisfies ToolCallEventResult;
    }

    let approved: boolean;
    try {
      approved = await ctx.ui.confirm(
        "Decision model review",
        `${event.toolName}\n\n${reason}\n\nAllow this tool call?`,
      );
    } catch {
      return {
        block: true,
        reason: `Pi could not obtain approval for this tool call: ${reason}`,
      } satisfies ToolCallEventResult;
    }

    if (!approved) {
      return {
        block: true,
        reason: `Tool call rejected after decision-model review: ${reason}`,
      } satisfies ToolCallEventResult;
    }
  });
}

export default function decisionPolicyExtension(pi: ExtensionAPI) {
  decisionPolicy(pi);
}
