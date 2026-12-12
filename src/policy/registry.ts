import { readFileSync } from "node:fs";
import { DecisionError } from "../errors.js";
import { readProfileDirectory } from "../profile-directory.js";
import { loadTemplateRegistry, type TemplateRegistry } from "../templates/registry.js";
import type { DecisionQuestions } from "../types.js";
import { policyProfileSchema, type PolicyProfile } from "./schema.js";

const DEFAULT_PROFILE = "engineering-default@1";

function invalidReference(profile: string) {
  return new DecisionError(
    "configuration",
    `Invalid rule or template reference in policy profile ${profile}.`,
  );
}

function validateRules(profile: PolicyProfile, key: string, questions: DecisionQuestions) {
  const { rules, required_answers: required } = profile;
  const choiceRules = Object.entries(rules.choice ?? {});
  const noulRules = Object.entries(rules.noul ?? {});
  if (!choiceRules.length && !noulRules.length && rules.min_confidence === undefined) {
    throw invalidReference(key);
  }
  if (required.some((name) => !Object.hasOwn(questions, name))) throw invalidReference(key);

  for (const [name, rule] of choiceRules) {
    const question = Object.hasOwn(questions, name) ? questions[name] : undefined;
    const labels = [...(rule.allow ?? []), ...(rule.review ?? []), ...(rule.block ?? [])];
    if (
      !required.includes(name) ||
      question?.type !== "choice" ||
      labels.length === 0 ||
      labels.some((label) => !Object.hasOwn(question.criteria, label))
    ) {
      throw invalidReference(key);
    }
  }
  for (const [name, rule] of noulRules) {
    if (
      !required.includes(name) ||
      questions[name]?.type !== "noul" ||
      (rule.review_above === undefined && rule.block_above === undefined)
    ) {
      throw invalidReference(key);
    }
  }
}

export function createPolicyRegistry(
  definitions: readonly unknown[],
  templates: TemplateRegistry,
  external: readonly unknown[] = [],
) {
  const entries = new Map<string, { definition: PolicyProfile; questions: DecisionQuestions }>();
  const externalKeys = new Set<string>();
  for (const [index, raw] of [...definitions, ...external].entries()) {
    const parsed = policyProfileSchema.safeParse(raw);
    if (!parsed.success)
      throw new DecisionError("configuration", "Invalid policy profile definition.");
    const definition = parsed.data;
    const key = `${definition.id}@${definition.version}`;
    if (entries.has(key))
      throw new DecisionError("configuration", `Duplicate policy profile ${key}.`);
    let questions: DecisionQuestions;
    try {
      ({ questions } = templates.get(definition.template));
    } catch {
      throw invalidReference(key);
    }
    validateRules(definition, key, questions);
    entries.set(key, { definition, questions });
    if (index >= definitions.length) externalKeys.add(key);
  }

  return {
    get(selection = DEFAULT_PROFILE) {
      const entry = entries.get(selection);
      if (!entry) {
        throw new DecisionError(
          "configuration",
          "DECISION_POLICY_PROFILE must name an installed profile and version.",
        );
      }
      const copy = structuredClone(entry);
      return {
        ...copy,
        validateState: (state: unknown) => templates.validateState(copy.definition.template, state),
      };
    },
    list() {
      return Array.from(entries, ([key, { definition }]) => ({
        id: definition.id,
        version: definition.version,
        template: definition.template,
        source: externalKeys.has(key) ? ("external" as const) : ("bundled" as const),
      })).sort((left, right) => left.id.localeCompare(right.id) || left.version - right.version);
    },
  };
}

export type PolicyRegistry = ReturnType<typeof createPolicyRegistry>;

export type ResolvedPolicyProfile = ReturnType<ReturnType<typeof createPolicyRegistry>["get"]>;

const bundled = [
  new URL("../../policies/engineering-default.v1.json", import.meta.url),
  new URL("../../policies/engineering-strict.v1.json", import.meta.url),
];

export function loadPolicyRegistry(
  templates = loadTemplateRegistry(),
  directory?: string,
): PolicyRegistry {
  const profiles = bundled.map((file): unknown => {
    try {
      return JSON.parse(readFileSync(file, "utf8"));
    } catch {
      throw new DecisionError("configuration", "Could not load a bundled policy profile.");
    }
  });
  const external = readProfileDirectory("DECISION_POLICY_DIR", directory);
  return createPolicyRegistry(profiles, templates, external);
}

export function loadPolicyProfile(
  selection?: string,
  templates = loadTemplateRegistry(),
  directory?: string,
): ResolvedPolicyProfile {
  return loadPolicyRegistry(templates, directory).get(selection);
}

let processProfile: ResolvedPolicyProfile | undefined;

export function getPolicyProfile(): ResolvedPolicyProfile {
  processProfile ??= loadPolicyProfile(
    process.env.DECISION_POLICY_PROFILE,
    loadTemplateRegistry(process.env.DECISION_TEMPLATE_DIR),
    process.env.DECISION_POLICY_DIR,
  );
  return processProfile;
}
