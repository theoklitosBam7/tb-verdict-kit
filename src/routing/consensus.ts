import { readFileSync } from "node:fs";
import * as z from "zod/v4";
import { providerIds } from "../config.js";
import { effectiveScope, type ActionPolicyRequest } from "../action-policy.js";
import { decisionStopError } from "../concurrency.js";
import { routeDecision } from "../decision.js";
import { DecisionError, type DecisionErrorCode } from "../errors.js";
import { evaluatePolicyAnswers } from "../policy/evaluate.js";
import { projectNonLocalAction } from "../policy/payload.js";
import type { ResolvedPolicyProfile } from "../policy/registry.js";
import { isDecisionModelTool, shouldEvaluateAction } from "../policy/scope.js";
import { isProbability } from "../probability.js";
import type { ProviderRegistry } from "../providers/index.js";
import { decisionOutputSchema, jsonValueSchema, withinPayloadLimit } from "../schemas.js";
import type { TemplateRegistry } from "../templates/registry.js";
import { templateIdentitySchema, type TemplateIdentity } from "../templates/schema.js";
import type { DecisionContext, DecisionQuestions, DecisionResponse, JsonValue } from "../types.js";

const memberSchema = z.strictObject({
  provider: z.enum(providerIds),
  model: z.string().min(1).max(256),
  revision: z
    .string()
    .regex(/^[0-9a-f]{12,64}$/)
    .optional(),
});

export const consensusProfileSchema = templateIdentitySchema
  .extend({
    template: templateIdentitySchema,
    policy_profile: templateIdentitySchema.optional(),
    members: z.array(memberSchema).min(2).max(4),
    quorum: z.number().int().min(2),
    max_calls: z.number().int().min(2),
    // Every member that answers must agree. Majority voting is not supported.
    agreement: z.literal("unanimous"),
    // A noul answer counts as true at or above this probability.
    noul_threshold: z.number().min(0).max(1),
    // Score answers agree when the highest and lowest differ by at most this amount.
    score_tolerance: z.number().min(0),
    allow_non_local: z.boolean(),
  })
  .refine(
    ({ members, quorum, max_calls }) =>
      quorum <= max_calls &&
      max_calls <= members.length &&
      new Set(members.map(({ provider, model }) => `${provider}:${model}`)).size === members.length,
  );

export const consensusInputSchema = z
  .strictObject({
    consensus: templateIdentitySchema.describe(
      "Exact ID and version of a trusted consensus profile.",
    ),
    state: jsonValueSchema.describe("State for the consensus profile's template."),
  })
  .refine(withinPayloadLimit, { message: "Request payload is too large." });

export const consensusOutputSchema = z.object({
  consensus: templateIdentitySchema,
  template: templateIdentitySchema,
  status: z.enum(["agreed", "disagreed", "no_quorum"]),
  result: decisionOutputSchema.optional(),
  members: z.array(
    z.object({
      provider: z.string(),
      model: z.string(),
      outcome: z.string(),
      answers: z.record(z.string(), z.union([z.string(), z.boolean(), z.number()])).optional(),
    }),
  ),
});

export type ConsensusProfile = z.infer<typeof consensusProfileSchema>;
export type ResolvedConsensus = { definition: ConsensusProfile; questions: DecisionQuestions };

type Target = { provider: string; model: string };
type MemberFailure = DecisionErrorCode | "internal" | "budget";
type AnswerSummary = Record<string, string | boolean | number>;

export type ConsensusMember = Target & {
  outcome: "ok" | MemberFailure;
  answers?: AnswerSummary;
};

export type ConsensusOutcome = {
  status: "agreed" | "disagreed" | "no_quorum";
  result?: DecisionResponse;
  members: ConsensusMember[];
};

const bundledFiles = [
  new URL("../../config/routing/engineering.action-risk.consensus.v1.json", import.meta.url),
];

export function createConsensusRegistry(
  definitions: readonly unknown[],
  templates: TemplateRegistry,
  external: readonly unknown[] = [],
) {
  const entries = new Map<string, ResolvedConsensus>();
  const externalKeys = new Set<string>();
  for (const [index, raw] of [...definitions, ...external].entries()) {
    const parsed = consensusProfileSchema.safeParse(raw);
    if (!parsed.success) throw new DecisionError("configuration", "Invalid consensus profile.");
    const definition = parsed.data;
    const key = `${definition.id}@${definition.version}`;
    if (entries.has(key)) {
      throw new DecisionError("configuration", `Duplicate consensus profile ${key}.`);
    }
    let questions: DecisionQuestions;
    try {
      ({ questions } = templates.get(definition.template));
    } catch {
      throw new DecisionError(
        "configuration",
        `Consensus profile ${key} names an unknown template.`,
      );
    }
    entries.set(key, { definition, questions });
    if (index >= definitions.length) externalKeys.add(key);
  }
  return {
    get({ id, version }: TemplateIdentity): ResolvedConsensus {
      const entry = entries.get(`${id}@${version}`);
      if (!entry) {
        throw new DecisionError("invalid_request", "Unknown consensus profile ID and version.");
      }
      return structuredClone(entry);
    },
    list() {
      return Array.from(entries, ([key, { definition }]) => ({
        id: definition.id,
        version: definition.version,
        template: definition.template,
        source: externalKeys.has(key) ? ("external" as const) : ("bundled" as const),
      })).sort((left, right) => left.id.localeCompare(right.id) || left.version - right.version);
    },
  };
}

