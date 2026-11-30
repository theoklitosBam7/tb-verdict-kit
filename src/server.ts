import { McpServer } from "@modelcontextprotocol/server";
import { codexPreToolUseOutput, evaluateActionPolicy } from "./action-policy.js";
import { batchDecide, decide, gate } from "./decision.js";
import { DecisionError } from "./errors.js";
import type { ProviderRegistry } from "./providers/index.js";
import type { DecisionRequest, JsonValue } from "./types.js";
import {
  actionPolicyInputSchema,
  actionPolicyOutputSchema,
  batchInputSchema,
  batchOutputSchema,
  booleanInputSchema,
  classifyInputSchema,
  decideInputSchema,
  decisionOutputSchema,
  gateInputSchema,
  gateOutputSchema,
  providersOutputSchema,
  scoreInputSchema,
} from "./schemas.js";

const inferenceAnnotations = { readOnlyHint: false, openWorldHint: true };

const ok = (structuredContent: object, legacyValue: unknown = structuredContent, indent = 2) => ({
  structuredContent,
  content: [{ type: "text" as const, text: JSON.stringify(legacyValue, null, indent) }],
});

const fail = (error: unknown) => {
  const message = error instanceof DecisionError ? error.message : "Decision failed.";
  return { content: [{ type: "text" as const, text: message }], isError: true };
};

export function createServer(registry: ProviderRegistry): McpServer {
  const runDecision = (request: DecisionRequest) => decide(request, registry);
  const server = new McpServer({ name: "decision-models", version: "0.1.0" });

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
        return ok(
          await runDecision({
            state: state as JsonValue,
            questions,
            provider,
            model,
            context: { signal: ctx.mcpReq.signal },
          }),
        );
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
        return ok(
          await runDecision({
            state: state as JsonValue,
            provider,
            model,
            context: { signal: ctx.mcpReq.signal },
            questions: { classification: { type: "choice", instructions, criteria: labels } },
          }),
        );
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
        return ok(
          await runDecision({
            state: state as JsonValue,
            provider,
            model,
            context: { signal: ctx.mcpReq.signal },
            questions: { judgement: { type: "noul", instructions: question, criteria } },
          }),
        );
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
        return ok(
          await runDecision({
            state: state as JsonValue,
            provider,
            model,
            context: { signal: ctx.mcpReq.signal },
            questions: { score: { type: "score", instructions, criteria } },
          }),
        );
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
        "Evaluate a proposed engineering tool call with the decision model, apply the built-in advisory action policy, and return allow, review, or block. Use output=codex_pre_tool_use when called from a Codex PreToolUse MCP hook.",
      inputSchema: actionPolicyInputSchema,
      outputSchema: actionPolicyOutputSchema,
      annotations: inferenceAnnotations,
    },
    async ({ tool_name, tool_input, scope, output, provider, model }, ctx) => {
      try {
        const result = await evaluateActionPolicy(
          {
            toolName: tool_name,
            toolInput: tool_input as JsonValue,
            scope:
              output === "codex_pre_tool_use" && scope === "consequential"
                ? registry.actionPolicyScope
                : scope,
            failureMode: registry.actionPolicyFailureMode,
            provider,
            model,
            context: { signal: ctx.mcpReq.signal },
          },
          registry,
        );
        return ok(output === "codex_pre_tool_use" ? codexPreToolUseOutput(result) : result);
      } catch (error) {
        return fail(error);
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
        const entries = await Promise.all(
          registry.listProviders().map(async (provider) => ({
            id: provider.id,
            description: provider.description,
            ...(await provider.available(ctx.mcpReq.signal)),
          })),
        );
        return ok({ default: registry.defaultProvider, providers: entries });
      } catch (error) {
        return fail(error);
      }
    },
  );

  return server;
}
