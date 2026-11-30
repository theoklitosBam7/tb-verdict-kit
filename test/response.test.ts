import assert from "node:assert/strict";
import test from "node:test";

import { validateDecisionResponse } from "../src/response.js";
import { decisionOutputSchema } from "../src/schemas.js";
import type { DecisionQuestion, DecisionRequest, JsonValue } from "../src/types.js";
import { ollamaResponse } from "./fixtures/providers/ollama.js";
import { typeSafeResponse } from "./fixtures/providers/typesafe.js";

const choiceRequest: DecisionRequest = {
  state: "I was charged twice for one purchase.",
  questions: {
    route: {
      type: "choice",
      instructions: "Which team should handle this?",
      criteria: { billing: "Payments and refunds", support: "General support" },
    },
  },
};

void test("an omitted choice is an invalid provider response", () => {
  assert.throws(
    () =>
      validateDecisionResponse("ollama", choiceRequest, {
        answers: { route: { type: "choice" } },
      }),
    { code: "invalid_response" },
  );
});

const noulQuestion: DecisionQuestion = { type: "noul", instructions: "Was there a double charge?" };
const scoreQuestion: DecisionQuestion = {
  type: "score",
  instructions: "How urgent is the issue?",
  criteria: ["Routine", "Soon", "Immediate"],
};

const invalidAnswers: { scenario: string; question: DecisionQuestion; answer: JsonValue }[] = [
  { scenario: "missing noul", question: noulQuestion, answer: { type: "noul" } },
  { scenario: "boolean noul", question: noulQuestion, answer: { type: "noul", noul: false } },
  { scenario: "non-finite noul", question: noulQuestion, answer: { type: "noul", noul: Infinity } },
  { scenario: "mismatched type", question: noulQuestion, answer: { type: "score", noul: 0 } },
  { scenario: "missing score", question: scoreQuestion, answer: { type: "score" } },
  {
    scenario: "score above the rubric",
    question: scoreQuestion,
    answer: { type: "score", score: 3 },
  },
  { scenario: "negative score", question: scoreQuestion, answer: { type: "score", score: -0.1 } },
  { scenario: "non-finite score", question: scoreQuestion, answer: { type: "score", score: NaN } },
  {
    scenario: "overflowing legend",
    question: scoreQuestion,
    answer: { type: "score", score: 1, legend: { "0": Infinity } },
  },
  {
    scenario: "numeric legend label",
    question: scoreQuestion,
    answer: { type: "score", score: 1, legend: { "0": 5 } },
  },
  {
    scenario: "overflowing nested answer extra",
    question: scoreQuestion,
    answer: { type: "score", score: 1, extra: [{ value: Infinity }] },
  },
];

for (const { scenario, question, answer } of invalidAnswers) {
  void test(`rejects ${scenario}`, () => {
    const request = { state: choiceRequest.state, questions: { result: question } };
    assert.throws(
      () => validateDecisionResponse("typesafe", request, { answers: { result: answer } }),
      { code: "invalid_response" },
    );
  });
}

void test("the output schema rejects invalid preserved metadata from a provider", () => {
  for (const extra of [{ legend: { "0": 5 } }, { extra: [Infinity] }]) {
    assert.equal(
      decisionOutputSchema.safeParse({
        provider: "fixture",
        answers: {
          urgency: { type: "score", score: 1, ...extra },
        },
      }).success,
      false,
    );
  }
});

const fixtureRequest: DecisionRequest = {
  state: choiceRequest.state,
  questions: { ...choiceRequest.questions, refund: noulQuestion, urgency: scoreQuestion },
};

for (const [provider, fixture] of Object.entries({
  ollama: ollamaResponse,
  typesafe: typeSafeResponse,
})) {
  void test(`${provider} answers preserve scores, optional fields and usage`, () => {
    assert.deepEqual(validateDecisionResponse(provider, fixtureRequest, fixture, "approved"), {
      provider,
      ...fixture,
      model: "approved",
    });
  });
}

void test("non-finite provider usage is omitted and the decision fits the output schema", () => {
  const result = validateDecisionResponse(
    "ollama",
    choiceRequest,
    {
      answers: { route: { type: "choice", choice: "billing" } },
      usage: { input_tokens: Infinity },
    },
    "approved",
  );
  assert.equal(result.usage, undefined);
  assert.equal(decisionOutputSchema.safeParse(result).success, true);
});

void test("accepts boundary values and absent optional metadata", () => {
  const request = {
    state: choiceRequest.state,
    questions: {
      no: noulQuestion,
      yes: noulQuestion,
      lowest: scoreQuestion,
      highest: scoreQuestion,
    },
  };
  const raw = {
    answers: {
      no: { type: "noul", noul: 0 },
      yes: { type: "noul", noul: 1 },
      lowest: { type: "score", score: 0 },
      highest: { type: "score", score: 2 },
    },
  };
  assert.deepEqual(validateDecisionResponse("ollama", request, raw, "requested"), {
    provider: "ollama",
    model: "requested",
    answers: raw.answers,
    usage: undefined,
  });
});

const invalidDistributions: Record<string, JsonValue> = {
  "missing rubric levels": { "0": 0, "2": 1 },
  "an unexpected rubric level": { "0": 0, "1": 0, "3": 1 },
  "a total outside rounding tolerance": { "0": 0.2, "1": 0.2, "2": 0.2 },
  "a probability outside its domain": { "0": -0.1, "1": 0, "2": 1.1 },
};

for (const [problem, probabilities] of Object.entries(invalidDistributions)) {
  void test(`rejects score probabilities with ${problem}`, () => {
    const request = { state: choiceRequest.state, questions: { urgency: scoreQuestion } };
    const raw = { answers: { urgency: { ...typeSafeResponse.answers.urgency, probabilities } } };
    assert.throws(() => validateDecisionResponse("typesafe", request, raw), {
      code: "invalid_response",
    });
  });
}

void test("accepts an Ollama choice distribution rounded to four places", () => {
  const request: DecisionRequest = {
    state: choiceRequest.state,
    questions: {
      route: {
        type: "choice",
        instructions: "Which team should handle this?",
        criteria: { billing: "Payments", bug: "Software errors", account: "Account access" },
      },
    },
  };
  const route = {
    type: "choice",
    choice: "bug",
    probabilities: { billing: 0.0125, bug: 0.9781, account: 0.0093 },
  };
  assert.deepEqual(
    validateDecisionResponse("ollama", request, { answers: { route } }).answers.route,
    route,
  );
});