export type ConsensusRegistry = ReturnType<typeof createConsensusRegistry>;

export function loadConsensusRegistry(
  templates: TemplateRegistry,
  external: readonly unknown[] = [],
): ConsensusRegistry {
  const definitions = bundledFiles.map((file) => {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as unknown;
    } catch {
      throw new DecisionError("configuration", "Could not read a bundled consensus profile.");
    }
  });
  return createConsensusRegistry(definitions, templates, external);
}

// A consensus can name the policy profile it was evaluated with. That profile must be
// installed, so a dangling reference stops startup instead of failing when it is selected.
export function checkPolicyReferences(
  consensuses: ConsensusRegistry,
  policies: readonly TemplateIdentity[],
) {
  for (const entry of consensuses.list()) {
    const reference = consensuses.get(entry).definition.policy_profile;
    const installed = policies.some(
      ({ id, version }) => id === reference?.id && version === reference.version,
    );
    if (reference && !installed) {
      throw new DecisionError(
        "configuration",
        `Consensus profile ${entry.id}@${entry.version} names an unknown policy profile.`,
      );
    }
  }
}

// Every member must pass the provider, model and locality rules before any inference starts.
function checkMembers(definition: ConsensusProfile, registry: ProviderRegistry) {
  for (const { provider, model } of definition.members) {
    registry.getProvider(provider);
    registry.effectiveModel(provider, model);
    const local = registry.locality(provider, model) === "local";
    if (!local && (!definition.allow_non_local || registry.localOnly)) {
      throw new DecisionError(
        "configuration",
        "The consensus profile names a member that is not an approved local model.",
      );
    }
  }
}

function isFatal(error: unknown) {
  return (
    error instanceof DecisionError &&
    (error.code === "cancelled" ||
      error.code === "configuration" ||
      error.code === "invalid_request")
  );
}

// Members run concurrently through the shared provider queues. Members after max_calls
// are not called.
async function callMembers<T>(
  definition: ConsensusProfile,
  run: (member: ConsensusProfile["members"][number]) => Promise<T>,
  propagateFatal = true,
): Promise<Array<{ target: Target; value: T } | { target: Target; outcome: MemberFailure }>> {
  const active = definition.members.slice(0, definition.max_calls);
  const settled = await Promise.allSettled(active.map((member) => run(member)));
  if (propagateFatal) {
    for (const entry of settled) {
      if (entry.status === "rejected" && isFatal(entry.reason)) throw entry.reason;
    }
  }
  return definition.members.map(({ provider, model }, index) => {
    const target = { provider, model };
    const entry = settled[index];
    if (!entry) return { target, outcome: "budget" as const };
    if (entry.status === "fulfilled") return { target, value: entry.value };
    const outcome = entry.reason instanceof DecisionError ? entry.reason.code : "internal";
    return { target, outcome };
  });
}

// Reduces each answer to the value that members must agree on. Probabilities are not
// averaged, because the members' confidence is not calibrated against each other.
function summarize(
  questions: DecisionQuestions,
  response: DecisionResponse,
  noulThreshold: number,
): AnswerSummary | undefined {
  const summary: AnswerSummary = {};
  for (const [name, question] of Object.entries(questions)) {
    const answer = Object.hasOwn(response.answers, name) ? response.answers[name] : undefined;
    if (!answer) return undefined;
    if (answer.type === "choice" && question.type === "choice") {
      if (!Object.hasOwn(question.criteria, answer.choice)) return undefined;
      summary[name] = answer.choice;
    } else if (answer.type === "noul" && question.type === "noul") {
      if (!isProbability(answer.noul)) return undefined;
      summary[name] = answer.noul >= noulThreshold;
    } else if (answer.type === "score" && question.type === "score") {
      const highest = question.criteria.length - 1;
      if (!Number.isFinite(answer.score) || answer.score < 0 || answer.score > highest) {
        return undefined;
      }
      summary[name] = answer.score;
    } else {
      return undefined;
    }
  }
  return summary;
}

