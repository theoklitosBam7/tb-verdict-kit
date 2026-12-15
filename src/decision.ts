import { decisionStopError, ProviderQueue } from "./concurrency.js";
import { DecisionError } from "./errors.js";
import { distributionMargin, isProbability, sumsToOne } from "./probability.js";
import { getProvider, getProviderRegistry, type ProviderRegistry } from "./providers/index.js";
import { isTransient, retryDelayMs, sleep } from "./routing/retry.js";
import { canServe, planTargets, type RouteAttempt } from "./routing/router.js";
import { gatePolicySchema, type GatePolicy } from "./schemas.js";
import {
  MAX_BATCH_CONCURRENCY,
  MAX_BATCH_STATES,
  type BatchFailureMode,
  type BatchItem,
  type DecisionContext,
  type DecisionProvider,
  type DecisionRequest,
  type DecisionResponse,
  type JsonValue,
} from "./types.js";

const providerQueues = new WeakMap<DecisionProvider, ProviderQueue>();

function withProviderDeadline(
  provider: DecisionProvider,
  context?: DecisionContext,
): DecisionContext {
  return {
    signal: context?.signal,
    deadlineAt: Math.min(
      context?.deadlineAt ?? Infinity,
      performance.now() + (provider.timeoutMs ?? 30_000),
    ),
  };
}

function runProvider<T>(
  provider: DecisionProvider,
  request: DecisionRequest,
  context: DecisionContext,
  finish: (result: DecisionResponse) => T,
  onFailure?: (error: unknown) => void,
): Promise<T> {
  let queue = providerQueues.get(provider);
  if (!queue) {
    queue = new ProviderQueue(8, 32);
    providerQueues.set(provider, queue);
  }
  return queue.run(
    context,
    async (signal) => {
      const result = await provider.decide({ ...request, context: { ...context, signal } });
      signal.throwIfAborted();
      return finish(result);
    },
    onFailure,
  );
}

export type RouteDependencies = {
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  random: () => number;
};

const routeDependencies: RouteDependencies = { sleep, random: Math.random };
const failedRoutes = new WeakMap<Error, RouteAttempt[]>();

export function failedRouteAttempts(error: unknown) {
  return error instanceof Error ? failedRoutes.get(error) : undefined;
}

export async function routeDecision(
  request: DecisionRequest,
  registry = getProviderRegistry(),
  deps = routeDependencies,
): Promise<{ result: DecisionResponse; attempts: RouteAttempt[] }> {
  const targets = planTargets(registry, request.provider, request.model);
  const signal = request.context?.signal;
  // Every attempt, backoff and fallback shares the primary provider's request deadline.
  const { deadlineAt = Infinity } = withProviderDeadline(
    getProvider(targets[0].provider, registry),
    request.context,
  );
  const { retryAttempts, retryBilled } = registry.routing;
  const attempts: RouteAttempt[] = [];
  const record = (attempt: RouteAttempt) => {
    attempts.push(attempt);
    request.context?.onRouteAttempt?.(attempt);
  };
  let lastError: unknown;

  try {
    for (const [index, target] of targets.entries()) {
      const provider = getProvider(target.provider, registry);
      if (index > 0) {
        const stopped = decisionStopError({ signal, deadlineAt });
        if (stopped) throw stopped;
        const available = await canServe(provider, target.model, signal, deadlineAt);
        const stoppedAfterProbe = decisionStopError({ signal, deadlineAt });
        if (stoppedAfterProbe) throw stoppedAfterProbe;
        if (!available) continue;
      }
      // A retry to a hosted or unverified target can be billed again, so it needs an opt-in.
      const retries =
        retryBilled || registry.locality(target.provider, target.model) === "local"
          ? retryAttempts
          : 0;
      for (let retry = 0; ; retry++) {
        const context = {
          signal,
          deadlineAt: Math.min(deadlineAt, performance.now() + (provider.timeoutMs ?? 30_000)),
        };
        try {
          const result = await runProvider(
            provider,
            { ...request, provider: target.provider, model: target.model },
            context,
            (response) => response,
          );
          record({ ...target, outcome: "ok" });
          return { result, attempts };
        } catch (error) {
          record({
            ...target,
            outcome: error instanceof DecisionError ? error.code : "internal",
          });
          lastError = error;
          if (!isTransient(error)) throw error;
          if (retry >= retries) break;
          const delay = retryDelayMs(retry, error, deps.random);
          if (delay === undefined || performance.now() + delay >= deadlineAt) break;
          await deps.sleep(delay, signal);
        }
      }
    }
    throw lastError;
  } catch (error) {
    if (error instanceof Error && attempts.length > 0) failedRoutes.set(error, attempts);
    throw error;
  }
}

export async function decide(
  request: DecisionRequest,
  registry = getProviderRegistry(),
): Promise<DecisionResponse> {
  return (await routeDecision(request, registry)).result;
}

