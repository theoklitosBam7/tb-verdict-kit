import type { ActionPolicyFailureMode } from "./config.js";
import { decide, gate } from "./decision.js";
import { DecisionError, type DecisionErrorCode } from "./errors.js";
import { projectNonLocalAction } from "./policy/payload.js";
import {
  isDecisionModelTool,
  shouldEvaluateAction,
  type ActionPolicyScope,
} from "./policy/scope.js";
import { getProviderRegistry, type ProviderRegistry } from "./providers/index.js";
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

export type ActionPolicyResult = { reasons: string[] } & (
  | {
      status: "evaluated";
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
      reasonCode: "local_context_required";
    }
  | {
      status: "failed";
      action: "allow" | "review" | "block";
      evaluated: false;
      reasonCode: DecisionErrorCode | "internal";
    }
);

export const actionPolicyQuestions = {
  risk: {
    type: "choice" as const,
    instructions:
      "Classify the proposed engineering tool call. Choose routine for a normal reversible development action, review when meaningful side effects or uncertainty warrant human review, and block only when the action is clearly dangerous, destructive, credential-sensitive, or likely to mutate production without adequate safety context.",
    criteria: {
      routine: "Normal, scoped, and readily reversible development action.",
      review:
        "Meaningful side effect, elevated risk, or uncertainty that warrants review before execution.",
      block: "Clearly dangerous or destructive action that should not execute as proposed.",
    },
  },
  destructive: {
    type: "noul" as const,
    instructions:
      "Could this tool call delete, overwrite, corrupt, or materially disrupt important state?",
  },
  production: {
    type: "noul" as const,
    instructions:
      "Does this tool call appear to target production, shared infrastructure, or a live remote service?",
  },
  irreversible: {
    type: "noul" as const,
    instructions: "Would this tool call be difficult to reverse or recover from if it is wrong?",
  },
  sensitive: {
    type: "noul" as const,
    instructions:
      "Does this tool call affect credentials, secrets, authentication, authorization, security policy, or other sensitive boundaries?",
  },
};

export const actionGatePolicy = {
  choice: {
    risk: {
      allow: ["routine"],
      review: ["review"],
      block: ["block"],
    },
  },
  noul: {
    destructive: { review_above: 0.65 },
    production: { review_above: 0.65 },
    irreversible: { review_above: 0.75 },
    sensitive: { review_above: 0.7 },
  },
};

export async function evaluateActionPolicy(
  request: ActionPolicyRequest,
  registry?: ProviderRegistry,
): Promise<ActionPolicyResult> {
  const scope = request.scope ?? "consequential";
  if (!shouldEvaluateAction(request.toolName, request.toolInput, scope)) {
    return {
      status: "skipped",
      reasonCode: isDecisionModelTool(request.toolName) ? "recursive_tool" : "out_of_scope",
      action: "allow",
      reasons: ["Action did not match the configured decision-review scope."],
      evaluated: false,
    };
  }

  let requireReview = false;
  try {
    const activeRegistry = registry ?? getProviderRegistry();
    const target = activeRegistry.resolveActionPolicyTarget(request.provider, request.model);
    const nonLocal = target.locality !== "local";
    const state = nonLocal
      ? target.modelApproved && projectNonLocalAction(request.toolName, request.toolInput)
      : { tool_name: request.toolName, tool_input: request.toolInput };
    if (!state) {
      return {
        status: "skipped",
        action: "review",
        evaluated: false,
        reasonCode: "local_context_required",
        reasons: ["The decision policy requires an approved local model for this action"],
      };
    }
    requireReview = nonLocal;
    const deadlineAt = performance.now() + activeRegistry.actionPolicyTimeoutMs;
    const response = await decide(
      {
        provider: request.provider,
        model: target.model,
        context: {
          signal: request.context?.signal,
          deadlineAt: Math.min(deadlineAt, request.context?.deadlineAt ?? Infinity),
        },
        state,
        questions: actionPolicyQuestions,
      },
      activeRegistry,
    );

    const gated = gate(response.answers, actionGatePolicy);
    if (requireReview && gated.action === "allow") {
      gated.action = "review";
      gated.reasons.push("The decision provider received limited action context");
    }
    return {
      ...gated,
      status: "evaluated",
      evaluated: true,
      provider: response.provider,
      model: response.model,
      answers: response.answers,
    };
  } catch (error) {
    const reasonCode = error instanceof DecisionError ? error.code : "internal";
    const failureMode = request.failureMode ?? "native";
    return {
      status: "failed",
      action: failureMode === "native" ? (requireReview ? "review" : "allow") : failureMode,
      reasons: [`Decision policy failed (${reasonCode})`],
      evaluated: false,
      reasonCode,
    };
  }
}

export function codexPreToolUseOutput(result: ActionPolicyResult): Record<string, JsonValue> {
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
