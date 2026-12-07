import { createProviderRegistry } from "../../src/providers/index.js";
import { createDecisionEngine, DecisionError, type DecisionProvider } from "../../src/public.js";

// A decision engine with one deterministic provider. The SDK tests call it directly,
// and sdk-server.ts serves the same engine over MCP stdio for the parity test.
export function fixtureEngine(env: Record<string, string> = {}) {
  const requests: unknown[] = [];
  const provider: DecisionProvider = {
    id: "ollama",
    description: "fixture",
    // The bundled cascade and consensus profiles run only at their evaluated revisions.
    available: async () => ({
      ok: true,
      readiness: "ready",
      models: [
        ["strands-decider:2b", "fd88a2b3ab3f"],
        ["d3:4b", "510b1771140e"],
        ["d1-omni:600m", "1ba59f63e836"],
      ].map(([name, revision]) => ({
        name,
        revision,
        status: "ready",
        locality: "local",
        default: name === "d3:4b",
      })),
    }),
    async decide({ state, questions, model }) {
      requests.push(state);
      if (state === "provider error") {
        throw new DecisionError("transport", "Fixture provider unavailable.");
      }
      const answers = Object.entries(questions).map(([name, question]) => {
        switch (question.type) {
          case "choice": {
            // One consensus member picks the last label, so the members disagree.
            const labels = Object.keys(question.criteria);
            const choice = model === "d1-omni:600m" ? labels.at(-1) : labels[0];
            return [name, { type: "choice", choice }] as const;
          }
          case "noul":
            return [name, { type: "noul", noul: 0.8 }] as const;
          case "score":
            return [name, { type: "score", score: 2 }] as const;
        }
      });
      return {
        provider: "ollama",
        model: "fixture-model",
        answers: Object.fromEntries(answers),
        // Echo the request, so equal results also show that the provider got equal requests.
        usage: JSON.parse(JSON.stringify({ state, questions })),
      };
    },
  };
  const registry = {
    ...createProviderRegistry({ OLLAMA_ALLOWED_MODELS: "d3:4b,strands-decider:2b,d1-omni:600m" }),
    getProvider: () => provider,
  };
  return { engine: createDecisionEngine({ env, registry }), requests };
}
