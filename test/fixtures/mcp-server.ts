import { serveStdio } from "@modelcontextprotocol/server/stdio";
import {
  readActionPolicyFailureMode,
  readActionPolicyScope,
  readCacheConfig,
} from "../../src/config.js";
import { DecisionError } from "../../src/errors.js";
import { validateDecisionResponse } from "../../src/response.js";
import { createServer } from "../../src/server.js";
import type { DecisionAnswer, DecisionProvider, DecisionQuestion } from "../../src/types.js";

function answer(question: DecisionQuestion, state: unknown, model: string): DecisionAnswer {
  switch (question.type) {
    case "choice": {
      const labels = Object.keys(question.criteria);
      // One consensus member blocks this command so tests can observe a split decision.
      const split = model === "d1-omni:600m" && JSON.stringify(state).includes("split-block");
      const choice =
        model === "policy-block" || split
          ? "block"
          : model === "policy-review"
            ? "review"
            : labels[0];
      return { type: "choice", choice, confidence: 0.95 };
    }
    case "noul":
      return { type: "noul", noul: state === "second" ? 0.8 : 0.1 };
    case "score":
      return { type: "score", score: 0.5, legend: { "0": "Low", "1": "High" } };
  }
}

function provider(id: string): DecisionProvider {
  return {
    id,
    description: `${id} fixture provider`,
    async available() {
      if (id !== "ollama" || !process.env.DECISION_ACTION_POLICY_CONSENSUS) return { ok: true };
      return {
        ok: true,
        models: [
          {
            name: "d1-omni:600m",
            status: "ready",
            default: false,
            locality: "local",
            revision: process.env.FIXTURE_CONSENSUS_WRONG_REVISION
              ? "abcdef123456"
              : "1ba59f63e836",
          },
          {
            name: "d3:4b",
            status: "ready",
            default: false,
            locality: "local",
            revision: "510b1771140e",
          },
        ],
      };
    },
    async decide(request) {
      const { state, model = "fixture-model", questions, context } = request;
      if (state === "provider error") {
        throw new DecisionError("transport", "Fixture provider unavailable.");
      }
      if (model === "observe-call-count") console.error("policy fixture reached provider");
      if (model === "policy-timeout") {
        throw new DecisionError("timeout", "Fixture deadline exceeded.");
      }
      if (model === "policy-invalid") {
        return validateDecisionResponse(id, request, { answers: { risk: { noul: 2 } } }, model);
      }
      if (!context?.signal) throw new Error("MCP did not pass the per-request signal");
      return {
        provider: id,
        model,
        usage:
          model === "inspect-request" ? JSON.stringify({ state, questions }) : { input_tokens: 12 },
        answers: Object.fromEntries(
          Object.entries(questions).map(([name, question]) => [
            name,
            answer(question, state, model),
          ]),
        ),
      };
    },
  };
}

const ollama = provider("ollama");
const typesafe = provider("typesafe");

void serveStdio(() =>
  createServer({
    cache: readCacheConfig(process.env),
    routing: { retryAttempts: 0, retryBilled: false, fallback: [] },
    locality: () => "local",
    localOnly: false,
    defaultProvider: "ollama",
    actionPolicyTimeoutMs: 25_000,
    actionPolicyFailureMode: readActionPolicyFailureMode(process.env),
    actionPolicyScope: readActionPolicyScope(process.env),
    resolveActionPolicyTarget: (_id, model = "fixture-model") => ({
      model,
      locality: "local",
      modelApproved: true,
    }),
    getProvider: (id) => (id === "typesafe" ? typesafe : ollama),
    effectiveModel: (_id, model = "fixture-model") => model,
    listProviders: () => [ollama, typesafe],
  }),
);
