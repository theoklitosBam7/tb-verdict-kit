import { McpServer } from "@modelcontextprotocol/server";
import type * as z from "zod/v4";
import {
  claudeCodePreToolUseOutput,
  codexPreToolUseOutput,
  effectiveFailureMode,
  evaluateActionPolicy,
  observeActionPolicy,
  type ActionPolicyRequest,
} from "./action-policy.js";
import { createDecisionCache } from "./cache.js";
import {
  cascadeInputSchema,
  cascadeOutputSchema,
  loadCascadeRegistry,
  runCascade,
  type CascadeRegistry,
} from "./routing/cascade.js";
import {
  consensusInputSchema,
  consensusOutputSchema,
  evaluateConsensusActionPolicy,
  loadActionPolicyConsensus,
  loadConsensusRegistry,
  runConsensus,
  type ConsensusRegistry,
} from "./routing/consensus.js";
import { batchDecide, failedRouteAttempts, gate } from "./decision.js";
import { packageVersion } from "./package-info.js";
import { readPolicyAdapterMode, recordPolicyObservation } from "./policy/events.js";
import { loadPolicyProfile } from "./policy/registry.js";
import { actionPolicyOutputSchema } from "./policy/schema.js";
import { readTelemetryConfig } from "./config.js";
import { DecisionError } from "./errors.js";
import type { RouteAttempt } from "./routing/router.js";
import { toolEvent, type TelemetryDetails } from "./telemetry/events.js";
import { createTelemetrySink, type TelemetrySink } from "./telemetry/sink.js";
import type { ProviderRegistry } from "./providers/index.js";
import type { DecisionRequest, JsonValue } from "./types.js";
import {
  actionPolicyInputSchema,
  batchInputSchema,
  batchOutputSchema,
  booleanInputSchema,
  classifyInputSchema,
  decideInputSchema,
  decisionOutputSchema,
  gateInputSchema,
  gateOutputSchema,
  jsonValueSchema,
  providersOutputSchema,
  scoreInputSchema,
} from "./schemas.js";

import { loadTemplateRegistry, type TemplateRegistry } from "./templates/registry.js";
import {
  templateListOutputSchema,
  templateRunInputSchema,
  templateRunOutputSchema,
  templateValidateInputSchema,
  templateValidateOutputSchema,
} from "./templates/schema.js";

const inferenceAnnotations = { readOnlyHint: false, openWorldHint: true };

const ok = (structuredContent: object, legacyValue: unknown = structuredContent, indent = 2) => ({
  structuredContent,
  content: [{ type: "text" as const, text: JSON.stringify(legacyValue, null, indent) }],
});

// Claude Code substitutes "${tool_input}" into mcp_tool hook arguments as JSON text.
// Its tool inputs are objects, so any other value is invalid input.
function claudeCodeToolInput(value: unknown): unknown {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
    ? parsed
    : undefined;
}

// Keep audit fields out of MCP error results and hook bodies.
const telemetryDetails = new WeakMap<object, TelemetryDetails>();

const fail = (error: unknown, attempts = failedRouteAttempts(error)) => {
  const message = error instanceof DecisionError ? error.message : "Decision failed.";
  const result = { content: [{ type: "text" as const, text: message }], isError: true };
  telemetryDetails.set(result, {
    errorCode: error instanceof DecisionError ? error.code : "internal",
    attempts,
  });
  return result;
};

const invalidState = "State does not match the template schema.";

// The MCP tools and the public engine share these helpers, so both return the same results.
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

