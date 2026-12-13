import * as z from "zod/v4";
import { actionPolicyOutputSchema, policyProfileSchema } from "./policy/schema.js";
import {
  cascadeInputSchema,
  cascadeOutputSchema,
  cascadeProfileSchema,
} from "./routing/cascade.js";
import {
  consensusInputSchema,
  consensusOutputSchema,
  consensusProfileSchema,
} from "./routing/consensus.js";
import {
  actionPolicyInputSchema,
  batchInputSchema,
  batchOutputSchema,
  booleanInputSchema,
  classifyInputSchema,
  decideInputSchema,
  decisionOutputSchema,
  gateInputSchema,
  gateOutputSchema,
  providersOutputSchema,
  scoreInputSchema,
} from "./schemas.js";
import {
  profileListOutputSchema,
  templateDefinitionSchema,
  templateListOutputSchema,
  templateRunInputSchema,
  templateRunOutputSchema,
  templateValidateInputSchema,
  templateValidateOutputSchema,
} from "./templates/schema.js";

// A request is what a command reads, a result is what it writes, and a definition is a
// template or profile file that an operator writes.
export type SchemaKind = "request" | "result" | "definition";

export type CatalogEntry = {
  // Stable and versioned: an incompatible change gets a new version, as other versioned data.
  id: string;
  title: string;
  kind: SchemaKind;
  runtime: z.ZodType;
};

const request = (command: string, runtime: z.ZodType): CatalogEntry => ({
  id: `${command}.request.v1`,
  title: `verdict ${command} request`,
  kind: "request",
  runtime,
});
const result = (command: string, runtime: z.ZodType): CatalogEntry => ({
  id: `${command}.result.v1`,
  title: `verdict ${command} result`,
  kind: "result",
  runtime,
});
const definition = (name: string, title: string, runtime: z.ZodType): CatalogEntry => ({
  id: `${name}.definition.v1`,
  title,
  kind: "definition",
  runtime,
});

// The public contracts, in help order. Each command's request and result match the MCP tool
// of the same name.
export const schemaCatalog: readonly CatalogEntry[] = [
  request("decide", decideInputSchema),
  result("decide", decisionOutputSchema),
  request("classify", classifyInputSchema),
  result("classify", decisionOutputSchema),
  request("boolean", booleanInputSchema),
  result("boolean", decisionOutputSchema),
  request("score", scoreInputSchema),
  result("score", decisionOutputSchema),
  request("batch", batchInputSchema),
  result("batch", batchOutputSchema),
  request("gate", gateInputSchema),
  result("gate", gateOutputSchema),
  request("run", templateRunInputSchema),
  result("run", templateRunOutputSchema),
  request("validate", templateValidateInputSchema),
  result("validate", templateValidateOutputSchema),
  request("cascade", cascadeInputSchema),
  result("cascade", cascadeOutputSchema),
  request("consensus", consensusInputSchema),
  result("consensus", consensusOutputSchema),
  request("action-policy", actionPolicyInputSchema),
  result("action-policy", actionPolicyOutputSchema),
  result("providers", providersOutputSchema),
  result("templates", templateListOutputSchema),
  result("profiles", profileListOutputSchema),
  definition("template", "Decision template file", templateDefinitionSchema),
  definition("policy-profile", "Action policy profile file", policyProfileSchema),
  definition("cascade-profile", "Cascade routing profile file", cascadeProfileSchema),
  definition("consensus-profile", "Consensus routing profile file", consensusProfileSchema),
];

// Converts an entry to JSON Schema 2020-12. The output side of a pipe has the full structure:
// the input side of a JSON value is z.unknown() with a custom depth check, which converts to
// an empty schema. Two changes keep the schema as lenient as the runtime: a field with a
// default stays optional, and an object that is not strict allows unknown keys, which the
// runtime removes.
export function jsonSchemaFor(entry: CatalogEntry): Record<string, unknown> {
  const schema = z.toJSONSchema(entry.runtime, {
    io: "output",
    unrepresentable: "throw",
    override: ({ zodSchema, jsonSchema }) => {
      const def = zodSchema._zod.def;
      if (def.type !== "object") return;
      if (def.catchall === undefined) delete jsonSchema.additionalProperties;
      if (jsonSchema.required) {
        jsonSchema.required = jsonSchema.required.filter(
          (key) => def.shape[key]?._zod.def.type !== "default",
        );
      }
    },
  });
  const { $schema, ...rest } = schema;
  return { $schema, $id: `urn:verdict-kit:schema:${entry.id}`, title: entry.title, ...rest };
}
