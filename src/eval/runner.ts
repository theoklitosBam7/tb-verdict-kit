import { createHash } from "node:crypto";
import { evaluateActionPolicy } from "../action-policy.js";
import { decide } from "../decision.js";
import { DecisionError } from "../errors.js";
import { loadPolicyProfile, type ResolvedPolicyProfile } from "../policy/registry.js";
import { policyProfileSchema, type PolicyProfile } from "../policy/schema.js";
import { isProbability } from "../probability.js";
import type { ProviderRegistry } from "../providers/index.js";
import { runCascade, type ResolvedCascade } from "../routing/cascade.js";
import {
  checkPolicyConsensusProfile,
  evaluateConsensusActionPolicy,
  runConsensus,
  type ResolvedConsensus,
} from "../routing/consensus.js";
import { decideInputSchema, providerFields } from "../schemas.js";
import { loadTemplateRegistry } from "../templates/registry.js";
import type { TemplateIdentity } from "../templates/schema.js";
import type { DecisionAnswer, DecisionProvider, DecisionQuestions } from "../types.js";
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
  // The text of the criteria file that the run is for. The report records only its hash.
  criteria?: string;
  // The repository revision that the eval CLI ran from, when Git can report it.
  source?: { commit: string | null; dirty: boolean | null };
  // Runs the same sample this many times to show run-to-run variability.
  repeat?: number;
  // Who approved a run on a held-out split, when, and why. A held-out split needs it.
  heldoutApproval?: string;
  // Cancels the provider calls and stops the run before it returns a report.
  signal?: AbortSignal;
};

const MAX_APPROVAL_LENGTH = 500;

// A held-out split is for one final comparison, so every run on it needs a recorded approval.
function checkHeldoutApproval(datasetVersion: string, approval: string | undefined) {
  if (!/\.holdout@\d+$/.test(datasetVersion)) return null;
  const text = approval?.trim() ?? "";
  if (text.length === 0 || text.length > MAX_APPROVAL_LENGTH) {
    throw new Error(
      `${datasetVersion} is a held-out split. Record the maintainer's approval with ` +
        `--heldout-approval "<who, date, reason>" (at most ${MAX_APPROVAL_LENGTH} characters).`,
    );
  }
  return text;
}

export const MAX_REPEAT = 20;

// The gate metrics of one run of a repeated evaluation.
function runSummary(rows: readonly MetricRow[]) {
  const metrics = evaluateMetrics(rows);
  return {
    counts: metrics.counts,
    accuracy: metrics.accuracy,
    effectiveAccuracy: metrics.effectiveAccuracy,
    effectiveFalseAllow: metrics.effectiveFalseAllow,
    prRiskMae: metrics.prRiskMae,
    latencyMs: metrics.latencyMs,
  };
}

function repeatSummary(runs: readonly MetricRow[][]) {
  if (runs.length < 2) return null;
  const summaries = runs.map(runSummary);
  const range = (metric: "effectiveAccuracy" | "effectiveFalseAllow" | "prRiskMae") => {
    const values = summaries.flatMap((summary) =>
      summary[metric].value === null ? [] : [summary[metric].value],
    );
    return values.length ? { min: Math.min(...values), max: Math.max(...values) } : null;
  };
  return {
    count: runs.length,
    runs: summaries,
    range: {
      effectiveAccuracy: range("effectiveAccuracy"),
      effectiveFalseAllow: range("effectiveFalseAllow"),
      prRiskMae: range("prRiskMae"),
    },
  };
}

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
  retries: number;
  // Provider and model of each call for the current item. A repeated target is a retry.
  itemTargets: string[];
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
  const repeat = options.repeat ?? 1;
  if (!Number.isSafeInteger(repeat) || repeat < 1 || repeat > MAX_REPEAT) {
    throw new Error(`Invalid evaluation repeat count. Use 1 to ${MAX_REPEAT}.`);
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
  const heldoutApproval = checkHeldoutApproval(dataset.version, options.heldoutApproval);
  const items = await prepare(dataset, options, policyProviders);
  const ranked = items
    .map((item) => ({
      item,
      rank: digest(`${options.seed}:${item.record.id}`),
    }))
    .sort((a, b) => a.rank.localeCompare(b.rank));
  const sampled = ranked.slice(0, options.limit ?? ranked.length);
  const rows: MetricRow[] = [];
  const tally: RoutingTally = {
    modelCalls: 0,
    retries: 0,
    itemTargets: [],
    accepted: 0,
    abstained: 0,
    outcomes: {},
  };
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
            tally.itemTargets.push(`${provider.id}\u0000${request.model ?? ""}`);
            const { signal } = options;
            if (signal === undefined) return provider.decide(request);
            const own = request.context?.signal;
            return provider.decide({
              ...request,
              context: {
                ...request.context,
                signal: own ? AbortSignal.any([own, signal]) : signal,
              },
            });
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
  const started = now();
  const runs: MetricRow[][] = [];
  for (let run = 0; run < repeat; run++) {
    const runRows = run === 0 ? rows : [];
    for (const { item } of sampled) {
      tally.itemTargets = [];
      const row = await evaluateItem(item, options, evaluationRegistry, now, tally);
      // A cancelled provider call fails its item, so the run stops here instead.
      if (options.signal?.aborted) throw new DecisionError("cancelled", "Evaluation cancelled.");
      tally.retries += tally.itemTargets.length - new Set(tally.itemTargets).size;
      runRows.push("template" in item.record ? { ...row, template: item.record.template } : row);
    }
    runs.push(runRows);
  }
  const elapsedMs = now() - started;
  const cascade = options.cascade?.definition;
  const consensus = options.consensus?.definition;
  const templates = new Map<string, TemplateIdentity>();
  const profiles = new Map<string, TemplateIdentity>();
  for (const { item } of sampled) {
    if (item.kind === "action") {
      const { id, version } = item.record.profile;
      profiles.set(`${id}@${version}`, { id, version });
    } else if ("template" in item.record) {
      const { id, version } = item.record.template;
      templates.set(`${id}@${version}`, { id, version });
    }
  }
  const sortedIdentities = (found: Map<string, TemplateIdentity>) =>
    Array.from(found.entries())
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([, identity]) => identity);
  return {
    reportVersion: 2,
    dataset: { version: dataset.version, sha256: digest(text), records: items.length },
    heldoutApproval,
    criteria: options.criteria === undefined ? null : { sha256: digest(options.criteria) },
    source: options.source ?? { commit: null, dirty: null },
    templates: sortedIdentities(templates),
    profiles: sortedIdentities(profiles),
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
    calls: { provider: tally.modelCalls, retries: tally.retries },
    // The runner evaluates one item at a time and cannot see a provider's own queue.
    timing: {
      elapsedMs,
      itemsPerSecond: elapsedMs > 0 ? (rows.length * repeat) / (elapsedMs / 1000) : null,
      queueMs: null,
    },
    metrics: evaluateMetrics(rows),
    repeats: repeatSummary(runs),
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

export type EvaluationReport = Awaited<ReturnType<typeof runEvaluation>>;