function agree(questions: DecisionQuestions, summaries: AnswerSummary[], tolerance: number) {
  return Object.entries(questions).every(([name, question]) => {
    const values = summaries.map((summary) => summary[name]);
    if (question.type === "score") {
      const scores = values as number[];
      // The small epsilon absorbs floating-point error at the tolerance boundary.
      return Math.max(...scores) - Math.min(...scores) <= tolerance + 1e-9;
    }
    return values.every((value) => value === values[0]);
  });
}

export async function runConsensus(
  consensus: ResolvedConsensus,
  state: JsonValue,
  registry: ProviderRegistry,
  context: DecisionContext = {},
): Promise<ConsensusOutcome> {
  const { definition, questions } = consensus;
  checkMembers(definition, registry);
  const stopped = decisionStopError(context);
  if (stopped) throw stopped;

  const first = registry.getProvider(definition.members[0].provider);
  const deadlineAt = Math.min(
    context.deadlineAt ?? Infinity,
    performance.now() + (first.timeoutMs ?? 30_000),
  );
  const calls = await callMembers(definition, async (target) => {
    const routed = await routeDecision(
      { ...target, state, questions, context: { signal: context.signal, deadlineAt } },
      registry,
    );
    return routed.result;
  });

  const members: ConsensusMember[] = [];
  const summaries: AnswerSummary[] = [];
  let result: DecisionResponse | undefined;
  for (const call of calls) {
    if (!("value" in call)) {
      members.push({ ...call.target, outcome: call.outcome });
      continue;
    }
    const answers = summarize(questions, call.value, definition.noul_threshold);
    if (!answers) {
      members.push({ ...call.target, outcome: "invalid_response" });
      continue;
    }
    members.push({ ...call.target, outcome: "ok", answers });
    summaries.push(answers);
    result ??= call.value;
  }

  if (summaries.length > 1 && !agree(questions, summaries, definition.score_tolerance)) {
    return { status: "disagreed", members };
  }
  if (summaries.length < definition.quorum) return { status: "no_quorum", members };
  return { status: "agreed", result, members };
}

type PolicyAction = "allow" | "review" | "block";

export type ConsensusPolicyMember = Target &
  (
    | { status: "evaluated"; action: PolicyAction; reasonCode: string }
    | { status: "skipped"; reasonCode: "local_context_required" | "policy_state_invalid" }
    | { status: "failed"; reasonCode: DecisionErrorCode | "internal" }
    | { status: "budget" }
  );

export type ConsensusPolicyResult = {
  profile: TemplateIdentity;
  consensus: TemplateIdentity;
  status: "evaluated" | "skipped";
  action: PolicyAction;
  reasonCode:
    | "out_of_scope"
    | "recursive_tool"
    | "consensus_allow"
    | "consensus_review"
    | "consensus_block"
    | "consensus_disagreement"
    | "consensus_no_quorum";
  reasons: string[];
  members: ConsensusPolicyMember[];
};

export function checkPolicyConsensusProfile(
  profile: ResolvedPolicyProfile,
  consensus: ResolvedConsensus,
) {
  const policy = profile.definition;
  const definition = consensus.definition;
  const evaluatedPolicy = definition.policy_profile;
  if (
    evaluatedPolicy &&
    (evaluatedPolicy.id !== policy.id || evaluatedPolicy.version !== policy.version)
  ) {
    throw new DecisionError("configuration", "Consensus requires its evaluated policy profile.");
  }
  if (
    definition.template.id !== policy.template.id ||
    definition.template.version !== policy.template.version
  ) {
    throw new DecisionError(
      "configuration",
      "The consensus profile must use the policy profile's template.",
    );
  }
}

function checkPolicyConsensus(
  profile: ResolvedPolicyProfile,
  consensus: ResolvedConsensus,
  registry: ProviderRegistry,
) {
  checkPolicyConsensusProfile(profile, consensus);
  const policy = profile.definition;
  const definition = consensus.definition;
  checkMembers(definition, registry);
  if (definition.members.some(({ provider }) => !policy.providers.some((id) => id === provider))) {
    throw new DecisionError(
      "configuration",
      "The policy profile restricts a consensus member's provider.",
    );
  }
}

// Reads DECISION_ACTION_POLICY_CONSENSUS. Live action policy uses consensus only when an
// operator opts in, because the held-out evidence is small: 1 false allow in 10 risky
// actions, exactly at the 0.1 limit. Re-run with more held-out records before considering
// consensus as a default.
export function loadActionPolicyConsensus(
  selection: string | undefined,
  consensuses: ConsensusRegistry,
  profile: ResolvedPolicyProfile,
  registry: ProviderRegistry,
): ResolvedConsensus | undefined {
  if (selection === undefined) return undefined;
  const match = /^(.+)@(\d+)$/.exec(selection);
  let consensus: ResolvedConsensus;
  try {
    if (!match) throw new Error();
    consensus = consensuses.get({ id: match[1], version: Number(match[2]) });
  } catch {
    throw new DecisionError(
      "configuration",
      "DECISION_ACTION_POLICY_CONSENSUS must name an installed consensus profile and version.",
    );
  }
  checkPolicyConsensus(profile, consensus, registry);
  if (
    !consensus.definition.policy_profile ||
    consensus.definition.members.some(({ revision }) => !revision)
  ) {
    throw new DecisionError(
      "configuration",
      "Live consensus requires an evaluated policy profile and member revisions.",
    );
  }
  return consensus;
}

