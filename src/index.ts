import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { codexPreToolUseOutput, evaluateActionPolicy } from "./action-policy.js";
import { batchDecide, decide, gate } from "./decision.js";
import { DecisionError } from "./errors.js";
import { getProviderRegistry, listProviders } from "./providers/index.js";
import type { JsonValue } from "./types.js";
import {
  actionPolicyInputSchema,
  batchInputSchema,
  booleanInputSchema,
  classifyInputSchema,
  decideInputSchema,
  gateInputSchema,
  scoreInputSchema,
} from "./schemas.js";

const ok = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
});

const fail = (error: unknown) => {
  const message = error instanceof DecisionError ? error.message : "Decision failed.";
  return { content: [{ type: "text" as const, text: message }], isError: true };
};

function createServer(): McpServer {
  const server = new McpServer({ name: "decision-models", version: "0.1.0" });

  server.registerTool(
    "decision_decide",
    {
      description:
        "Run one or more typed decisions using a selectable classifier/decision-model provider. Supports choice, noul, and score questions.",
      inputSchema: decideInputSchema,
    },
    async ({ state, questions, provider, model }, ctx) => {
      try {
        return ok(
          await decide({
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
    },
    async ({ state, labels, instructions, provider, model }, ctx) => {
      try {
        return ok(
          await decide({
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
        "Make a calibrated yes/no decision. Returns the probability that the judgement is true.",
      inputSchema: booleanInputSchema,
    },
    async ({ state, question, true_description, false_description, provider, model }, ctx) => {
      try {
        const criteria =
          true_description || false_description
            ? { true: true_description, false: false_description }
            : undefined;
        return ok(
          await decide({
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
    },
    async ({ state, instructions, criteria, provider, model }, ctx) => {
      try {
        return ok(
          await decide({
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
        "Run the same typed questions over several states. Implemented client-side so it works across providers.",
      inputSchema: batchInputSchema,
    },
    async ({ states, questions, provider, model, concurrency }, ctx) => {
      try {
        return ok(
          await batchDecide(
            states as JsonValue[],
            { questions, provider, model, context: { signal: ctx.mcpReq.signal } },
            concurrency,
          ),
        );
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
    },
    async ({ tool_name, tool_input, scope, output, provider, model }, ctx) => {
      try {
        const result = await evaluateActionPolicy({
          toolName: tool_name,
          toolInput: tool_input as JsonValue,
          scope,
          provider,
          model,
          context: { signal: ctx.mcpReq.signal },
        });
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
    },
    async (ctx) => {
      const entries = await Promise.all(
        listProviders().map(async (provider) => ({
          id: provider.id,
          description: provider.description,
          ...(await provider.available(ctx.mcpReq.signal)),
        })),
      );
      return ok({ default: getProviderRegistry().defaultProvider, providers: entries });
    },
  );

  return server;
}

try {
  getProviderRegistry();
  void serveStdio(createServer);
  console.error("Decision Models MCP server running on stdio");
} catch (error) {
  console.error(error instanceof DecisionError ? error.message : "Invalid provider configuration.");
  process.exitCode = 1;
}
