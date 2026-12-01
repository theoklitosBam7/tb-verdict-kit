import type { ActionPolicyFailureMode } from "./config.js";
import { decide } from "./decision.js";
import { DecisionError, type DecisionErrorCode } from "./errors.js";
import {
  recordPolicyObservation,
  type PolicyAdapter,
  type PolicyTargetIdentity,
} from "./policy/events.js";
import { evaluatePolicyAnswers, type EvaluatedPolicyReason } from "./policy/evaluate.js";
import { getPolicyProfile } from "./policy/registry.js";
import { projectNonLocalAction } from "./policy/payload.js";
import {
  isDecisionModelTool,
  shouldEvaluateAction,
  type ActionPolicyScope,
} from "./policy/scope.js";
import { getProviderRegistry, type ProviderRegistry } from "./providers/index.js";
import type { TemplateIdentity } from "./templates/schema.js";
import type { DecisionContext, DecisionResponse, JsonValue } from "./types.js";

export {
  isDecisionModelTool,
  shouldEvaluateAction,
  type ActionPolicyScope,
} from "./policy/scope.js";

export type ActionPolicyRequest = {
  toolName: string;
  toolInput: JsonValue;
  provider?: string;
  model?: string;
  scope?: ActionPolicyScope;
  failureMode?: ActionPolicyFailureMode;
  context?: DecisionContext;
};

export type ActionPolicyResult = { reasons: string[]; profile: TemplateIdentity } & (
  | {
      status: "evaluated";
      reasonCode: EvaluatedPolicyReason;
      action: "allow" | "review" | "block";
      evaluated: true;
      provider: string;
      model?: string;
      answers: DecisionResponse["answers"];
    }
  | {
      status: "skipped";
      action: "allow";
      evaluated: false;
      reasonCode: "out_of_scope" | "recursive_tool";
    }
  | {
      status: "skipped";
      action: "review";
      evaluated: false;
      reasonCode: "local_context_required" | "provider_restricted" | "policy_state_invalid";
    }
  | {
      status: "failed";
      action: "allow" | "review" | "block";
      evaluated: false;
      reasonCode: DecisionErrorCode | "internal";
    }
);

export function effectiveScope(
  minimum: ActionPolicyScope,
  requested?: ActionPolicyScope,
): ActionPolicyScope {
  if (minimum === "all" || requested === "all") return "all";
  if (minimum === "strict" || requested === "strict") return "strict";
  return "consequential";
}

export function effectiveFailureMode(
  minimum: ActionPolicyFailureMode,
  requested?: ActionPolicyFailureMode,
): ActionPolicyFailureMode {
  if (minimum === "block" || requested === "block") return "block";
  if (minimum === "review" || requested === "review") return "review";
  return "native";
}