export function createServer(
  registry: ProviderRegistry,
  templates: TemplateRegistry = loadTemplateRegistry(),
  profile = loadPolicyProfile(process.env.DECISION_POLICY_PROFILE, templates),
  mode = readPolicyAdapterMode(process.env.DECISION_ACTION_POLICY_MODE),
  cascades: CascadeRegistry = loadCascadeRegistry(templates),
  consensuses: ConsensusRegistry = loadConsensusRegistry(templates),
  actionConsensus = loadActionPolicyConsensus(
    process.env.DECISION_ACTION_POLICY_CONSENSUS,
    consensuses,
    profile,
    registry,
  ),
  telemetry: TelemetrySink = createTelemetrySink(readTelemetryConfig(process.env)),
): McpServer {
  // One cache per server instance keeps cached results inside one client connection.
  const cache = createDecisionCache(registry.cache);
  const routing = registry.routing.retryAttempts > 0 || registry.routing.fallback.length > 0;
  const runDecision = async (request: DecisionRequest, scope?: string) => {
    const { result, cache: status, attempts } = await cache.decide(request, registry, scope);
    const meta: Record<string, JsonValue> = {};
    if (registry.cache.ttlMs > 0) meta["decision-models/cache"] = { status };
    if (routing && attempts.length > 0) meta["decision-models/routing"] = { attempts };
    return { result, meta: Object.keys(meta).length > 0 ? { _meta: meta } : {} };
  };
  const server = new McpServer({ name: "decision-models", version: packageVersion });
  if (telemetry.enabled) {
    // Inference tools record one event per call. Local tools such as templates and gate
    // make no model call and record nothing.
    const register = server.registerTool.bind(server);
    server.registerTool = ((
      name: string,
      config: { annotations?: object },
      handler: (...args: unknown[]) => Promise<object>,
    ) =>
      register(
        name,
        config as never,
        (config.annotations === inferenceAnnotations
          ? async (...args: unknown[]) => {
              const start = performance.now();
              const result = await handler(...args);
              telemetry.emit(
                toolEvent(name, result, performance.now() - start, telemetryDetails.get(result)),
              );
              return result;
            }
          : handler) as never,
      )) as typeof server.registerTool;
  }

  server.registerTool(
    "decision_decide",
    {
      description:
        "Run typed choice, noul, and score decisions. Hosted providers may receive input data and charge for inference.",
      inputSchema: decideInputSchema,
      outputSchema: decisionOutputSchema,
      annotations: inferenceAnnotations,
    },
    async ({ state, questions, provider, model }, ctx) => {
      try {
        const { result, meta } = await runDecision({
          state: state as JsonValue,
          questions,
          provider,
          model,
          context: { signal: ctx.mcpReq.signal },
        });
        return { ...ok(result), ...meta };
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "decision_classify",
    {
      description:
        "Classify state into one label using the selected decision provider/model. Useful for routing, intent, workflow, and tool-family selection.",
      inputSchema: classifyInputSchema,
      outputSchema: decisionOutputSchema,
      annotations: inferenceAnnotations,
    },
    async ({ state, labels, instructions, provider, model }, ctx) => {
      try {
        const { result, meta } = await runDecision({
          state: state as JsonValue,
          provider,
          model,
          context: { signal: ctx.mcpReq.signal },
          questions: { classification: { type: "choice", instructions, criteria: labels } },
        });
        return { ...ok(result), ...meta };
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "decision_boolean",
    {
      description:
        "Return the provider's estimate of the probability that a yes/no judgement is true.",
      inputSchema: booleanInputSchema,
      outputSchema: decisionOutputSchema,
      annotations: inferenceAnnotations,
    },
    async ({ state, question, true_description, false_description, provider, model }, ctx) => {
      try {
        const criteria =
          true_description || false_description
            ? { true: true_description, false: false_description }
            : undefined;
        const { result, meta } = await runDecision({
          state: state as JsonValue,
          provider,
          model,
          context: { signal: ctx.mcpReq.signal },
          questions: { judgement: { type: "noul", instructions: question, criteria } },
        });
        return { ...ok(result), ...meta };
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "decision_score",
    {
      description: "Place state on an ordered rubric using the selected decision provider/model.",
      inputSchema: scoreInputSchema,
      outputSchema: decisionOutputSchema,
      annotations: inferenceAnnotations,
    },
    async ({ state, instructions, criteria, provider, model }, ctx) => {
      try {
        const { result, meta } = await runDecision({
          state: state as JsonValue,
          provider,
          model,
          context: { signal: ctx.mcpReq.signal },
          questions: { score: { type: "score", instructions, criteria } },
        });
        return { ...ok(result), ...meta };
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "decision_batch",
    {
      description:
        "Run the same typed questions over several states. Use partial mode to receive an indexed outcome for each input.",
      inputSchema: batchInputSchema,
      outputSchema: batchOutputSchema,
      annotations: inferenceAnnotations,
    },
    async ({ states, questions, provider, model, concurrency, failure_mode }, ctx) => {
      try {
        const results = await batchDecide(
          states as JsonValue[],
          { questions, provider, model, context: { signal: ctx.mcpReq.signal } },
          concurrency,
          registry,
          failure_mode,
        );
        return ok({ results }, results, 0);
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "decision_gate",
    {
      description:
        "Apply a local advisory allow/review/block policy to caller-supplied answers. Missing or invalid answers require review, and invalid policy rules return an input error. Keep native host permissions enabled.",
      inputSchema: gateInputSchema,
      outputSchema: gateOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ answers, policy }) => {
      try {
        return ok(gate(answers as Record<string, JsonValue>, policy));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "decision_action_policy",
    {
      description:
        "Evaluate a proposed engineering tool call with the decision model, apply the launch-selected advisory policy profile, and return allow, review, or block. Use output=codex_pre_tool_use when called from a Codex PreToolUse MCP hook, or output=claude_code_pre_tool_use when called from a Claude Code PreToolUse mcp_tool hook.",
      inputSchema: actionPolicyInputSchema,
      outputSchema: actionPolicyOutputSchema,
      annotations: inferenceAnnotations,
    },
    async ({ tool_name, tool_input, scope, output, provider, model }, ctx) => {
      const hook = output !== "result";
      const claudeCode = output === "claude_code_pre_tool_use";
      const adapter = claudeCode ? "claude-code" : "codex";
      const hookOutput = claudeCode ? claudeCodePreToolUseOutput : codexPreToolUseOutput;
      if (hook && mode === "disabled") return ok({});
      const attempts: RouteAttempt[] = [];
      const audited = <T extends object>(
        response: T,
        { status, action, reasonCode }: NonNullable<TelemetryDetails["policy"]>,
      ) => {
        telemetryDetails.set(response, { policy: { status, action, reasonCode }, attempts });
        return response;
      };

      const input = jsonValueSchema.safeParse(
        claudeCode ? claudeCodeToolInput(tool_input) : tool_input,
      );
      if (!input.success) {
        if (!hook) {
          return fail(new DecisionError("invalid_request", "Invalid action policy tool input."));
        }
        const failureMode = effectiveFailureMode(
          profile.definition.failure_mode,
          registry.actionPolicyFailureMode,
        );
        const result = {
          status: "failed" as const,
          action: failureMode === "native" ? ("review" as const) : failureMode,
          reasonCode: "invalid_request" as const,
          reasons: ["Invalid action policy tool input"],
        };
        if (mode === "observe") {
          const event = recordPolicyObservation(adapter, {
            ...result,
            profile: profile.definition,
          });
          return audited({ ...ok({}), _meta: { "decision-models/policy": event } }, result);
        }
        return audited(ok(hookOutput(result)), result);
      }

      const request: ActionPolicyRequest = {
        toolName: tool_name,
        toolInput: input.data as JsonValue,
        scope: hook && scope === "consequential" ? registry.actionPolicyScope : scope,
        failureMode: registry.actionPolicyFailureMode,
        provider,
        model,
        context: {
          signal: ctx.mcpReq.signal,
          onRouteAttempt: telemetry.enabled
            ? (attempt) => {
                attempts.push(attempt);
              }
            : undefined,
        },
      };
      try {
        // An opted-in consensus profile replaces the default model, but an explicit
        // provider or model from the caller keeps the single-model path.
        if (actionConsensus && provider === undefined && model === undefined) {
          const result = await evaluateConsensusActionPolicy(
            request,
            registry,
            profile,
            actionConsensus,
          );
          const policyMeta = {
            profile: result.profile,
            consensus: result.consensus,
            reasonCode: result.reasonCode,
          };
          if (hook && mode === "observe") {
            const event = recordPolicyObservation(adapter, result);
            return audited({ ...ok({}), _meta: { "decision-models/policy": event } }, result);
          }
          if (hook) {
            return audited(
              {
                ...ok(hookOutput(result)),
                _meta: { "decision-models/policy": policyMeta },
              },
              result,
            );
          }
          return audited(ok(result), result);
        }
        if (hook && mode === "observe") {
          const event = await observeActionPolicy(request, adapter, registry, profile);
          return audited(
            { ...ok({}), _meta: { "decision-models/policy": event } },
            { ...event, action: event.outcome.slice("would_".length) },
          );
        }
        const result = await evaluateActionPolicy(request, registry, profile);
        if (hook) {
          return audited(
            {
              ...ok(hookOutput(result)),
              _meta: {
                "decision-models/policy": {
                  profile: result.profile,
                  reasonCode: result.reasonCode,
                },
              },
            },
            result,
          );
        }
        return audited(ok(result), result);
      } catch (error) {
        return hook && mode === "observe" ? ok({}) : fail(error, attempts);
      }
    },
  );

  server.registerTool(
    "decision_providers",
    {
      description:
        "List decision-model providers and report each provider's configuration or availability status.",
      outputSchema: providersOutputSchema,
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (ctx) => {
      try {
        return ok(await listProviderStatus(registry, ctx.mcpReq.signal));
      } catch (error) {
        return fail(error);
      }
    },
  );

  const templateResources = templates.list();
  const localAnnotations = { readOnlyHint: true, openWorldHint: false };

  for (const { id, version, description, uri } of templateResources) {
    server.registerResource(
      `${id}@${version}`,
      uri,
      { description, mimeType: "application/json" },
      (resourceUri) => ({
        contents: [
          {
            uri: resourceUri.href,
            mimeType: "application/json",
            text: JSON.stringify(templates.get({ id, version }), null, 2),
          },
        ],
      }),
    );
  }

  server.registerTool(
    "decision_templates",
    {
      description: "List installed decision templates, their exact versions, and resource URIs.",
      outputSchema: templateListOutputSchema,
      annotations: localAnnotations,
    },
    () => ok({ templates: templateResources }),
  );

  server.registerTool(
    "decision_validate",
    {
      description:
        "Check whether state matches a specific installed decision template version without running inference.",
      inputSchema: templateValidateInputSchema,
      outputSchema: templateValidateOutputSchema,
      annotations: localAnnotations,
    },
    async (input) => {
      try {
        return ok(await validateTemplateState(templates, input));
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "decision_run",
    {
      description:
        "Run an installed decision template at its specified version. Hosted inference may receive state and charge for the request.",
      inputSchema: templateRunInputSchema,
      outputSchema: templateRunOutputSchema,
      annotations: inferenceAnnotations,
    },
    async (input, ctx) => {
      try {
        const { template } = input;
        const { result, meta } = await runDecision(
          {
            ...(await expandTemplateRun(templates, input)),
            context: { signal: ctx.mcpReq.signal },
          },
          `${template.id}@${template.version}`,
        );
        return { ...ok({ template, result }), ...meta };
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "decision_cascade",
    {
      description:
        "Run a trusted cascade profile: a small model answers first, and less certain answers go to a larger model. Returns accepted with a result, or abstained when no stage met its measured confidence threshold.",
      inputSchema: cascadeInputSchema,
      outputSchema: cascadeOutputSchema,
      annotations: inferenceAnnotations,
    },
    async ({ cascade, state }, ctx) => {
      try {
        const resolved = cascades.get(cascade);
        const { template } = resolved.definition;
        if (!(await templates.validateState(template, state))) {
          throw new DecisionError("invalid_request", invalidState);
        }
        const outcome = await runCascade(resolved, state as JsonValue, registry, {
          signal: ctx.mcpReq.signal,
        });
        return ok({ cascade, template, ...outcome });
      } catch (error) {
        return fail(error);
      }
    },
  );

  server.registerTool(
    "decision_consensus",
    {
      description:
        "Run a trusted consensus profile: several approved models answer the same template, and the result is returned only when every answering member agrees. Returns agreed with a result, disagreed, or no_quorum, with each member's outcome. Treat disagreement as a signal for review.",
      inputSchema: consensusInputSchema,
      outputSchema: consensusOutputSchema,
      annotations: inferenceAnnotations,
    },
    async ({ consensus, state }, ctx) => {
      try {
        const resolved = consensuses.get(consensus);
        const { template } = resolved.definition;
        if (!(await templates.validateState(template, state))) {
          throw new DecisionError("invalid_request", invalidState);
        }
        const outcome = await runConsensus(resolved, state as JsonValue, registry, {
          signal: ctx.mcpReq.signal,
        });
        return ok({ consensus, template, ...outcome });
      } catch (error) {
        return fail(error);
      }
    },
  );

  return server;
}
