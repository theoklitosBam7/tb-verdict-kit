import * as z from "zod/v4";
import { decisionErrorCodes } from "./errors.js";
import { MAX_BATCH_CONCURRENCY, MAX_BATCH_STATES } from "./types.js";

const MAX_TEXT_LENGTH = 32_768;
const MAX_DESCRIPTION_LENGTH = 4_096;
const MAX_NAME_LENGTH = 128;
const MAX_RECORD_KEYS = 100;
const MAX_QUESTIONS = 50;
export const MAX_PAYLOAD_BYTES = 1_048_576;
const MAX_JSON_DEPTH = 64;

export const withinPayloadLimit = (value: unknown) => {
  try {
    const serialized = JSON.stringify(value);
    return serialized !== undefined && Buffer.byteLength(serialized) <= MAX_PAYLOAD_BYTES;
  } catch {
    return false;
  }
};

function jsonStructureError(value: unknown, depth = 0): string | undefined {
  if (typeof value !== "object" || value === null) return;
  if (depth >= MAX_JSON_DEPTH) return `JSON nesting depth must not exceed ${MAX_JSON_DEPTH}.`;
  if (Object.hasOwn(value, "__proto__")) return "JSON objects must not contain a __proto__ key.";
  for (const child of Object.values(value)) {
    const error = jsonStructureError(child, depth + 1);
    if (error) return error;
  }
}

const jsonStructureSchema = z.unknown().superRefine((value, ctx) => {
  const error = jsonStructureError(value);
  if (error) ctx.addIssue({ code: "custom", message: error });
});

const boundedJsonSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.string().max(MAX_TEXT_LENGTH),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(boundedJsonSchema).max(1_000),
    z
      .record(z.string().min(1).max(MAX_NAME_LENGTH), boundedJsonSchema)
      .refine((value) => Object.keys(value).length <= MAX_RECORD_KEYS, {
        message: `JSON objects may contain at most ${MAX_RECORD_KEYS} keys.`,
      }),
  ]),
);

export const jsonValueSchema = jsonStructureSchema.pipe(boundedJsonSchema);
export const finiteJsonSchema = jsonStructureSchema.pipe(z.json());

export const providerFields = {
  provider: z
    .string()
    .min(1)
    .max(MAX_NAME_LENGTH)
    .optional()
    .describe(
      "Decision provider, for example 'ollama', 'typesafe' or 'opencode-go'. Uses DECISION_PROVIDER when omitted.",
    ),
  model: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe(
      "Model name accepted by the selected provider. Ollama models must support /v1/systemone.",
    ),
};

export const choiceQuestionSchema = z.object({
  type: z.literal("choice"),
  instructions: z.string().min(1).max(MAX_TEXT_LENGTH),
  criteria: z
    .record(
      z.string().min(1).max(MAX_NAME_LENGTH),
      z.string().max(MAX_DESCRIPTION_LENGTH).nullable(),
    )
    .refine((criteria) => Object.keys(criteria).length >= 2, {
      message: "Choice criteria must include at least two options.",
    })
    .refine((criteria) => Object.keys(criteria).length <= 50, {
      message: "Choice criteria may include at most 50 options.",
    }),
});

export const noulQuestionSchema = z.object({
  type: z.literal("noul"),
  instructions: z.string().min(1).max(MAX_TEXT_LENGTH),
  criteria: z
    .object({
      true: z.string().max(MAX_DESCRIPTION_LENGTH).optional(),
      false: z.string().max(MAX_DESCRIPTION_LENGTH).optional(),
    })
    .optional(),
});

export const scoreQuestionSchema = z.object({
  type: z.literal("score"),
  instructions: z.string().min(1).max(MAX_TEXT_LENGTH),
  criteria: z.array(z.string().min(1).max(MAX_DESCRIPTION_LENGTH)).min(2).max(10),
});

export const questionSchema = z.discriminatedUnion("type", [
  choiceQuestionSchema,
  noulQuestionSchema,
  scoreQuestionSchema,
]);

