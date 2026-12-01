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

type PolicyRequest = {
  toolName: string;
  toolInput: unknown;
  failureMode: FailureMode;
  scope: "consequential" | "strict";
  context: { signal?: AbortSignal };
};

type ActionPolicyModule = {
  evaluateActionPolicy(request: PolicyRequest): Promise<ActionPolicyResult>;
  observeActionPolicy?(request: PolicyRequest, adapter: "pi"): Promise<unknown>;
  isDecisionModelTool(toolName: string): boolean;
};

function reportObservationFailure(reasonCode: string, action: "allow" | "review" | "block") {
  try {
    console.error(
      JSON.stringify({
        event: "decision_policy_observation",
        adapter: "pi",
        status: "failed",
        reasonCode,
        outcome: `would_${action}`,
      }),
    );
  } catch {
    // A diagnostic sink must not change the host decision.
  }
}

export const ACTION_POLICY_MODULE_ENV = "DECISION_ACTION_POLICY_MODULE";

export type DecisionPolicyExtensionOptions = {
  loadPolicy?: () => Promise<ActionPolicyModule>;
  env?: NodeJS.ProcessEnv;
  extensionModuleUrl?: string | URL;
  // Show each enforced check in Pi's working line and footer.
  status?: boolean;
};

const STATUS_KEY = "decision-policy";
const STATUS_ICONS = { allow: "✓", review: "?", block: "✗" } as const;
const STATUS_DETAIL_LENGTH = 60;

// Pi already shows the full call in its transcript; the status repeats a short form of it.
function describeToolCall(toolName: string, input: unknown): string {
  const fields =
    typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  const detail = [fields.command, fields.path].find((value) => typeof value === "string");
  if (typeof detail !== "string" || detail.trim() === "") return toolName;
  const shortDetail =
    detail.length > STATUS_DETAIL_LENGTH
      ? `${detail.slice(0, STATUS_DETAIL_LENGTH - 3)}...`
      : detail;
  return `${toolName}: ${shortDetail}`;
}

function formatStatus(result: ActionPolicyResult, target: string, startedAt: number): string {
  const outcome =
    result.status === undefined || result.status === "evaluated"
      ? result.action
      : `${result.status} (${result.action})`;
  const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
  return `Decision policy: ${STATUS_ICONS[result.action]} ${outcome} · ${target} · ${seconds} s`;
}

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
  return pathToFileURL(resolve(extensionDir, "../../dist/public.js")).href;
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
  const mode = env.DECISION_ACTION_POLICY_MODE ?? "enforce";
  const loadPolicy = options.loadPolicy ?? (() => importActionPolicyModule(options));

  pi.on("tool_call", async (event: ToolCallEvent, ctx: ExtensionContext) => {
    if (mode === "disabled") return;
    if (/^(?:mcp__)?decision[-_]models(?:__|[.:/]|$)/i.test(event.toolName.trim())) return;
    const { signal } = ctx;
    const cancelled =
      mode === "observe"
        ? undefined
        : ({
            block: true,
            reason: "Tool call cancelled during decision policy review.",
          } satisfies ToolCallEventResult);
    if (signal?.aborted) return cancelled;

    if (mode !== "observe" && mode !== "enforce") {
      return {
        block: true,
        reason: "DECISION_ACTION_POLICY_MODE must be disabled, observe, or enforce.",
      } satisfies ToolCallEventResult;
    }

    const invalidSettings = (reason: string) => {
      if (mode === "observe") {
        reportObservationFailure("configuration", "block");
        return;
      }
      return { block: true, reason } satisfies ToolCallEventResult;
    };
    if (failureMode !== "native" && failureMode !== "review" && failureMode !== "block") {
      return invalidSettings(
        "DECISION_ACTION_POLICY_FAILURE_MODE must be native, review, or block.",
      );
    }
    if (scope !== "consequential" && scope !== "strict") {
      return invalidSettings("DECISION_ACTION_POLICY_SCOPE must be consequential or strict.");
    }

    const request: PolicyRequest = {
      toolName: event.toolName,
      toolInput: event.input,
      failureMode,
      scope,
      context: { signal },
    };
    const statusUI = options.status && ctx.hasUI ? ctx.ui : undefined;
    const target = describeToolCall(event.toolName, event.input);
    const startedAt = Date.now();
    let result: ActionPolicyResult;
    let failureCode = "module_unavailable";
    try {
      const policy = await loadPolicy();
      if (signal?.aborted) return cancelled;
      failureCode = "internal";
      if (policy.isDecisionModelTool(event.toolName)) return;
      if (mode === "observe") {
        if (!policy.observeActionPolicy) {
          failureCode = "module_unavailable";
          throw new Error("Policy observation is unavailable.");
        }
        await policy.observeActionPolicy(request, "pi");
        return;
      }
      statusUI?.setWorkingMessage(`Decision policy: checking ${target}...`);
      try {
        result = await policy.evaluateActionPolicy(request);
      } finally {
        statusUI?.setWorkingMessage();
      }
      if (signal?.aborted) return cancelled;
      if (selectedProfile !== undefined) {
        const applied = result.profile && `${result.profile.id}@${result.profile.version}`;
        if (applied !== selectedProfile)
          throw new Error("Configured policy profile was not applied.");
      }
    } catch (error) {
      if (signal?.aborted) return cancelled;
      const configurationError =
        error instanceof Error && "code" in error && error.code === "configuration";
      if (mode === "observe") {
        const action =
          configurationError || selectedProfile !== undefined
            ? "block"
            : failureMode === "native"
              ? "allow"
              : failureMode;
        reportObservationFailure(configurationError ? "configuration" : failureCode, action);
        return;
      }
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

    statusUI?.setStatus(STATUS_KEY, formatStatus(result, target, startedAt));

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
        { signal },
      );
    } catch {
      if (signal?.aborted) return cancelled;
      return {
        block: true,
        reason: `Pi could not obtain approval for this tool call: ${reason}`,
      } satisfies ToolCallEventResult;
    }

    if (signal?.aborted) return cancelled;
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
