import { readFileSync } from "node:fs";
import * as z from "zod/v4";
import { providerIds } from "../config.js";
import { decisionStopError } from "../concurrency.js";
import { routeDecision } from "../decision.js";
import { DecisionError, type DecisionErrorCode } from "../errors.js";
import { isProbability } from "../probability.js";
import type { ProviderRegistry } from "../providers/index.js";
import { decisionOutputSchema, jsonValueSchema, withinPayloadLimit } from "../schemas.js";
import type { TemplateRegistry } from "../templates/registry.js";
import { templateIdentitySchema, type TemplateIdentity } from "../templates/schema.js";
import type {
  DecisionAnswer,
  DecisionContext,
  DecisionProvider,
  DecisionQuestion,
  DecisionQuestions,
  DecisionResponse,
  JsonValue,
} from "../types.js";

const stageSchema = z.strictObject({
  provider: z.enum(providerIds),
  model: z.string().min(1).max(256),
  // The evaluated model revision, at least the 12-character Ollama ID prefix of its digest.
  revision: z.string().regex(/^[0-9a-f]{12,64}$/),
  // The smallest gap between the top two probabilities that this stage accepts.
  min_margin: z.number().min(0).max(1),
});

export const cascadeProfileSchema = templateIdentitySchema
  .extend({
    template: templateIdentitySchema,
    max_attempts: z.number().int().min(1),
    max_non_local_attempts: z.number().int().min(0),
    stages: z.array(stageSchema).min(2).max(4),
    calibration: z.strictObject({
      dataset: z.string().min(1).max(128),
      sha256: z.string().regex(/^[0-9a-f]{64}$/),
      recorded: z.iso.date(),
    }),
  })
  .refine(
    ({ max_attempts, stages }) =>
      max_attempts <= stages.length &&
      new Set(stages.map(({ provider, model }) => `${provider}:${model}`)).size === stages.length,
  );

export type CascadeProfile = z.infer<typeof cascadeProfileSchema>;

export const cascadeInputSchema = z
  .strictObject({
    cascade: templateIdentitySchema.describe("Exact ID and version of a trusted cascade profile."),
    state: jsonValueSchema.describe("State for the cascade profile's template."),
  })
  .refine(withinPayloadLimit, { message: "Request payload is too large." });

export const cascadeOutputSchema = z.object({
  cascade: templateIdentitySchema,
  template: templateIdentitySchema,
  status: z.enum(["accepted", "abstained"]),
  result: decisionOutputSchema.optional(),
  stages: z.array(
    z.object({
      provider: z.string(),
      model: z.string(),
      outcome: z.string(),
      margin: z.number().optional(),
    }),
  ),
});
export type ResolvedCascade = { definition: CascadeProfile; questions: DecisionQuestions };

export type CascadeStage = {
  provider: string;
  model: string;
  outcome:
    | "accepted"
    | "uncertain"
    | "uncalibrated"
    | "budget"
    | Exclude<DecisionErrorCode, "cancelled" | "configuration" | "invalid_request">;
  margin?: number;
};

export type CascadeOutcome = {
  status: "accepted" | "abstained";
  result?: DecisionResponse;
  stages: CascadeStage[];
};

const bundledFiles = [
  new URL("../../config/routing/engineering.task-route.cascade.v1.json", import.meta.url),
];