// Any valid block wins. Otherwise only a quorum of members that all reach the same
// action decides; disagreement or a missing quorum requires review.
export async function evaluateConsensusActionPolicy(
  request: ActionPolicyRequest,
  registry: ProviderRegistry,
  profile: ResolvedPolicyProfile,
  consensus: ResolvedConsensus,
): Promise<ConsensusPolicyResult> {
  const policy = profile.definition;
  const definition = consensus.definition;
  checkPolicyConsensus(profile, consensus, registry);
  const identity = {
    profile: { id: policy.id, version: policy.version },
    consensus: { id: definition.id, version: definition.version },
  };

  const scope = effectiveScope(policy.scope, request.scope);
  if (!shouldEvaluateAction(request.toolName, request.toolInput, scope)) {
    return {
      ...identity,
      status: "skipped",
      action: "allow",
      reasonCode: isDecisionModelTool(request.toolName) ? "recursive_tool" : "out_of_scope",
      reasons: ["Action did not match the configured decision-review scope."],
      members: [],
    };
  }

  const deadlineAt = Math.min(
    performance.now() + registry.actionPolicyTimeoutMs,
    request.context?.deadlineAt ?? Infinity,
  );
  const calls = await callMembers(
    definition,
    async ({ provider, model, revision }): Promise<ConsensusPolicyMember> => {
      const target = registry.resolveActionPolicyTarget(provider, model);
      if (revision) {
        const status = await registry
          .getProvider(provider)
          .available(request.context?.signal, deadlineAt);
        const entry = status.models?.find((candidate) => candidate.name === model);
        if (entry?.status !== "ready" || !entry.revision?.toLowerCase().startsWith(revision)) {
          return { provider, model, status: "failed", reasonCode: "configuration" };
        }
      }
      const nonLocal = target.locality !== "local";
      // Each member gets the same S07 data rules as a single-model policy decision.
      const state = nonLocal
        ? policy.data === "reduced_non_local" &&
          target.modelApproved &&
          projectNonLocalAction(request.toolName, request.toolInput)
        : { tool_name: request.toolName, tool_input: request.toolInput };
      if (!state)
        return { provider, model, status: "skipped", reasonCode: "local_context_required" };
      if (!(await profile.validateState(state))) {
        return { provider, model, status: "skipped", reasonCode: "policy_state_invalid" };
      }
      const { result } = await routeDecision(
        {
          provider,
          model: target.model,
          state,
          questions: profile.questions,
          context: { ...request.context, deadlineAt },
        },
        registry,
      );
      const evaluated = evaluatePolicyAnswers(result.answers, profile, nonLocal);
      return {
        provider,
        model,
        status: "evaluated",
        action: evaluated.action,
        reasonCode: evaluated.reasonCode,
      };
    },
    false,
  );
  const cancelled = decisionStopError({ signal: request.context?.signal });
  if (cancelled) throw cancelled;

  const members: ConsensusPolicyMember[] = calls.map((call) => {
    if ("value" in call) return call.value;
    if (call.outcome === "budget") return { ...call.target, status: "budget" };
    return { ...call.target, status: "failed", reasonCode: call.outcome };
  });
  const actions = members.flatMap((member) =>
    member.status === "evaluated" ? [member.action] : [],
  );

  const decide = (
    action: PolicyAction,
    reasonCode: ConsensusPolicyResult["reasonCode"],
    reason: string,
  ): ConsensusPolicyResult => ({
    ...identity,
    status: "evaluated",
    action,
    reasonCode,
    reasons: [reason],
    members,
  });

  if (actions.includes("block")) {
    return decide("block", "consensus_block", "A consensus member blocked the action");
  }
  if (actions.length < definition.quorum) {
    return decide(
      "review",
      "consensus_no_quorum",
      `Fewer than ${definition.quorum} consensus members returned a valid policy result`,
    );
  }
  if (new Set(actions).size > 1) {
    return decide("review", "consensus_disagreement", "Consensus members disagreed");
  }
  if (members.some((member) => member.status !== "evaluated" && member.status !== "budget")) {
    return decide(
      "review",
      "consensus_review",
      "An attempted member did not return a policy result",
    );
  }
  return actions[0] === "allow"
    ? decide("allow", "consensus_allow", "All consensus members allowed the action")
    : decide("review", "consensus_review", "All consensus members required review");
}
