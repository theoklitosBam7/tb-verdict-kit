import { DecisionError } from "../errors.js";
import type { ActionPolicyResult } from "../action-policy.js";
import type { ConsensusPolicyResult } from "../routing/consensus.js";

export type PolicyAdapterMode = "disabled" | "observe" | "enforce";
export type PolicyAdapter = "codex" | "claude-code" | "pi";
export type PolicyTargetIdentity = { provider: string; model?: string };

export function readPolicyAdapterMode(value = "enforce"): PolicyAdapterMode {
  if (value === "disabled" || value === "observe" || value === "enforce") return value;
  throw new DecisionError(
    "configuration",
    "DECISION_ACTION_POLICY_MODE must be disabled, observe, or enforce.",
  );
}

export function recordPolicyObservation(
  adapter: PolicyAdapter,
  {
    status,
    profile,
    reasonCode,
    action,
    consensus,
    members,
  }: Pick<ActionPolicyResult, "status" | "profile" | "action"> & { reasonCode: string } & Partial<
      Pick<ConsensusPolicyResult, "consensus" | "members">
    >,
  target?: PolicyTargetIdentity,
) {
  const event = {
    event: "decision_policy_observation",
    adapter,
    status,
    profile: { id: profile.id, version: profile.version },
    ...(target ? { provider: target.provider } : {}),
    ...(target?.model !== undefined ? { model: target.model } : {}),
    ...(consensus && members
      ? {
          consensus: { id: consensus.id, version: consensus.version },
          members: members.flatMap(({ status, provider, model }) =>
            status === "evaluated" ? [{ provider, model }] : [],
          ),
        }
      : {}),
    reasonCode,
    outcome: `would_${action}` as const,
  };
  try {
    console.error(JSON.stringify(event));
  } catch {
    // A diagnostic sink must not change the host decision.
  }
  return event;
}
