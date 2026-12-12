import * as z from "zod/v4";
import {
  decisionOutputSchema,
  jsonValueSchema,
  providerFields,
  questionsSchema,
  withinPayloadLimit,
} from "../schemas.js";

export const templateIdentitySchema = z.strictObject({
  id: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)*$/),
  version: z.number().int().min(1),
});

type StateSchema =
  | { type: "string"; minLength?: number; maxLength?: number }
  | { type: "number" | "integer" | "boolean" | "null" }
  | { type: "array"; items: StateSchema; maxItems?: number }
  | {
      type: "object";
      properties: Record<string, StateSchema>;
      required?: string[];
      additionalProperties?: boolean;
    };

const propertyName = z.string().min(1).max(128);
const stateSchema: z.ZodType<StateSchema> = z.lazy(() =>
  z.discriminatedUnion("type", [
    z
      .strictObject({
        type: z.literal("string"),
        minLength: z.number().int().min(0).max(32_768).optional(),
        maxLength: z.number().int().min(0).max(32_768).optional(),
      })
      .refine(({ minLength = 0, maxLength = Infinity }) => minLength <= maxLength),
    z.strictObject({ type: z.enum(["number", "integer", "boolean", "null"]) }),
    z.strictObject({
      type: z.literal("array"),
      items: stateSchema,
      maxItems: z.number().int().min(0).max(1_000).optional(),
    }),
    z
      .strictObject({
        type: z.literal("object"),
        properties: z.record(propertyName, stateSchema),
        required: z.array(propertyName).max(100).optional(),
        additionalProperties: z.boolean().optional(),
      })
      .refine(
        ({ properties, required = [] }) =>
          Object.keys(properties).length <= 100 &&
          new Set(required).size === required.length &&
          required.every((key) => Object.hasOwn(properties, key)),
      ),
  ]),
);

export const templateDefinitionSchema = templateIdentitySchema.extend({
  description: z.string().min(1).max(4_096),
  state_schema: stateSchema.optional(),
  questions: questionsSchema,
  metadata: z.record(propertyName, z.json()).optional(),
});

export type TemplateIdentity = z.infer<typeof templateIdentitySchema>;
export type TemplateDefinition = z.infer<typeof templateDefinitionSchema>;

const templateStateInput = z.strictObject({
  template: templateIdentitySchema,
  state: jsonValueSchema,
});

export const templateValidateInputSchema = templateStateInput.refine(withinPayloadLimit, {
  message: "Request payload is too large.",
});

export const templateRunInputSchema = templateStateInput
  .extend(providerFields)
  .refine(withinPayloadLimit, {
    message: "Request payload is too large.",
  });

export const templateValidateOutputSchema = z
  .union([
    z.object({ template: templateIdentitySchema, valid: z.literal(true) }),
    z.object({ template: templateIdentitySchema, valid: z.literal(false), message: z.string() }),
  ])
  .meta({ type: "object" });

export const templateRunOutputSchema = z.object({
  template: templateIdentitySchema,
  result: decisionOutputSchema,
});

const installedProfileSchema = templateIdentitySchema.extend({
  template: templateIdentitySchema,
  source: z.enum(["bundled", "external"]),
});

export const profileListOutputSchema = z.object({
  policies: z.array(installedProfileSchema),
  cascades: z.array(installedProfileSchema),
  consensuses: z.array(installedProfileSchema),
});

export const templateListOutputSchema = z.object({
  templates: z.array(
    templateIdentitySchema.extend({
      description: z.string(),
      uri: z.string(),
    }),
  ),
});