export function createCascadeRegistry(
  definitions: readonly unknown[],
  templates: TemplateRegistry,
  external: readonly unknown[] = [],
) {
  const entries = new Map<string, ResolvedCascade>();
  const externalKeys = new Set<string>();
  for (const [index, raw] of [...definitions, ...external].entries()) {
    const parsed = cascadeProfileSchema.safeParse(raw);
    if (!parsed.success) throw new DecisionError("configuration", "Invalid cascade profile.");
    const definition = parsed.data;
    const key = `${definition.id}@${definition.version}`;
    if (entries.has(key))
      throw new DecisionError("configuration", `Duplicate cascade profile ${key}.`);
    let questions: DecisionQuestions;
    try {
      ({ questions } = templates.get(definition.template));
    } catch {
      throw new DecisionError("configuration", `Cascade profile ${key} names an unknown template.`);
    }
    entries.set(key, { definition, questions });
    if (index >= definitions.length) externalKeys.add(key);
  }
  return {
    get({ id, version }: TemplateIdentity): ResolvedCascade {
      const entry = entries.get(`${id}@${version}`);
      if (!entry)
        throw new DecisionError("invalid_request", "Unknown cascade profile ID and version.");
      return structuredClone(entry);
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

export type CascadeRegistry = ReturnType<typeof createCascadeRegistry>;

export function loadCascadeRegistry(
  templates: TemplateRegistry,
  external: readonly unknown[] = [],
): CascadeRegistry {
  const definitions = bundledFiles.map((file) => {
    try {
      return JSON.parse(readFileSync(file, "utf8")) as unknown;
    } catch {
      throw new DecisionError("configuration", "Could not read a bundled cascade profile.");
    }
  });
  return createCascadeRegistry(definitions, templates, external);
}

function distributionMargin(
  probabilities: JsonValue | undefined,
  labels: string[],
  choice?: string,
) {
  if (typeof probabilities !== "object" || probabilities === null || Array.isArray(probabilities)) {
    return undefined;
  }
  const values: number[] = [];
  for (const label of labels) {
    const value = Object.hasOwn(probabilities, label) ? probabilities[label] : undefined;
    if (!isProbability(value)) return undefined;
    values.push(value);
  }
  values.sort((left, right) => right - left);
  if (choice !== undefined && (!labels.includes(choice) || probabilities[choice] !== values[0])) {
    return undefined;
  }
  return values[0] - values[1];
}

// The class margin is the gap between the two most likely answers. Without a complete
// probability distribution, the margin is unknown and the answer is never accepted.
function answerMargin(question: DecisionQuestion, answer: DecisionAnswer | undefined) {
  if (!answer || answer.type !== question.type) return undefined;
  if (answer.type === "noul")
    return isProbability(answer.noul) ? Math.abs(2 * answer.noul - 1) : undefined;
  const labels =
    question.type === "choice"
      ? Object.keys(question.criteria)
      : question.type === "score"
        ? question.criteria.map((_, level) => String(level))
        : [];
  return distributionMargin(
    answer.probabilities,
    labels,
    answer.type === "choice" ? answer.choice : undefined,
  );
}

function responseMargin(questions: DecisionQuestions, response: DecisionResponse) {
  let lowest = Infinity;
  for (const [name, question] of Object.entries(questions)) {
    const answer = Object.hasOwn(response.answers, name) ? response.answers[name] : undefined;
    const margin = answerMargin(question, answer);
    if (margin === undefined) return undefined;
    lowest = Math.min(lowest, margin);
  }
  return lowest;
}

// Thresholds apply only to the model revision that was evaluated.
async function revisionMatches(
  provider: DecisionProvider,
  model: string,
  revision: string,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  try {
    const status = await provider.available(signal, deadlineAt);
    const entry = status.models?.find((candidate) => candidate.name === model);
    return entry?.status === "ready" && entry.revision?.toLowerCase().startsWith(revision) === true;
  } catch {
    return false;
  }
}

export async function runCascade(
  cascade: ResolvedCascade,
  state: JsonValue,
  registry: ProviderRegistry,
  context: DecisionContext = {},
): Promise<CascadeOutcome> {
  const { definition, questions } = cascade;
  // Every stage must pass the provider, model and locality rules before any inference starts.
  for (const { provider, model } of definition.stages) {
    registry.getProvider(provider);
    registry.effectiveModel(provider, model);
    if (registry.localOnly && registry.locality(provider, model) !== "local") {
      throw new DecisionError(
        "configuration",
        "Local-only mode rejects a non-local cascade stage.",
      );
    }
  }

  const first = registry.getProvider(definition.stages[0].provider);
  const deadlineAt = Math.min(
    context.deadlineAt ?? Infinity,
    performance.now() + (first.timeoutMs ?? 30_000),
  );
  const { signal } = context;
  const stages: CascadeStage[] = [];
  let attempts = 0;
  let nonLocalAttempts = 0;

  for (const stage of definition.stages) {
    const stopped = decisionStopError({ signal, deadlineAt });
    if (stopped?.code === "cancelled") throw stopped;
    if (stopped) break;

    const target = { provider: stage.provider, model: stage.model };
    const nonLocal = registry.locality(stage.provider, stage.model) !== "local";
    if (
      attempts >= definition.max_attempts ||
      (nonLocal && nonLocalAttempts >= definition.max_non_local_attempts)
    ) {
      stages.push({ ...target, outcome: "budget" });
      continue;
    }
    const provider = registry.getProvider(stage.provider);
    const matches = await revisionMatches(
      provider,
      stage.model,
      stage.revision,
      signal,
      deadlineAt,
    );
    const stoppedAfterProbe = decisionStopError({ signal, deadlineAt });
    if (stoppedAfterProbe?.code === "cancelled") throw stoppedAfterProbe;
    if (stoppedAfterProbe) break;
    if (!matches) {
      stages.push({ ...target, outcome: "uncalibrated" });
      continue;
    }

    attempts++;
    if (nonLocal) nonLocalAttempts++;
    let response: DecisionResponse;
    try {
      ({ result: response } = await routeDecision(
        { ...target, state, questions, context: { signal, deadlineAt } },
        registry,
      ));
    } catch (error) {
      if (
        !(error instanceof DecisionError) ||
        error.code === "cancelled" ||
        error.code === "configuration" ||
        error.code === "invalid_request"
      ) {
        throw error;
      }
      stages.push({ ...target, outcome: error.code });
      if (error.code === "timeout") break;
      continue;
    }

    const margin = responseMargin(questions, response);
    const measured = margin === undefined ? {} : { margin };
    if (margin !== undefined && margin >= stage.min_margin) {
      stages.push({ ...target, outcome: "accepted", ...measured });
      return { status: "accepted", result: response, stages };
    }
    stages.push({ ...target, outcome: "uncertain", ...measured });
  }
  return { status: "abstained", stages };
}