const MAX_BATCH_ITEM_BYTES = 1_048_576;
const MAX_BATCH_RESULT_BYTES = 4 * MAX_BATCH_ITEM_BYTES;

type BatchRequest = Omit<DecisionRequest, "state">;
type BatchCompletion =
  | { status: "ok"; result: DecisionResponse; bytes: number }
  | { status: "error"; code: Extract<BatchItem, { status: "error" }>["code"] };

function batchErrorCode(error: unknown) {
  return error instanceof DecisionError ? error.code : "internal";
}

function batchResultBytes(result: DecisionResponse): number {
  try {
    return Buffer.byteLength(JSON.stringify(result));
  } catch {
    throw new DecisionError("invalid_response", "Decision result could not be serialized.");
  }
}

export function batchDecide(
  states: JsonValue[],
  request: BatchRequest,
  concurrency?: number,
  registry?: ProviderRegistry,
  mode?: "fail_fast",
): Promise<DecisionResponse[]>;
export function batchDecide(
  states: JsonValue[],
  request: BatchRequest,
  concurrency: number,
  registry: ProviderRegistry,
  mode: "partial",
): Promise<BatchItem[]>;
export function batchDecide(
  states: JsonValue[],
  request: BatchRequest,
  concurrency: number,
  registry: ProviderRegistry,
  mode: BatchFailureMode,
): Promise<DecisionResponse[] | BatchItem[]>;
export async function batchDecide(
  states: JsonValue[],
  request: BatchRequest,
  concurrency = 4,
  registry?: ProviderRegistry,
  mode: BatchFailureMode = "fail_fast",
): Promise<DecisionResponse[] | BatchItem[]> {
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_BATCH_CONCURRENCY) {
    throw new DecisionError(
      "invalid_request",
      "Batch concurrency must be an integer between 1 and 8.",
    );
  }
  if (states.length > MAX_BATCH_STATES) {
    throw new DecisionError("invalid_request", "A batch can contain at most 20 states.");
  }
  if (!states.length) return [];

  const partial = mode === "partial";
  let provider: DecisionProvider;
  try {
    provider = getProvider(request.provider, registry);
  } catch (error) {
    if (!partial) throw error;
    return states.map((_, index): BatchItem => ({
      index,
      status: "error",
      code: batchErrorCode(error),
    }));
  }

  const cancelBatch = new AbortController();
  const signal = request.context?.signal
    ? AbortSignal.any([request.context.signal, cancelBatch.signal])
    : cancelBatch.signal;
  const context = withProviderDeadline(provider, { ...request.context, signal });
  const completions: Array<BatchCompletion | undefined> = Array.from({ length: states.length });
  let next = 0;
  let bytesUsed = 0;

  let firstFailure: { error: unknown } | undefined;
  function stopBatch(error: unknown) {
    if (!firstFailure) {
      firstFailure = { error };
      cancelBatch.abort();
    }
    return firstFailure.error;
  }

  function accept(result: DecisionResponse): BatchCompletion {
    const bytes = batchResultBytes(result);
    if (bytes > MAX_BATCH_ITEM_BYTES || (!partial && bytesUsed + bytes > MAX_BATCH_RESULT_BYTES)) {
      throw new DecisionError(
        "output_limit",
        "Decision batch output limit exceeded (output_limit).",
      );
    }
    if (!partial) bytesUsed += bytes;
    return { status: "ok", result, bytes };
  }

  async function worker() {
    while (next < states.length && !decisionStopError(context)) {
      const index = next++;
      try {
        completions[index] = await runProvider(
          provider,
          { ...request, state: states[index] },
          context,
          accept,
          partial ? undefined : stopBatch,
        );
      } catch (error) {
        if (!partial) throw stopBatch(error);
        completions[index] = { status: "error", code: batchErrorCode(error) };
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, states.length) }, worker));
  const stopped = decisionStopError(context);
  if (!partial) {
    if (stopped) throw stopped;
    return Array.from(completions, (item) => {
      if (item?.status !== "ok") throw new Error("Batch item is missing its result.");
      return item.result;
    });
  }

  return Array.from(completions, (item, index): BatchItem => {
    if (!item) return { index, status: "error", code: stopped?.code ?? "internal" };
    if (item.status === "error") return { index, ...item };
    if (bytesUsed + item.bytes > MAX_BATCH_RESULT_BYTES) {
      return { index, status: "error", code: "output_limit" };
    }
    bytesUsed += item.bytes;
    return { index, status: "ok", result: item.result };
  });
}

type Answer = Record<string, JsonValue>;
type GateAction = "allow" | "review" | "block";

// A rule with only min_margin checks the margin and accepts any label. Empty review and block
// lists add no label rule, as in the check for effective rules.
function hasLabelRules(rule: { allow?: string[]; review?: string[]; block?: string[] }) {
  return rule.allow !== undefined || !!rule.review?.length || !!rule.block?.length;
}

