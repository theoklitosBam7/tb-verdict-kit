// Shapes from the official decision examples at https://api.typesafe.ai/openapi.json.
export const typeSafeResponse = {
  model: "jev-latest",
  answers: {
    route: {
      type: "choice",
      choice: "billing",
      probabilities: { billing: 1, support: 0 },
      confidence: 1,
    },
    refund: { type: "noul", noul: 0.98 },
    urgency: {
      type: "score",
      score: 1.7,
      legend: { "0": "Routine", "1": "Soon", "2": "Immediate" },
      probabilities: { "0": 0.1, "1": 0.1, "2": 0.8 },
      confidence: 0.55,
    },
  },
  usage: { input_tokens: 120, output_tokens: 12 },
};
