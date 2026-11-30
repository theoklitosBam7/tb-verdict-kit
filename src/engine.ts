import type * as z from "zod/v4";
import { evaluateActionPolicy, type ActionPolicyRequest } from "./action-policy.js";
import { createDecisionCache } from "./cache.js";
import { readTelemetryConfig } from "./config.js";
import { DecisionError } from "./errors.js";
import { readPolicyAdapterMode } from "./policy/events.js";
import { loadPolicyProfile } from "./policy/registry.js";
import { createProviderRegistry, type ProviderRegistry } from "./providers/index.js";
import { loadCascadeRegistry } from "./routing/cascade.js";
import {
  evaluateConsensusActionPolicy,
  loadActionPolicyConsensus,
  loadConsensusRegistry,
} from "./routing/consensus.js";
import { actionPolicyInputSchema, decideInputSchema, jsonValueSchema } from "./schemas.js";
import {
  createServer,
  expandTemplateRun,
  listProviderStatus,
  validateTemplateState,
} from "./server.js";
import { createTelemetrySink, type TelemetrySink } from "./telemetry/sink.js";
import { loadTemplateRegistry, type TemplateRegistry } from "./templates/registry.js";
import { templateRunInputSchema, templateValidateInputSchema } from "./templates/schema.js";
import type { JsonValue } from "./types.js";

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
  const profile = loadPolicyProfile(env.DECISION_POLICY_PROFILE, templates);
  const mode = readPolicyAdapterMode(env.DECISION_ACTION_POLICY_MODE);
  const cascades = loadCascadeRegistry(templates);
  const consensuses = loadConsensusRegistry(templates);
  const actionConsensus = loadActionPolicyConsensus(
    env.DECISION_ACTION_POLICY_CONSENSUS,
    consensuses,
    profile,
    registry,
  );
  const telemetry = options.telemetry ?? createTelemetrySink(readTelemetryConfig(env));
  const cache = createDecisionCache(registry.cache);

  return {
    async decide(input: z.input<typeof decideInputSchema>, call: CallOptions = {}) {
      const { state, questions, provider, model } = parse(decideInputSchema, input);
      const { result } = await cache.decide(
        { state: state as JsonValue, questions, provider, model, context: call },
        registry,
      );
      return result;
    },

    async run(input: z.input<typeof templateRunInputSchema>, call: CallOptions = {}) {
      const request = parse(templateRunInputSchema, input);
      const { template } = request;
      const { result } = await cache.decide(
        { ...(await expandTemplateRun(templates, request)), context: call },
        registry,
        `${template.id}@${template.version}`,
      );
      return { template, result };
    },

    validate(input: z.input<typeof templateValidateInputSchema>) {
      return validateTemplateState(templates, parse(templateValidateInputSchema, input));
    },

    templates() {
      return { templates: templates.list() };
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
      if (actionConsensus && provider === undefined && model === undefined) {
        return evaluateConsensusActionPolicy(request, registry, profile, actionConsensus);
      }
      return evaluateActionPolicy(request, registry, profile);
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
      );
    },
  };
}

export type DecisionEngine = ReturnType<typeof createDecisionEngine>;