export async function evaluateActionPolicy(
  request: ActionPolicyRequest,
  registry?: ProviderRegistry,
  profile = getPolicyProfile(),
  onTarget?: (target: PolicyTargetIdentity) => void,
): Promise<ActionPolicyResult> {
  const { definition, questions } = profile;
  const identity = { id: definition.id, version: definition.version };
  const scope = effectiveScope(definition.scope, request.scope);
  if (!shouldEvaluateAction(request.toolName, request.toolInput, scope)) {
    return {
      profile: identity,
      status: "skipped",
      reasonCode: isDecisionModelTool(request.toolName) ? "recursive_tool" : "out_of_scope",
      action: "allow",
      reasons: ["Action did not match the configured decision-review scope."],
      evaluated: false,
    };
  }

  let requireReview = true;
  try {
    const activeRegistry = registry ?? getProviderRegistry();
    const provider = request.provider ?? activeRegistry.defaultProvider;
    if (!definition.providers.some((allowed) => allowed === provider)) {
      return {
        profile: identity,
        status: "skipped",
        action: "review",
        evaluated: false,
        reasonCode: "provider_restricted",
        reasons: ["The action policy profile restricts this decision provider"],
      };
    }
    const target = activeRegistry.resolveActionPolicyTarget(provider, request.model);
    const nonLocal = target.locality !== "local";
    requireReview = nonLocal;
    const state = nonLocal
      ? definition.data === "reduced_non_local" &&
        target.modelApproved &&
        projectNonLocalAction(request.toolName, request.toolInput)
      : { tool_name: request.toolName, tool_input: request.toolInput };
    if (!state) {
      return {
        profile: identity,
        status: "skipped",
        action: "review",
        evaluated: false,
        reasonCode: "local_context_required",
        reasons: ["The decision policy requires an approved local model for this action"],
      };
    }
    if (!(await profile.validateState(state))) {
      return {
        profile: identity,
        status: "skipped",
        action: "review",
        evaluated: false,
        reasonCode: "policy_state_invalid",
        reasons: ["Action state does not match the policy template"],
      };
    }
    onTarget?.({ provider, model: target.modelApproved ? target.model : undefined });
    const deadlineAt = performance.now() + activeRegistry.actionPolicyTimeoutMs;
    const response = await decide(
      {
        provider: request.provider,
        model: target.model,
        context: {
          ...request.context,
          deadlineAt: Math.min(deadlineAt, request.context?.deadlineAt ?? Infinity),
        },
        state,
        questions,
      },
      activeRegistry,
    );

    return {
      ...evaluatePolicyAnswers(response.answers, profile, requireReview),
      profile: identity,
      status: "evaluated",
      evaluated: true,
      provider: response.provider,
      model: response.model,
      answers: response.answers,
    };
  } catch (error) {
    const reasonCode = error instanceof DecisionError ? error.code : "internal";
    const failureMode = effectiveFailureMode(definition.failure_mode, request.failureMode);
    return {
      profile: identity,
      status: "failed",
      action:
        failureMode === "native"
          ? requireReview || reasonCode === "configuration" || reasonCode === "invalid_response"
            ? "review"
            : "allow"
          : failureMode,
      reasons: [`Decision policy failed (${reasonCode})`],
      evaluated: false,
      reasonCode,
    };
  }
}

export async function observeActionPolicy(
  request: ActionPolicyRequest,
  adapter: PolicyAdapter,
  registry = getProviderRegistry(),
  profile = getPolicyProfile(),
) {
  let target: PolicyTargetIdentity | undefined;
  try {
    const result = await evaluateActionPolicy(request, registry, profile, (identity) => {
      target = identity;
    });
    return recordPolicyObservation(adapter, result, target);
  } catch {
    const { id, version, failure_mode } = profile.definition;
    const failureMode = effectiveFailureMode(failure_mode, request.failureMode);
    return recordPolicyObservation(
      adapter,
      {
        profile: { id, version },
        status: "failed",
        reasonCode: "internal",
        action: failureMode === "native" ? "allow" : failureMode,
      },
      target,
    );
  }
}

export function codexPreToolUseOutput(
  result: Pick<ActionPolicyResult, "action" | "reasons">,
): Record<string, JsonValue> {
  if (result.action === "allow") return {};

  const reason = result.reasons.join("; ") || "Decision policy requires review.";
  if (result.action === "block") {
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `Decision model policy blocked this action: ${reason}`,
      },
    };
  }

  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      additionalContext:
        `Decision model policy marked this action for review: ${reason}. ` +
        "Do not bypass normal Codex permission checks. If the action is consequential and Codex does not request approval, ask the user before performing it.",
    },
  };
}

// Allow returns no decision, because a Claude Code "allow" would skip its own permission prompt.
export function claudeCodePreToolUseOutput(
  result: Pick<ActionPolicyResult, "action" | "reasons">,
): Record<string, JsonValue> {
  if (result.action === "allow") return {};

  const reason = result.reasons.join("; ") || "Decision policy requires review.";
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: result.action === "block" ? "deny" : "ask",
      permissionDecisionReason:
        result.action === "block"
          ? `Decision model policy blocked this action: ${reason}`
          : `Decision model policy requires review: ${reason}`,
    },
  };
}
