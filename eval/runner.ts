import { createHash } from "node:crypto";
import { evaluateActionPolicy } from "../src/action-policy.js";
import { decide } from "../src/decision.js";
import { DecisionError } from "../src/errors.js";
import { loadPolicyProfile, type ResolvedPolicyProfile } from "../src/policy/registry.js";
import { policyProfileSchema, type PolicyProfile } from "../src/policy/schema.js";
import { isProbability } from "../src/probability.js";
import type { ProviderRegistry } from "../src/providers/index.js";
import { runCascade, type ResolvedCascade } from "../src/routing/cascade.js";
import {
  checkPolicyConsensusProfile,
  evaluateConsensusActionPolicy,
  runConsensus,
  type ResolvedConsensus,
} from "../src/routing/consensus.js";
import { decideInputSchema, providerFields } from "../src/schemas.js";
import { loadTemplateRegistry } from "../src/templates/registry.js";
import type { DecisionAnswer, DecisionProvider, DecisionQuestions } from "../src/types.js";
import { evaluateMetrics, type MetricRow } from "./metrics.js";
import { parseDataset, type EvaluationRecord } from "./schema.js";

export type EvaluationOptions = {
  // A cascade or consensus profile chooses its own providers and models, so it replaces
  // provider and model.
  provider?: string;
  model?: string;
  cascade?: ResolvedCascade;
  consensus?: ResolvedConsensus;
  // Eval only: replaces the providers that each action record's policy profile allows.
  // The rules, scope, failure mode, and data mode stay as the bundled profile defines them.
  policyProviders?: string[];
  // Eval only: treats every action policy target as local, so a hosted provider gets the
  // whole action and can allow. Use it only with synthetic datasets.
  fullPolicyContext?: boolean;
  seed: number;
  limit?: number;
  revision?: string;
  device?: string;
  warmth?: "cold" | "warm";
};

type ActionRecord = Extract<EvaluationRecord, { profile: object }>;
type DecisionRecord = Exclude<EvaluationRecord, ActionRecord>;
type Prepared =
  | { kind: "action"; record: ActionRecord; profile: ResolvedPolicyProfile }
  | { kind: "decision"; record: DecisionRecord; questions: DecisionQuestions; classes: string[] };

