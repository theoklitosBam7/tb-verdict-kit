import { decisionStopError, ProviderQueue } from "./concurrency.js";
import { DecisionError } from "./errors.js";
import { isProbability } from "./probability.js";
import { getProvider, getProviderRegistry, type ProviderRegistry } from "./providers/index.js";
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

export async function decide(
  request: DecisionRequest,
  registry = getProviderRegistry(),
): Promise<DecisionResponse> {
  const provider = getProvider(request.provider, registry);
  return runProvider(
    provider,
    request,
    withProviderDeadline(provider, request.context),
    (result) => result,
  );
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
    (rule) => rule.allow !== undefined || rule.review?.length || rule.block?.length,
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
      continue;
    }

    if (policy.noul?.[name] && !isProbability(answer.noul)) {
      promote("review", `${name}: required noul answer is missing or invalid`);
    }
    if (policy.choice?.[name] && typeof answer.choice !== "string") {
      promote("review", `${name}: required choice answer is missing`);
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
    if (noulPolicy && isProbability(answer.noul)) {
      if (noulPolicy.block_above !== undefined && answer.noul >= noulPolicy.block_above) {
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
    if (choicePolicy && typeof answer.choice === "string") {
      const choice = answer.choice;
      if (choicePolicy.block?.includes(choice))
        promote("block", `${name}: choice '${choice}' is blocked`);
      else if (choicePolicy.review?.includes(choice))
        promote("review", `${name}: choice '${choice}' requires review`);
      else if (!choicePolicy.allow?.includes(choice))
        promote("review", `${name}: choice '${choice}' is unknown to the policy`);
    }
  }

  return { action, reasons };
}
