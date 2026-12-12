import type * as z from "zod/v4";
import type { ActionPolicyRequest } from "./action-policy.js";
import { createDecisionCache } from "./cache.js";
import { readTelemetryConfig } from "./config.js";
import { DecisionError } from "./errors.js";
import { readPolicyAdapterMode } from "./policy/events.js";
import { loadPolicyRegistry } from "./policy/registry.js";
import { createProviderRegistry, type ProviderRegistry } from "./providers/index.js";
import {
  checkPolicyReferences,
  consensusInputSchema,
  loadActionPolicyConsensus,
  loadConsensusRegistry,
} from "./routing/consensus.js";
import {
  booleanRequest,
  classifyRequest,
  expandTemplateRun,
  listProfiles,
  listProviderStatus,
  runActionPolicy,
  runBatch,
  runCascadeProfile,
  runConsensusProfile,
  runGate,
  scoreRequest,
  validateTemplateState,
} from "./operations.js";
import {
  actionPolicyInputSchema,
  batchInputSchema,
  booleanInputSchema,
  classifyInputSchema,
  decideInputSchema,
  gateInputSchema,
  jsonValueSchema,
  scoreInputSchema,
} from "./schemas.js";
import { cascadeInputSchema, loadCascadeRegistry } from "./routing/cascade.js";
import { readRoutingDirectory } from "./routing/directory.js";
import { createServer } from "./server.js";
import { createTelemetrySink, type TelemetrySink } from "./telemetry/sink.js";
import { loadTemplateRegistry, type TemplateRegistry } from "./templates/registry.js";
import { templateRunInputSchema, templateValidateInputSchema } from "./templates/schema.js";
import type { DecisionRequest, JsonValue } from "./types.js";

export type DecisionEngineOptions = {
  // Settings source. Defaults to process.env; nothing else is read from the process.
  env?: NodeJS.ProcessEnv;
  registry?: ProviderRegistry;
  templates?: TemplateRegistry;
  telemetry?: TelemetrySink;
};

export type CallOptions = { signal?: AbortSignal };

function parse<T extends z.ZodType>(schema: T, input: unknown): z.infer<T> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    throw new DecisionError("invalid_request", `Invalid input. ${path}${issue?.message ?? ""}`);
  }
  return parsed.data;
}

// Loads every startup setting once, as the MCP server does, and fails with a
// configuration error before any call when a setting is invalid.
export function createDecisionEngine(options: DecisionEngineOptions = {}) {
  const env = options.env ?? process.env;
  const registry = options.registry ?? createProviderRegistry(env);
  const templates = options.templates ?? loadTemplateRegistry(env.DECISION_TEMPLATE_DIR);
  const policies = loadPolicyRegistry(templates, env.DECISION_POLICY_DIR);
  const profile = policies.get(env.DECISION_POLICY_PROFILE);
  const mode = readPolicyAdapterMode(env.DECISION_ACTION_POLICY_MODE);
  const routing = readRoutingDirectory(env.DECISION_ROUTING_DIR);
  const cascades = loadCascadeRegistry(templates, routing.cascades);
  const consensuses = loadConsensusRegistry(templates, routing.consensuses);
  checkPolicyReferences(consensuses, policies.list());
  const actionConsensus = loadActionPolicyConsensus(
    env.DECISION_ACTION_POLICY_CONSENSUS,
    consensuses,
    profile,
    registry,
  );
  const telemetry = options.telemetry ?? createTelemetrySink(readTelemetryConfig(env));
  const cache = createDecisionCache(registry.cache);
  const profiles = { cascades, consensuses, templates, registry };
  const decideCached = async (request: DecisionRequest, call: CallOptions, scope?: string) => {
    const { result } = await cache.decide({ ...request, context: call }, registry, scope);
    return result;
  };

  return {
    async decide(input: z.input<typeof decideInputSchema>, call: CallOptions = {}) {
      const { state, questions, provider, model } = parse(decideInputSchema, input);
      return decideCached({ state: state as JsonValue, questions, provider, model }, call);
    },

    async classify(input: z.input<typeof classifyInputSchema>, call: CallOptions = {}) {
      return decideCached(classifyRequest(parse(classifyInputSchema, input)), call);
    },

    async boolean(input: z.input<typeof booleanInputSchema>, call: CallOptions = {}) {
      return decideCached(booleanRequest(parse(booleanInputSchema, input)), call);
    },

    async score(input: z.input<typeof scoreInputSchema>, call: CallOptions = {}) {
      return decideCached(scoreRequest(parse(scoreInputSchema, input)), call);
    },

    async batch(input: z.input<typeof batchInputSchema>, call: CallOptions = {}) {
      return runBatch(registry, parse(batchInputSchema, input), call);
    },

    gate(input: z.input<typeof gateInputSchema>) {
      return runGate(parse(gateInputSchema, input));
    },

    async cascade(input: z.input<typeof cascadeInputSchema>, call: CallOptions = {}) {
      return runCascadeProfile(profiles, parse(cascadeInputSchema, input), call);
    },

    async consensus(input: z.input<typeof consensusInputSchema>, call: CallOptions = {}) {
      return runConsensusProfile(profiles, parse(consensusInputSchema, input), call);
    },

    async run(input: z.input<typeof templateRunInputSchema>, call: CallOptions = {}) {
      const request = parse(templateRunInputSchema, input);
      const { template } = request;
      const expanded = await expandTemplateRun(templates, request);
      const result = await decideCached(expanded, call, `${template.id}@${template.version}`);
      return { template, result };
    },

    validate(input: z.input<typeof templateValidateInputSchema>) {
      return validateTemplateState(templates, parse(templateValidateInputSchema, input));
    },

    templates() {
      return { templates: templates.list() };
    },

    profiles() {
      return listProfiles({ policies, cascades, consensuses });
    },

    providers(call: CallOptions = {}) {
      return listProviderStatus(registry, call.signal);
    },

    async actionPolicy(input: z.input<typeof actionPolicyInputSchema>, call: CallOptions = {}) {
      const { tool_name, tool_input, scope, provider, model } = parse(
        actionPolicyInputSchema,
        input,
      );
      const request: ActionPolicyRequest = {
        toolName: tool_name,
        toolInput: parse(jsonValueSchema, tool_input) as JsonValue,
        scope,
        failureMode: registry.actionPolicyFailureMode,
        provider,
        model,
        context: call,
      };
      return runActionPolicy({ registry, profile, actionConsensus }, request);
    },

    // Each call returns a new MCP server, with its own cache, for one client connection.
    createMcpServer() {
      return createServer(
        registry,
        templates,
        profile,
        mode,
        cascades,
        consensuses,
        actionConsensus,
        telemetry,
        policies,
      );
    },
  };
}

export type DecisionEngine = ReturnType<typeof createDecisionEngine>;