const namedQuestionsSchema = z
  .record(z.string().min(1).max(MAX_NAME_LENGTH), questionSchema)
  .refine((questions) => Object.keys(questions).length > 0, {
    message: "At least one question is required.",
  })
  .refine((questions) => Object.keys(questions).length <= MAX_QUESTIONS, {
    message: `At most ${MAX_QUESTIONS} questions are allowed.`,
  });

export const questionsSchema = jsonStructureSchema.pipe(namedQuestionsSchema);

export const decideInputSchema = z
  .object({
    ...providerFields,
    state: jsonValueSchema.describe("Text or structured JSON to evaluate."),
    questions: questionsSchema.describe("Named choice, noul, or score questions."),
  })
  .refine(withinPayloadLimit, { message: "Request payload is too large." });

export const classifyInputSchema = z
  .object({
    ...providerFields,
    state: jsonValueSchema,
    labels: z
      .record(
        z.string().min(1).max(MAX_NAME_LENGTH),
        z.string().max(MAX_DESCRIPTION_LENGTH).nullable(),
      )
      .refine((labels) => Object.keys(labels).length >= 2, {
        message: "Provide at least two labels.",
      })
      .refine((labels) => Object.keys(labels).length <= 50, {
        message: "Provide at most 50 labels.",
      }),
    instructions: z
      .string()
      .min(1)
      .max(MAX_TEXT_LENGTH)
      .default("Choose the best matching label for this state."),
  })
  .refine(withinPayloadLimit, { message: "Request payload is too large." });

export const booleanInputSchema = z
  .object({
    ...providerFields,
    state: jsonValueSchema,
    question: z.string().min(1).max(MAX_TEXT_LENGTH),
    true_description: z.string().min(1).max(MAX_DESCRIPTION_LENGTH).optional(),
    false_description: z.string().min(1).max(MAX_DESCRIPTION_LENGTH).optional(),
  })
  .refine(withinPayloadLimit, { message: "Request payload is too large." });

export const scoreInputSchema = z
  .object({
    ...providerFields,
    state: jsonValueSchema,
    instructions: z.string().min(1).max(MAX_TEXT_LENGTH),
    criteria: z.array(z.string().min(1).max(MAX_DESCRIPTION_LENGTH)).min(2).max(10),
  })
  .refine(withinPayloadLimit, { message: "Request payload is too large." });

export const batchInputSchema = z
  .object({
    ...providerFields,
    states: z.array(jsonValueSchema).min(1).max(MAX_BATCH_STATES),
    questions: questionsSchema,
    concurrency: z.number().int().min(1).max(MAX_BATCH_CONCURRENCY).default(4),
    failure_mode: z.enum(["fail_fast", "partial"]).default("fail_fast"),
  })
  .refine(withinPayloadLimit, { message: "Request payload is too large." });

export const actionPolicyInputSchema = z
  .object({
    ...providerFields,
    tool_name: z.string().min(1).max(256),
    tool_input: z.unknown(),
    scope: z.enum(["consequential", "strict", "all"]).default("consequential"),
    output: z.enum(["result", "codex_pre_tool_use", "claude_code_pre_tool_use"]).default("result"),
  })
  .refine(withinPayloadLimit, { message: "Action policy payload is too large." });

const gateProbabilitySchema = z.number().min(0).max(1);

export const noulGateRuleSchema = z
  .strictObject({
    block_above: gateProbabilitySchema.optional(),
    review_above: gateProbabilitySchema.optional(),
  })
  .refine(
    ({ block_above, review_above }) =>
      block_above === undefined || review_above === undefined || review_above <= block_above,
    {
      message: "The block threshold must be at least the review threshold.",
      path: ["block_above"],
    },
  );

const gateChoiceLabelsSchema = z.array(z.string().max(MAX_NAME_LENGTH)).max(100).optional();

