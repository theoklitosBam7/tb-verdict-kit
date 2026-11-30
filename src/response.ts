import * as z from "zod/v4";
import { DecisionError } from "./errors.js";
import { isProbability } from "./probability.js";
import { answerLegendSchema } from "./schemas.js";
import type {
  DecisionAnswer,
  DecisionQuestion,
  DecisionRequest,
  DecisionResponse,
  JsonValue,
} from "./types.js";

export class InvalidDecisionResponseError extends DecisionError {
  constructor(message: string) {
    super("invalid_response", message);
    this.name = "InvalidDecisionResponseError";
  }
}

const providerJsonSchema = z.json();

function asObject(value: JsonValue | undefined, message: string): Record<string, JsonValue> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidDecisionResponseError(message);
  }
  return value;
}

function assertProbability(value: JsonValue | undefined, label: string): asserts value is number {
  if (!isProbability(value)) {
    throw new InvalidDecisionResponseError(`${label} must be a number between 0 and 1.`);
  }
}

function validateProbabilities(name: string, question: DecisionQuestion, value: JsonValue) {
  const label = `${name}.probabilities`;
  const probabilities = asObject(value, `${label} must be an object.`);
  let expectedKeys: string[] | undefined;
  if (question.type === "choice") {
    expectedKeys = Object.keys(question.criteria);
  } else if (question.type === "score") {
    expectedKeys = question.criteria.map((_, index) => String(index));
  }

  const values = Object.values(probabilities);
  if (
    expectedKeys &&
    (values.length !== expectedKeys.length ||
      expectedKeys.some((key) => !Object.hasOwn(probabilities, key)))
  ) {
    throw new InvalidDecisionResponseError(`${label} must match the requested criteria.`);
  }

  let total = 0;
  for (const probability of values) {
    assertProbability(probability, label);
    total += probability;
  }

  // Four decimal places can introduce half a unit of rounding per criterion.
  const tolerance = values.length * 0.00005 + 1e-9;
  if (expectedKeys && Math.abs(total - 1) > tolerance) {
    throw new InvalidDecisionResponseError(`${label} must sum to 1 within rounding tolerance.`);
  }
}

function validateAnswer(
  name: string,
  question: DecisionQuestion,
  value: JsonValue,
): DecisionAnswer {
  const answer = asObject(value, `Provider answer '${name}' must be an object.`);

  if (answer.type !== question.type) {
    throw new InvalidDecisionResponseError(
      `Provider answer '${name}' must have type '${question.type}'.`,
    );
  }

  if (answer.confidence !== undefined) {
    assertProbability(answer.confidence, `${name}.confidence`);
  }

  if (answer.probabilities !== undefined) {
    validateProbabilities(name, question, answer.probabilities);
  }

  if (
    !providerJsonSchema.safeParse(answer).success ||
    (answer.legend !== undefined && !answerLegendSchema.safeParse(answer.legend).success)
  ) {
    throw new InvalidDecisionResponseError(`Provider answer '${name}' contains invalid metadata.`);
  }

  switch (question.type) {
    case "choice":
      if (typeof answer.choice !== "string") {
        throw new InvalidDecisionResponseError(`${name}.choice must be a string.`);
      }
      if (!Object.hasOwn(question.criteria, answer.choice)) {
        throw new InvalidDecisionResponseError(
          `${name}.choice is not one of the requested criteria.`,
        );
      }
      return { ...answer, type: question.type, choice: answer.choice };
    case "noul":
      assertProbability(answer.noul, `${name}.noul`);
      return { ...answer, type: question.type, noul: answer.noul };
    case "score": {
      const score = answer.score;
      const highest = question.criteria.length - 1;
      if (typeof score !== "number" || !Number.isFinite(score) || score < 0 || score > highest) {
        throw new InvalidDecisionResponseError(
          `${name}.score must be a number between 0 and ${highest}.`,
        );
      }
      return { ...answer, type: question.type, score };
    }
  }
}

export function validateDecisionResponse(
  provider: string,
  request: DecisionRequest,
  raw: JsonValue,
  resolvedModel = request.model,
): DecisionResponse {
  const object = asObject(raw, `${provider} returned an unexpected response shape.`);
  const answers = asObject(
    object.answers,
    `${provider} response is missing a valid answers object.`,
  );

  const expectedKeys = Object.keys(request.questions).sort();
  const actualKeys = Object.keys(answers).sort();
  if (
    expectedKeys.length !== actualKeys.length ||
    expectedKeys.some((key, index) => key !== actualKeys[index])
  ) {
    throw new InvalidDecisionResponseError(
      `${provider} response answer keys do not match the requested questions.`,
    );
  }

  const validated = Object.fromEntries(
    Object.entries(request.questions).map(([name, question]) => [
      name,
      validateAnswer(name, question, answers[name]),
    ]),
  );

  return {
    provider,
    model: resolvedModel,
    answers: validated,
    usage: providerJsonSchema.safeParse(object.usage).data,
  };
}
