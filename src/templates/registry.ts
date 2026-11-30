import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fromJsonSchema } from "@modelcontextprotocol/server";
import { DecisionError } from "../errors.js";
import {
  templateDefinitionSchema,
  type TemplateDefinition,
  type TemplateIdentity,
} from "./schema.js";

function templateKey({ id, version }: TemplateIdentity): string {
  return `${id}@${version}`;
}

export function createTemplateRegistry(definitions: readonly unknown[]) {
  const entries = new Map<
    string,
    {
      definition: TemplateDefinition;
      stateValidator?: ReturnType<typeof fromJsonSchema>;
    }
  >();

  for (const candidate of definitions) {
    const parsed = templateDefinitionSchema.safeParse(candidate);
    if (!parsed.success) {
      const path = parsed.error.issues[0]?.path.join(".") || "definition";
      throw new DecisionError("configuration", `Invalid decision template at ${path}.`);
    }
    const definition = parsed.data;
    const key = templateKey(definition);
    if (entries.has(key)) {
      throw new DecisionError("configuration", `Duplicate decision template ${key}.`);
    }
    try {
      const stateValidator = definition.state_schema && fromJsonSchema(definition.state_schema);
      entries.set(key, { definition, stateValidator });
    } catch {
      throw new DecisionError(
        "configuration",
        `Invalid state schema for decision template ${key}.`,
      );
    }
  }

  function lookup(identity: TemplateIdentity) {
    const entry = entries.get(templateKey(identity));
    if (!entry)
      throw new DecisionError("invalid_request", "Unknown decision template ID and version.");
    return entry;
  }

  return {
    get(identity: TemplateIdentity): TemplateDefinition {
      return structuredClone(lookup(identity).definition);
    },
    list() {
      return Array.from(entries.values(), ({ definition: { id, version, description } }) => ({
        id,
        version,
        description,
        uri: `decision-template://registry/${id}/${version}`,
      })).sort((left, right) => left.id.localeCompare(right.id) || left.version - right.version);
    },
    async validateState(identity: TemplateIdentity, state: unknown): Promise<boolean> {
      const { stateValidator } = lookup(identity);
      if (!stateValidator) return true;
      const result = await stateValidator["~standard"].validate(state);
      return !result.issues;
    },
  };
}

export type TemplateRegistry = ReturnType<typeof createTemplateRegistry>;

const MAX_TEMPLATE_BYTES = 131_072;
const MAX_TEMPLATE_FILES = 64;

const bundledFiles = [
  new URL("../../templates/engineering.action-risk.v1.json", import.meta.url),
  new URL("../../templates/engineering.compatibility.v1.json", import.meta.url),
  new URL("../../templates/engineering.pr-risk.v1.json", import.meta.url),
  new URL("../../templates/engineering.security-sensitivity.v1.json", import.meta.url),
  new URL("../../templates/engineering.task-route.v1.json", import.meta.url),
  new URL("../../templates/engineering.test-depth.v1.json", import.meta.url),
];

function readJsonTemplate(file: URL | string): unknown {
  try {
    const stats = statSync(file);
    if (stats.isFile() && stats.size <= MAX_TEMPLATE_BYTES) {
      const bytes = readFileSync(file);
      if (bytes.byteLength <= MAX_TEMPLATE_BYTES) {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
      }
    }
  } catch {
    // Keep file contents and system paths out of startup diagnostics.
  }
  throw new DecisionError("configuration", "Could not read a template as JSON of at most 128 KiB.");
}

export function loadTemplateRegistry(directory?: string): TemplateRegistry {
  const files: Array<URL | string> = [...bundledFiles];
  if (directory) {
    let localFiles: string[];
    try {
      localFiles = readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
        .map((entry) => join(directory, entry.name));
    } catch {
      throw new DecisionError("configuration", "Could not read DECISION_TEMPLATE_DIR.");
    }
    if (files.length + localFiles.length > MAX_TEMPLATE_FILES) {
      throw new DecisionError("configuration", "At most 64 template files may be loaded.");
    }
    files.push(...localFiles);
  }
  return createTemplateRegistry(files.map(readJsonTemplate));
}
