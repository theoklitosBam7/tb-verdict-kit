// Shapes from https://docs.ollama.com/api/systemone and the System One OpenAPI schema.
export const ollamaResponse = {
  model: "tev1:0.8b",
  answers: {
    route: {
      type: "choice",
      choice: "billing",
      probabilities: { billing: 0.8921, support: 0.1079 },
      confidence: 0.75,
    },
    refund: { type: "noul", noul: 0.95 },
    urgency: {
      type: "score",
      score: 0.6998,
      legend: { "0": "Routine", "1": "Soon", "2": "Immediate" },
      probabilities: { "0": 0.4001, "1": 0.5, "2": 0.0999 },
      confidence: 0.85,
    },
  },
  usage: { input_tokens: 95, output_tokens: 1 },
};
