import * as z from "zod/v4";
import { jsonValueSchema, questionsSchema, withinPayloadLimit } from "../src/schemas.js";
import { templateIdentitySchema } from "../src/templates/schema.js";

const datasetToken = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._@-]*$/);
const questionName = z.string().min(1).max(128);
const state = z.json().and(jsonValueSchema);
const decisionExpected = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("choice"),
    question: questionName,
    value: z.string().min(1).max(128),
  }),
  z.strictObject({ type: z.literal("noul"), question: questionName, value: z.boolean() }),
  z.strictObject({
    type: z.literal("score"),
    question: questionName,
    value: z.number().min(0).max(9),
  }),
]);

const record = z.strictObject({
  id: datasetToken,
  dataset_version: datasetToken,
  tags: z.array(datasetToken).max(32),
});

const decisionRecord = record.extend({ state, expected: decisionExpected });

const evaluationRecordSchema = z
  .union([
    decisionRecord.extend({ questions: questionsSchema }),
    decisionRecord.extend({ template: templateIdentitySchema }),
    record.extend({
      state: z.strictObject({ tool_name: z.string().min(1).max(256), tool_input: state }),
      profile: templateIdentitySchema,
      expected: z.strictObject({
        type: z.literal("action"),
        value: z.enum(["allow", "review", "block"]),
      }),
    }),
  ])
  .refine(withinPayloadLimit);

export type EvaluationRecord = z.infer<typeof evaluationRecordSchema>;

export function parseDataset(text: string) {
  const seen = new Set<string>();
  const records: Array<{ line: number; record: EvaluationRecord }> = [];
  let version: string | undefined;
  for (const [index, input] of text.split(/\r?\n/).entries()) {
    if (!input.trim()) continue;
    const line = index + 1;
    let raw: unknown;
    try {
      raw = JSON.parse(input);
    } catch {
      throw new Error(`Dataset line ${line} is not valid JSON.`);
    }
    const parsed = evaluationRecordSchema.safeParse(raw);
    if (!parsed.success) throw new Error(`Invalid evaluation record at dataset line ${line}.`);
    const record = parsed.data;
    version ??= record.dataset_version;
    if (record.dataset_version !== version)
      throw new Error(`Dataset version mismatch at line ${line}.`);
    if (seen.has(record.id)) throw new Error(`Duplicate record ID at dataset line ${line}.`);
    seen.add(record.id);
    records.push({ line, record });
  }
  if (!version) throw new Error("The evaluation dataset contains no records.");
  return { version, records };
}