function digest(value: string) {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function prepare(
  dataset: ReturnType<typeof parseDataset>,
  options: EvaluationOptions,
  policyProviders: PolicyProfile["providers"] | undefined,
) {
  const templates = loadTemplateRegistry(process.env.DECISION_TEMPLATE_DIR);
  const profiles = new Map<string, ResolvedPolicyProfile>();
  const prepared: Prepared[] = [];
  for (const { record, line } of dataset.records) {
    try {
      if ("profile" in record) {
        if (options.cascade) throw new Error("Cascades do not support action records.");
        const { id, version } = record.profile;
        const key = `${id}@${version}`;
        let profile = profiles.get(key);
        if (!profile) {
          profile = loadPolicyProfile(key, templates, process.env.DECISION_POLICY_DIR);
          if (policyProviders) profile.definition.providers = [...policyProviders];
          profiles.set(key, profile);
        }
        if (options.consensus) checkPolicyConsensusProfile(profile, options.consensus);
        prepared.push({ kind: "action", record, profile });
        continue;
      }

      const routedTemplate = (options.cascade ?? options.consensus)?.definition.template;
      if (
        routedTemplate &&
        !(
          "template" in record &&
          record.template.id === routedTemplate.id &&
          record.template.version === routedTemplate.version
        )
      ) {
        throw new Error("Routed benchmarks need records for the profile's template.");
      }
      if ("template" in record && !(await templates.validateState(record.template, record.state))) {
        throw new Error("Template state mismatch.");
      }
      const questions =
        "template" in record ? templates.get(record.template).questions : record.questions;
      if (
        !decideInputSchema.safeParse({
          state: record.state,
          questions,
          provider: options.provider,
          model: options.model,
        }).success
      ) {
        throw new Error("Expanded request is invalid.");
      }
      const expected = record.expected;
      const question = Object.hasOwn(questions, expected.question)
        ? questions[expected.question]
        : undefined;
      if (!question || expected.type !== question.type)
        throw new Error("Expected answer has no matching question.");
      let classes: string[] = [];
      if (expected.type === "choice" && question.type === "choice") {
        classes = Object.keys(question.criteria);
        if (!classes.includes(expected.value)) throw new Error("Unknown expected choice.");
      } else if (question.type === "noul") {
        classes = ["false", "true"];
      } else if (
        expected.type === "score" &&
        question.type === "score" &&
        expected.value > question.criteria.length - 1
      ) {
        throw new Error("Expected score is outside its rubric.");
      }
      prepared.push({ kind: "decision", record, questions, classes });
    } catch {
      throw new Error(`Invalid evaluation reference or expected value at dataset line ${line}.`);
    }
  }
  return prepared;
}

function choiceProbabilities(answer: DecisionAnswer) {
  const value = answer.probabilities;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const distribution: Array<[string, number]> = [];
  for (const [label, probability] of Object.entries(value)) {
    if (!isProbability(probability)) return undefined;
    distribution.push([label, probability]);
  }
  return Object.fromEntries(distribution);
}

type RoutingTally = {
  modelCalls: number;
  accepted: number;
  abstained: number;
  outcomes: Record<string, number>;
};

async function evaluateItem(
  item: Prepared,
  options: EvaluationOptions,
  registry: ProviderRegistry,
  now: () => number,
  tally: RoutingTally,
): Promise<MetricRow> {
  const kind = item.record.expected.type;
  const expected = String(item.record.expected.value);
  const start = now();
  try {
    if (item.kind === "action") {
      const { tool_name, tool_input } = item.record.state;
      const request = {
        toolName: tool_name,
        toolInput: tool_input,
        provider: options.provider,
        model: options.model,
      };
      let result;
      if (options.consensus) {
        result = await evaluateConsensusActionPolicy(
          request,
          registry,
          item.profile,
          options.consensus,
        );
        tally.outcomes[result.reasonCode] = (tally.outcomes[result.reasonCode] ?? 0) + 1;
      } else {
        result = await evaluateActionPolicy(request, registry, item.profile);
      }
      if (result.status !== "evaluated") {
        return {
          kind,
          expected,
          status: result.status === "skipped" ? "abstained" : "failed",
          code: result.reasonCode,
        };
      }
      return {
        status: "ok",
        kind,
        expected,
        predicted: result.action,
        classes: ["allow", "review", "block"],
        latencyMs: now() - start,
      };
    }

    let result;
    if (options.cascade) {
      const outcome = await runCascade(options.cascade, item.record.state, registry);
      if (!outcome.result) {
        tally.abstained++;
        return { status: "abstained", kind, expected, code: "cascade_abstained" };
      }
      tally.accepted++;
      result = outcome.result;
    } else if (options.consensus) {
      const outcome = await runConsensus(options.consensus, item.record.state, registry);
      tally.outcomes[outcome.status] = (tally.outcomes[outcome.status] ?? 0) + 1;
      if (!outcome.result) {
        return { status: "abstained", kind, expected, code: `consensus_${outcome.status}` };
      }
      result = outcome.result;
    } else {
      result = await decide(
        {
          provider: options.provider,
          model: options.model,
          state: item.record.state,
          questions: item.questions,
        },
        registry,
      );
    }
    const name = item.record.expected.question;
    const answer = Object.hasOwn(result.answers, name) ? result.answers[name] : undefined;
    if (!answer || answer.type !== kind)
      throw new DecisionError("invalid_response", "Invalid evaluation answer.");
    const predicted =
      answer.type === "choice"
        ? answer.choice
        : answer.type === "score"
          ? String(answer.score)
          : String(answer.noul >= 0.5);
    return {
      status: "ok",
      kind,
      expected,
      predicted,
      classes: item.classes,
      latencyMs: now() - start,
      ...(answer.type === "noul" ? { probability: answer.noul } : {}),
      ...(answer.type === "choice"
        ? {
            probabilities: choiceProbabilities(answer),
            confidence: isProbability(answer.confidence) ? answer.confidence : undefined,
          }
        : {}),
    };
  } catch (error) {
    return {
      status: "failed",
      kind,
      expected,
      code: error instanceof DecisionError ? error.code : "internal",
    };
  }
}

export async function runEvaluation(
  text: string,
  options: EvaluationOptions,
  registry: ProviderRegistry,
  now = () => performance.now(),
) {
  if (!Number.isSafeInteger(options.seed) || options.seed < 0)
    throw new Error("Invalid evaluation seed.");
  if (options.limit !== undefined && (!Number.isSafeInteger(options.limit) || options.limit < 1)) {
    throw new Error("Invalid evaluation limit.");
  }
  if (options.cascade && options.consensus) {
    throw new Error("Select a cascade or a consensus profile, not both.");
  }
  if (options.cascade || options.consensus) {
    if (options.provider !== undefined || options.model !== undefined) {
      throw new Error("A cascade or consensus benchmark takes no provider or model.");
    }
  } else if (
    !options.provider ||
    !options.model ||
    !providerFields.provider.safeParse(options.provider).success ||
    !providerFields.model.safeParse(options.model).success
  )
    throw new Error("An explicit provider and model are required.");
  let policyProviders: PolicyProfile["providers"] | undefined;
  if (options.policyProviders) {
    if (options.cascade || options.consensus) {
      throw new Error("A policy provider override needs an explicit provider and model.");
    }
    const parsed = policyProfileSchema.shape.providers.safeParse(options.policyProviders);
    if (!parsed.success || new Set(parsed.data).size !== parsed.data.length) {
      throw new Error("Invalid policy provider override.");
    }
    policyProviders = parsed.data;
  }
  if (options.fullPolicyContext && !policyProviders) {
    throw new Error("Full policy context needs a policy provider override.");
  }
  const dataset = parseDataset(text);
  const items = await prepare(dataset, options, policyProviders);
  const ranked = items
    .map((item) => ({
      item,
      rank: digest(`${options.seed}:${item.record.id}`),
    }))
    .sort((a, b) => a.rank.localeCompare(b.rank));
  const sampled = ranked.slice(0, options.limit ?? ranked.length);
  const rows: MetricRow[] = [];
  const tally: RoutingTally = { modelCalls: 0, accepted: 0, abstained: 0, outcomes: {} };
  const tracked = new WeakMap<DecisionProvider, DecisionProvider>();
  const evaluationRegistry = {
    ...registry,
    getProvider(id?: string) {
      const provider = registry.getProvider(id);
      let wrapper = tracked.get(provider);
      if (!wrapper) {
        wrapper = {
          id: provider.id,
          description: provider.description,
          timeoutMs: provider.timeoutMs,
          available: provider.available.bind(provider),
          decide(request) {
            tally.modelCalls++;
            return provider.decide(request);
          },
        };
        tracked.set(provider, wrapper);
      }
      return wrapper;
    },
    ...(options.fullPolicyContext && {
      resolveActionPolicyTarget: (id?: string, model?: string) => ({
        ...registry.resolveActionPolicyTarget(id, model),
        locality: "local" as const,
      }),
    }),
  };
  for (const { item } of sampled) {
    const row = await evaluateItem(item, options, evaluationRegistry, now, tally);
    rows.push("template" in item.record ? { ...row, template: item.record.template } : row);
  }
  const cascade = options.cascade?.definition;
  const consensus = options.consensus?.definition;
  return {
    reportVersion: 1,
    dataset: { version: dataset.version, sha256: digest(text), records: items.length },
    sampling: { seed: options.seed, limit: options.limit ?? null, sampleCount: rows.length },
    provider: options.provider ?? null,
    model: { id: options.model ?? null, revision: options.revision ?? null },
    policyProviders: policyProviders ?? null,
    fullPolicyContext: options.fullPolicyContext === true,
    cascade: cascade
      ? {
          id: cascade.id,
          version: cascade.version,
          modelCalls: tally.modelCalls,
          accepted: tally.accepted,
          abstained: tally.abstained,
        }
      : null,
    consensus: consensus
      ? {
          id: consensus.id,
          version: consensus.version,
          modelCalls: tally.modelCalls,
          outcomes: tally.outcomes,
        }
      : null,
    runtime: { node: process.version, platform: process.platform, architecture: process.arch },
    device: options.device ?? null,
    warmth: options.warmth ?? "unknown",
    providerCost: null,
    metrics: evaluateMetrics(rows),
    items: rows.map((row, index) => {
      const item = sampled[index].item;
      const identity = { id: item.record.id, kind: row.kind, expected: row.expected };
      const source =
        item.kind === "action"
          ? { profile: item.record.profile }
          : "template" in item.record
            ? { template: item.record.template }
            : {};
      return row.status === "ok"
        ? {
            ...identity,
            ...source,
            status: row.status,
            predicted: row.predicted,
            latencyMs: row.latencyMs,
          }
        : { ...identity, ...source, status: row.status, code: row.code };
    }),
  };
}