// The gate does not know the question's labels, so a distribution counts as complete when it
// has at least two labels and sums to 1 within rounding tolerance.
function choiceMargin(probabilities: JsonValue | undefined, choice: string) {
  if (typeof probabilities !== "object" || probabilities === null || Array.isArray(probabilities)) {
    return undefined;
  }
  const labels = Object.keys(probabilities);
  const values = Object.values(probabilities);
  if (labels.length < 2 || !values.every(isProbability) || !sumsToOne(values)) return undefined;
  return distributionMargin(probabilities, labels, choice);
}

export function gate(
  answers: Answer,
  inputPolicy: GatePolicy = {},
): { action: GateAction; reasons: string[] } {
  const parsedPolicy = gatePolicySchema.safeParse(inputPolicy);
  if (!parsedPolicy.success) {
    return { action: "review", reasons: ["Policy is invalid"] };
  }

  const policy = parsedPolicy.data;
  const hasNoulRule = Object.values(policy.noul ?? {}).some(
    (rule) => rule.block_above !== undefined || rule.review_above !== undefined,
  );
  const hasChoiceRule = Object.values(policy.choice ?? {}).some(
    (rule) =>
      rule.allow !== undefined ||
      rule.review?.length ||
      rule.block?.length ||
      rule.min_margin !== undefined,
  );
  if (policy.min_confidence === undefined && !hasNoulRule && !hasChoiceRule) {
    return { action: "review", reasons: ["Policy has no effective rules"] };
  }

  const reasons: string[] = [];
  let action: GateAction = "allow";

  const promote = (target: "review" | "block", reason: string) => {
    if (target === "block" || action === "allow") action = target;
    reasons.push(reason);
  };

  if (policy.min_confidence !== undefined && Object.keys(answers).length === 0) {
    promote("review", "Policy requires confidence but no answers were supplied");
  }

  const policyNames = new Set([
    ...Object.keys(policy.noul ?? {}),
    ...Object.keys(policy.choice ?? {}),
  ]);

  for (const name of policyNames) {
    const answer = answers[name];
    if (typeof answer !== "object" || answer === null || Array.isArray(answer)) {
      if (policy.noul?.[name]) {
        promote("review", `${name}: required noul answer is missing or invalid`);
      } else {
        promote("review", `${name}: required choice answer is missing`);
      }
    }
  }

  for (const [name, answer] of Object.entries(answers)) {
    if (typeof answer !== "object" || answer === null || Array.isArray(answer)) {
      if (policy.min_confidence !== undefined) {
        promote("review", `${name}: confidence is missing or invalid`);
      }
      continue;
    }

    if (policy.min_confidence !== undefined) {
      if (!isProbability(answer.confidence)) {
        promote("review", `${name}: confidence is missing or invalid`);
      } else if (answer.confidence < policy.min_confidence) {
        promote(
          "review",
          `${name}: confidence ${answer.confidence} is below ${policy.min_confidence}`,
        );
      }
    }

    const noulPolicy = policy.noul?.[name];
    if (noulPolicy) {
      if ((answer.type !== undefined && answer.type !== "noul") || !isProbability(answer.noul)) {
        promote("review", `${name}: required noul answer is missing or invalid`);
      } else if (noulPolicy.block_above !== undefined && answer.noul >= noulPolicy.block_above) {
        promote(
          "block",
          `${name}: noul ${answer.noul} >= block threshold ${noulPolicy.block_above}`,
        );
      } else if (noulPolicy.review_above !== undefined && answer.noul >= noulPolicy.review_above) {
        promote(
          "review",
          `${name}: noul ${answer.noul} >= review threshold ${noulPolicy.review_above}`,
        );
      }
    }

    const choicePolicy = policy.choice?.[name];
    if (choicePolicy) {
      if (
        (answer.type !== undefined && answer.type !== "choice") ||
        typeof answer.choice !== "string"
      ) {
        promote("review", `${name}: required choice answer is missing or invalid`);
        continue;
      }
      const choice = answer.choice;
      if (choicePolicy.block?.includes(choice))
        promote("block", `${name}: choice '${choice}' is blocked`);
      else if (choicePolicy.review?.includes(choice))
        promote("review", `${name}: choice '${choice}' requires review`);
      else if (hasLabelRules(choicePolicy) && !choicePolicy.allow?.includes(choice))
        promote("review", `${name}: choice '${choice}' is unknown to the policy`);

      if (choicePolicy.min_margin !== undefined) {
        const margin = choiceMargin(answer.probabilities, choice);
        if (margin === undefined) {
          promote(
            "review",
            `${name}: probabilities are missing, incomplete, or do not favor the choice`,
          );
        } else if (margin < choicePolicy.min_margin) {
          promote("review", `${name}: margin ${margin} is below ${choicePolicy.min_margin}`);
        }
      }
    }
  }

  return { action, reasons };
}