export const choiceGateRuleSchema = z
  .strictObject({
    allow: gateChoiceLabelsSchema,
    review: gateChoiceLabelsSchema,
    block: gateChoiceLabelsSchema,
    // Smallest gap between the two most likely labels that the answer may have.
    min_margin: gateProbabilitySchema.optional(),
  })
  .refine(
    ({ allow, review, block }) => {
      const allowed = new Set(allow);
      const reviewed = new Set(review);
      return (
        !review?.some((label) => allowed.has(label)) &&
        !block?.some((label) => allowed.has(label) || reviewed.has(label))
      );
    },
    { message: "A choice label may belong to only one outcome." },
  );

export const gatePolicySchema = z.strictObject({
  min_confidence: gateProbabilitySchema.optional(),
  noul: z.record(z.string().min(1).max(MAX_NAME_LENGTH), noulGateRuleSchema).optional(),
  choice: z.record(z.string().min(1).max(MAX_NAME_LENGTH), choiceGateRuleSchema).optional(),
});

export type GatePolicy = z.infer<typeof gatePolicySchema>;

export const gateInputSchema = z
  .object({
    answers: z
      .record(z.string().min(1).max(MAX_NAME_LENGTH), jsonValueSchema)
      .refine((answers) => Object.keys(answers).length <= MAX_QUESTIONS, {
        message: `At most ${MAX_QUESTIONS} answers are allowed.`,
      }),
    policy: gatePolicySchema.optional(),
  })
  .refine(withinPayloadLimit, { message: "Gate payload is too large." });

export const gateOutputSchema = z.object({
  action: z.enum(["allow", "review", "block"]),
  reasons: z.array(z.string()),
});

export const answerLegendSchema = z.record(z.string(), z.string());

const answerMetadata = {
  confidence: gateProbabilitySchema.optional(),
  probabilities: z.record(z.string(), gateProbabilitySchema).optional(),
  legend: answerLegendSchema.optional(),
};

export const decisionAnswersSchema = z.record(
  z.string(),
  z.discriminatedUnion("type", [
    z
      .object({ type: z.literal("choice"), choice: z.string(), ...answerMetadata })
      .catchall(finiteJsonSchema),
    z
      .object({ type: z.literal("noul"), noul: gateProbabilitySchema, ...answerMetadata })
      .catchall(finiteJsonSchema),
    z
      .object({ type: z.literal("score"), score: z.number(), ...answerMetadata })
      .catchall(finiteJsonSchema),
  ]),
);

export const decisionOutputSchema = z.object({
  provider: z.string(),
  model: z.string().optional(),
  answers: decisionAnswersSchema,
  usage: z.json().optional(),
});

const batchItemSchema = z.discriminatedUnion("status", [
  z.strictObject({
    index: z
      .number()
      .int()
      .min(0)
      .max(MAX_BATCH_STATES - 1),
    status: z.literal("ok"),
    result: decisionOutputSchema,
  }),
  z.strictObject({
    index: z
      .number()
      .int()
      .min(0)
      .max(MAX_BATCH_STATES - 1),
    status: z.literal("error"),
    code: z.enum([...decisionErrorCodes, "internal"]),
  }),
]);

export const batchOutputSchema = z.object({
  results: z.union([z.array(decisionOutputSchema), z.array(batchItemSchema)]),
});

export const providersOutputSchema = z.object({
  default: z.string(),
  providers: z.array(
    z.object({
      id: z.string(),
      description: z.string(),
      ok: z.boolean(),
      detail: z.string().optional(),
      readiness: z.enum([
        "ready",
        "not_configured",
        "unreachable",
        "unauthenticated",
        "model_missing",
        "model_unsupported",
        "unknown",
      ]),
      questionTypes: z.array(z.enum(["choice", "noul", "score"])).optional(),
      models: z
        .array(
          z.object({
            name: z.string(),
            default: z.boolean(),
            status: z.enum(["ready", "missing", "unsupported", "unknown"]),
            locality: z.enum(["local", "non-local", "unknown"]),
            revision: z.string().optional(),
          }),
        )
        .optional(),
    }),
  ),
});
