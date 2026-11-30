import * as z from "zod/v4";
import { decisionErrorCodes } from "./errors.js";
import { MAX_BATCH_CONCURRENCY, MAX_BATCH_STATES } from "./types.js";

const MAX_TEXT_LENGTH = 32_768;
const MAX_DESCRIPTION_LENGTH = 4_096;
const MAX_NAME_LENGTH = 128;
const MAX_RECORD_KEYS = 100;
const MAX_QUESTIONS = 50;
const MAX_PAYLOAD_BYTES = 1_048_576;

export const withinPayloadLimit = (value: unknown) => {
  const serialized = JSON.stringify(value);
  return serialized !== undefined && Buffer.byteLength(serialized) <= MAX_PAYLOAD_BYTES;
};

export const jsonValueSchema: z.ZodType<unknown> = z.lazy(() =>
  z.union([
    z.string().max(MAX_TEXT_LENGTH),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema).max(1_000),
    z
      .record(z.string().min(1).max(MAX_NAME_LENGTH), jsonValueSchema)
      .refine((value) => Object.keys(value).length <= MAX_RECORD_KEYS, {
        message: `JSON objects may contain at most ${MAX_RECORD_KEYS} keys.`,
      }),
  ]),
);

export const providerFields = {
  provider: z
    .string()
    .min(1)
    .max(MAX_NAME_LENGTH)
    .optional()
    .describe(
      "Decision provider, for example 'ollama' or 'typesafe'. Uses DECISION_PROVIDER when omitted.",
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

export const questionsSchema = z
  .record(z.string().min(1).max(MAX_NAME_LENGTH), questionSchema)
  .refine((questions) => Object.keys(questions).length > 0, {
    message: "At least one question is required.",
  })
  .refine((questions) => Object.keys(questions).length <= MAX_QUESTIONS, {
    message: `At most ${MAX_QUESTIONS} questions are allowed.`,
  });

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
    tool_input: jsonValueSchema,
    scope: z.enum(["consequential", "strict", "all"]).default("consequential"),
    output: z.enum(["result", "codex_pre_tool_use"]).default("result"),
  })
  .refine(withinPayloadLimit, { message: "Action policy payload is too large." });

const gateProbabilitySchema = z.number().min(0).max(1);

const noulGateRuleSchema = z
  .object({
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

const choiceGateRuleSchema = z
  .object({
    allow: gateChoiceLabelsSchema,
    review: gateChoiceLabelsSchema,
    block: gateChoiceLabelsSchema,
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

export const gatePolicySchema = z.object({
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

const answerMetadata = {
  confidence: gateProbabilitySchema.optional(),
  probabilities: z.record(z.string(), gateProbabilitySchema).optional(),
};

const decisionAnswersSchema = z.record(
  z.string(),
  z.discriminatedUnion("type", [
    z.looseObject({ type: z.literal("choice"), choice: z.string(), ...answerMetadata }),
    z.looseObject({ type: z.literal("noul"), noul: gateProbabilitySchema, ...answerMetadata }),
    z.looseObject({ type: z.literal("score"), score: z.number(), ...answerMetadata }),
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

const actionPolicyResultSchema = z.discriminatedUnion("status", [
  gateOutputSchema.extend({
    status: z.literal("evaluated"),
    evaluated: z.literal(true),
    provider: z.string(),
    model: z.string().optional(),
    answers: decisionAnswersSchema,
  }),
  z.discriminatedUnion("action", [
    gateOutputSchema.extend({
      status: z.literal("skipped"),
      action: z.literal("allow"),
      evaluated: z.literal(false),
      reasonCode: z.enum(["out_of_scope", "recursive_tool"]),
    }),
    gateOutputSchema.extend({
      status: z.literal("skipped"),
      action: z.literal("review"),
      evaluated: z.literal(false),
      reasonCode: z.literal("local_context_required"),
    }),
  ]),
  gateOutputSchema.extend({
    status: z.literal("failed"),
    evaluated: z.literal(false),
    reasonCode: z.enum([...decisionErrorCodes, "internal"]),
  }),
]);

const codexHookResultSchema = z.strictObject({
  hookSpecificOutput: z.union([
    z.strictObject({
      hookEventName: z.literal("PreToolUse"),
      permissionDecision: z.literal("deny"),
      permissionDecisionReason: z.string(),
    }),
    z.strictObject({
      hookEventName: z.literal("PreToolUse"),
      additionalContext: z.string(),
    }),
  ]),
});

export const actionPolicyOutputSchema = z
  .union([actionPolicyResultSchema, codexHookResultSchema, z.strictObject({})])
  .meta({ type: "object" });

export const providersOutputSchema = z.object({
  default: z.string(),
  providers: z.array(
    z.object({
      id: z.string(),
      description: z.string(),
      ok: z.boolean(),
      detail: z.string().optional(),
    }),
  ),
});
