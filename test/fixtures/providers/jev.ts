// Shape from the hosted endpoint's example at https://jevtypesafe.org/docs/api/#response.
export const jevResponse = {
  model: "jev-1.14.0",
  answers: {
    route: {
      type: "choice",
      choice: "billing",
      probabilities: { billing: 1, support: 0 },
      confidence: 1,
    },
    refund: { type: "noul", noul: 0.72 },
    urgency: {
      type: "score",
      score: 1.9,
      probabilities: { "0": 0, "1": 0.1, "2": 0.9 },
      confidence: 0.9,
    },
  },
  usage: { input_tokens: 180, billed_tokens: 180, output_tokens: 0 },
};
