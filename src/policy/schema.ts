import * as z from "zod/v4";
import { providerIds } from "../config.js";
import { decisionErrorCodes } from "../errors.js";
import {
  choiceGateRuleSchema,
  decisionAnswersSchema,
  gateOutputSchema,
  gatePolicySchema,
  noulGateRuleSchema,
} from "../schemas.js";
import { templateIdentitySchema } from "../templates/schema.js";

const answerName = z.string().min(1).max(128);

const rulesSchema = gatePolicySchema.strict().extend({
  choice: z.record(answerName, choiceGateRuleSchema.strict()).optional(),
  noul: z.record(answerName, noulGateRuleSchema.strict()).optional(),
});

export const policyProfileSchema = templateIdentitySchema
  .extend({
    template: templateIdentitySchema,
    required_answers: z.array(answerName).min(1).max(50),
    scope: z.enum(["consequential", "strict", "all"]),
    failure_mode: z.enum(["native", "review", "block"]),
    providers: z.array(z.enum(providerIds)).min(1).max(2),
    data: z.enum(["reduced_non_local", "local_only"]),
    rules: rulesSchema,
  })
  .refine(
    ({ required_answers, providers }) =>
      new Set(required_answers).size === required_answers.length &&
      new Set(providers).size === providers.length,
  );

export type PolicyProfile = z.infer<typeof policyProfileSchema>;

const actionPolicyResultSchema = z.discriminatedUnion("status", [
  gateOutputSchema.extend({
    status: z.literal("evaluated"),
    profile: templateIdentitySchema,
    reasonCode: z.enum([
      "policy_allow",
      "policy_review",
      "policy_block",
      "required_answer_invalid",
      "reduced_context",
    ]),
    evaluated: z.literal(true),
    provider: z.string(),
    model: z.string().optional(),
    answers: decisionAnswersSchema,
  }),
  z.discriminatedUnion("action", [
    gateOutputSchema.extend({
      status: z.literal("skipped"),
      profile: templateIdentitySchema,
      action: z.literal("allow"),
      evaluated: z.literal(false),
      reasonCode: z.enum(["out_of_scope", "recursive_tool"]),
    }),
    gateOutputSchema.extend({
      status: z.literal("skipped"),
      profile: templateIdentitySchema,
      action: z.literal("review"),
      evaluated: z.literal(false),
      reasonCode: z.enum(["local_context_required", "provider_restricted", "policy_state_invalid"]),
    }),
  ]),
  gateOutputSchema.extend({
    status: z.literal("failed"),
    profile: templateIdentitySchema,
    evaluated: z.literal(false),
    reasonCode: z.enum([...decisionErrorCodes, "internal"]),
  }),
]);

const codexHookResultSchema = z.strictObject({
  hookSpecificOutput: z.union([
    z.strictObject({
      hookEventName: z.literal("PreToolUse"),
      permissionDecision: z.literal("deny"),
      permissionDecisionReason: z.string(),
    }),
    z.strictObject({
      hookEventName: z.literal("PreToolUse"),
      additionalContext: z.string(),
    }),
  ]),
});

const claudeCodeHookResultSchema = z.strictObject({
  hookSpecificOutput: z.strictObject({
    hookEventName: z.literal("PreToolUse"),
    permissionDecision: z.enum(["ask", "deny"]),
    permissionDecisionReason: z.string(),
  }),
});

// Returned when DECISION_ACTION_POLICY_CONSENSUS routes the call through a consensus profile.
const consensusPolicyResultSchema = gateOutputSchema.extend({
  status: z.enum(["evaluated", "skipped"]),
  profile: templateIdentitySchema,
  consensus: templateIdentitySchema,
  reasonCode: z.enum([
    "out_of_scope",
    "recursive_tool",
    "consensus_allow",
    "consensus_review",
    "consensus_block",
    "consensus_disagreement",
    "consensus_no_quorum",
  ]),
  members: z.array(
    z.object({
      provider: z.string(),
      model: z.string(),
      status: z.enum(["evaluated", "skipped", "failed", "budget"]),
      action: z.enum(["allow", "review", "block"]).optional(),
      reasonCode: z.string().optional(),
    }),
  ),
});

export const actionPolicyOutputSchema = z
  .union([
    actionPolicyResultSchema,
    consensusPolicyResultSchema,
    codexHookResultSchema,
    claudeCodeHookResultSchema,
    z.strictObject({}),
  ])
  .meta({ type: "object" });
