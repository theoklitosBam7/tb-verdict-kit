import type * as z from "zod/v4";
import { evaluateActionPolicy, type ActionPolicyRequest } from "./action-policy.js";
import { batchDecide, gate } from "./decision.js";
import { DecisionError } from "./errors.js";
import type { PolicyRegistry, ResolvedPolicyProfile } from "./policy/registry.js";
import type { ProviderRegistry } from "./providers/index.js";
import {
  runCascade,
  type cascadeInputSchema,
  type CascadeRegistry,
  type ResolvedCascade,
} from "./routing/cascade.js";
import {
  evaluateConsensusActionPolicy,
  runConsensus,
  type consensusInputSchema,
  type ConsensusRegistry,
  type ResolvedConsensus,
} from "./routing/consensus.js";
import {
  decideInputSchema,
  type batchInputSchema,
  type booleanInputSchema,
  type classifyInputSchema,
  type gateInputSchema,
  type scoreInputSchema,
} from "./schemas.js";
import type { TemplateRegistry } from "./templates/registry.js";
import type { templateRunInputSchema, templateValidateInputSchema } from "./templates/schema.js";
import type { DecisionContext, DecisionRequest, JsonValue } from "./types.js";

// One implementation of each decision operation. The MCP tools and the public engine
// both call these, so every interface returns the same result for the same input.

const invalidState = "State does not match the template schema.";

export async function expandTemplateRun(
  templates: TemplateRegistry,
  { template, state, provider, model }: z.infer<typeof templateRunInputSchema>,
): Promise<DecisionRequest> {
  if (!(await templates.validateState(template, state))) {
    throw new DecisionError("invalid_request", invalidState);
  }
  const { questions } = templates.get(template);
  const expanded = decideInputSchema.safeParse({ state, questions, provider, model });
  if (!expanded.success) {
    throw new DecisionError(
      "invalid_request",
      "Expanded decision request is too large or invalid.",
    );
  }
  return { ...expanded.data, state: expanded.data.state as JsonValue };
}

export async function validateTemplateState(
  templates: TemplateRegistry,
  { template, state }: z.infer<typeof templateValidateInputSchema>,
) {
  const valid = await templates.validateState(template, state);
  return valid ? { template, valid } : { template, valid, message: invalidState };
}

export function listProfiles({
  policies,
  cascades,
  consensuses,
}: {
  policies: PolicyRegistry;
  cascades: CascadeRegistry;
  consensuses: ConsensusRegistry;
}) {
  return { policies: policies.list(), cascades: cascades.list(), consensuses: consensuses.list() };
}

export async function listProviderStatus(registry: ProviderRegistry, signal?: AbortSignal) {
  const providers = await Promise.all(
    registry.listProviders().map(async (provider) => ({
      id: provider.id,
      description: provider.description,
      // Providers that cannot prove model readiness report it as unknown.
      readiness: "unknown" as const,
      ...(await provider.available(signal)),
    })),
  );
  return { default: registry.defaultProvider, providers };
}

type ProfileDependencies = { templates: TemplateRegistry; registry: ProviderRegistry };

// A routing profile asks its template's questions, so the state must match the template.
async function runTemplateProfile<
  Resolved extends ResolvedCascade | ResolvedConsensus,
  Outcome extends object,
>(
  { templates, registry }: ProfileDependencies,
  resolved: Resolved,
  state: unknown,
  run: (
    resolved: Resolved,
    state: JsonValue,
    registry: ProviderRegistry,
    context: DecisionContext,
  ) => Promise<Outcome>,
  context: DecisionContext,
) {
  const { template } = resolved.definition;
  if (!(await templates.validateState(template, state))) {
    throw new DecisionError("invalid_request", invalidState);
  }
  return { template, ...(await run(resolved, state as JsonValue, registry, context)) };
}

export async function runCascadeProfile(
  dependencies: ProfileDependencies & { cascades: CascadeRegistry },
  { cascade, state }: z.infer<typeof cascadeInputSchema>,
  context: DecisionContext,
) {
  const resolved = dependencies.cascades.get(cascade);
  return {
    cascade,
    ...(await runTemplateProfile(dependencies, resolved, state, runCascade, context)),
  };
}

export async function runConsensusProfile(
  dependencies: ProfileDependencies & { consensuses: ConsensusRegistry },
  { consensus, state }: z.infer<typeof consensusInputSchema>,
  context: DecisionContext,
) {
  const resolved = dependencies.consensuses.get(consensus);
  return {
    consensus,
    ...(await runTemplateProfile(dependencies, resolved, state, runConsensus, context)),
  };
}

type ActionPolicyDependencies = {
  registry: ProviderRegistry;
  profile: ResolvedPolicyProfile;
  actionConsensus: ResolvedConsensus | undefined;
};

// An opted-in consensus profile replaces the default model, but an explicit provider or
// model from the caller keeps the single-model path.
export function usesActionConsensus(
  { actionConsensus }: ActionPolicyDependencies,
  { provider, model }: ActionPolicyRequest,
) {
  return actionConsensus !== undefined && provider === undefined && model === undefined;
}

export function runActionPolicy(deps: ActionPolicyDependencies, request: ActionPolicyRequest) {
  const { registry, profile, actionConsensus } = deps;
  if (actionConsensus && usesActionConsensus(deps, request)) {
    return evaluateConsensusActionPolicy(request, registry, profile, actionConsensus);
  }
  return evaluateActionPolicy(request, registry, profile);
}

export function classifyRequest({
  state,
  labels,
  instructions,
  provider,
  model,
}: z.infer<typeof classifyInputSchema>): DecisionRequest {
  return {
    state: state as JsonValue,
    provider,
    model,
    questions: { classification: { type: "choice", instructions, criteria: labels } },
  };
}

export function booleanRequest({
  state,
  question,
  true_description,
  false_description,
  provider,
  model,
}: z.infer<typeof booleanInputSchema>): DecisionRequest {
  const criteria =
    true_description || false_description
      ? { true: true_description, false: false_description }
      : undefined;
  return {
    state: state as JsonValue,
    provider,
    model,
    questions: { judgement: { type: "noul", instructions: question, criteria } },
  };
}

export function scoreRequest({
  state,
  instructions,
  criteria,
  provider,
  model,
}: z.infer<typeof scoreInputSchema>): DecisionRequest {
  return {
    state: state as JsonValue,
    provider,
    model,
    questions: { score: { type: "score", instructions, criteria } },
  };
}

export async function runBatch(
  registry: ProviderRegistry,
  {
    states,
    questions,
    provider,
    model,
    concurrency,
    failure_mode,
  }: z.infer<typeof batchInputSchema>,
  context: DecisionContext,
) {
  const results = await batchDecide(
    states as JsonValue[],
    { questions, provider, model, context },
    concurrency,
    registry,
    failure_mode,
  );
  return { results };
}

// Local and synchronous: a gate never calls a model.
export function runGate({ answers, policy }: z.infer<typeof gateInputSchema>) {
  return gate(answers as Record<string, JsonValue>, policy);
}
