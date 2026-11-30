import { addAbortListener } from "node:events";
import { DecisionError, type DecisionErrorCode } from "./errors.js";
import type { DecisionContext, JsonValue } from "./types.js";

const DEFAULT_MAX_BODY_BYTES = 1_048_576;

export class DecisionProviderError extends DecisionError {
  constructor(
    code: DecisionErrorCode,
    message: string,
    public readonly provider: string,
    public readonly status?: number,
    public readonly retryAfterMs?: number,
  ) {
    super(code, message);
    this.name = "DecisionProviderError";
  }
}

// Retry-After is either delay seconds or an HTTP date.
function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) return undefined;
  if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1_000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

async function readLimitedText(
  provider: string,
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  if (!response.body) return "";

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const cancel = () => void reader.cancel().catch(() => undefined);
  const abortListener = addAbortListener(signal, cancel);
  let completed = false;
  let total = 0;
  let text = "";

  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) {
        completed = true;
        return text + decoder.decode();
      }
      total += value.byteLength;
      if (total > maxBytes) {
        throw new DecisionProviderError(
          "invalid_response",
          `${provider} response exceeded ${maxBytes} bytes.`,
          provider,
          response.status,
        );
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    abortListener[Symbol.dispose]();
    if (!completed) cancel();
    reader.releaseLock();
  }
}

type RequestOptions = {
  context?: DecisionContext;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
};

export function postJson(
  provider: string,
  url: string,
  payload: unknown,
  options: RequestOptions = {},
): Promise<JsonValue> {
  return requestJson(provider, url, { method: "POST", payload }, options);
}

export function getJson(
  provider: string,
  url: string,
  options: Omit<RequestOptions, "maxRequestBytes"> = {},
): Promise<JsonValue> {
  return requestJson(provider, url, { method: "GET" }, options);
}

async function requestJson(
  provider: string,
  url: string,
  request: { method: "GET" } | { method: "POST"; payload: unknown },
  options: RequestOptions,
): Promise<JsonValue> {
  const controller = new AbortController();
  const { signal } = controller;
  const callerSignal = options.context?.signal;
  const deadlineAt = Math.min(
    performance.now() + (options.timeoutMs ?? 30_000),
    options.context?.deadlineAt ?? Infinity,
  );
  const maxRequestBytes = options.maxRequestBytes ?? DEFAULT_MAX_BODY_BYTES;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_BODY_BYTES;
  const onCancel = () =>
    controller.abort(
      new DecisionProviderError("cancelled", `${provider} request was cancelled.`, provider),
    );
  const onTimeout = () =>
    controller.abort(
      new DecisionProviderError("timeout", `${provider} request timed out.`, provider),
    );

  if (callerSignal?.aborted) onCancel();
  signal.throwIfAborted();
  const remainingMs = deadlineAt - performance.now();
  if (!(remainingMs > 0)) onTimeout();
  signal.throwIfAborted();
  const abortListener = callerSignal && addAbortListener(callerSignal, onCancel);
  const timer = setTimeout(onTimeout, Math.ceil(remainingMs));
  const checkDeadline = () => {
    if (!signal.aborted && performance.now() >= deadlineAt) onTimeout();
    signal.throwIfAborted();
  };

  try {
    let body: string | undefined;
    try {
      body = request.method === "POST" ? JSON.stringify(request.payload) : undefined;
    } catch {
      // The diagnostic below stays independent of the payload.
    }
    if (request.method === "POST" && body === undefined) {
      throw new DecisionProviderError(
        "invalid_request",
        `${provider} request could not be serialized as JSON.`,
        provider,
      );
    }
    if (body !== undefined && Buffer.byteLength(body) > maxRequestBytes) {
      throw new DecisionProviderError(
        "invalid_request",
        `${provider} request exceeded ${maxRequestBytes} bytes.`,
        provider,
      );
    }

    checkDeadline();
    const response = await fetch(url, {
      method: request.method,
      headers: {
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        Accept: "application/json",
        ...options.headers,
      },
      body,
      signal,
      redirect: "error",
    });

    if (signal.aborted || performance.now() >= deadlineAt || !response.ok) {
      void response.body?.cancel().catch(() => undefined);
      checkDeadline();
      throw new DecisionProviderError(
        "http",
        `${provider} request failed with HTTP ${response.status}.`,
        provider,
        response.status,
        parseRetryAfter(response.headers.get("retry-after")),
      );
    }
    const raw = await readLimitedText(provider, response, maxResponseBytes, signal);
    checkDeadline();

    let result: JsonValue;
    try {
      result = JSON.parse(raw);
    } catch {
      throw new DecisionProviderError(
        "invalid_response",
        `${provider} returned a non-JSON response.`,
        provider,
        response.status,
      );
    }
    checkDeadline();
    return result;
  } catch (error) {
    checkDeadline();
    if (error instanceof DecisionError) throw error;
    throw new DecisionProviderError(
      "transport",
      `${provider} request failed before a valid response was received.`,
      provider,
    );
  } finally {
    clearTimeout(timer);
    abortListener?.[Symbol.dispose]();
  }
}
