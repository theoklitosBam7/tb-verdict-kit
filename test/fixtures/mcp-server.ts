import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { DecisionError } from "../../src/errors.js";
import { createServer } from "../../src/server.js";
import type { DecisionAnswer, DecisionProvider, DecisionQuestion } from "../../src/types.js";

function answer(question: DecisionQuestion, state: unknown, model: string): DecisionAnswer {
  switch (question.type) {
    case "choice": {
      const labels = Object.keys(question.criteria);
      const choice =
        model === "policy-block" ? "block" : model === "policy-review" ? "review" : labels[0];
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
      return { ok: true };
    },
    async decide({ state, model = "fixture-model", questions, context }) {
      if (state === "provider error") {
        throw new DecisionError("transport", "Fixture provider unavailable.");
      }
      if (!context?.signal) throw new Error("MCP did not pass the per-request signal");
      return {
        provider: id,
        model,
        usage: { input_tokens: 12 },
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
    defaultProvider: "ollama",
    actionPolicyTimeoutMs: 25_000,
    getProvider: (id) => (id === "typesafe" ? typesafe : ollama),
    listProviders: () => [ollama, typesafe],
  }),
);
