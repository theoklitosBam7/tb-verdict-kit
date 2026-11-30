import { lstatSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { DecisionError } from "./errors.js";

const providerIds = ["ollama", "typesafe"] as const;
const MAX_TIMEOUT_MS = 2_147_483_647;

export type ActionPolicyFailureMode = "native" | "review" | "block";

export type ProviderId = (typeof providerIds)[number];

export type ModelConfig = Readonly<{
  defaultModel: string;
  allowedModels?: readonly string[];
}>;

export type OllamaConfig = ModelConfig &
  Readonly<{
    baseUrl: string;
    loopback: boolean;
    localOnly: boolean;
    timeoutMs: number;
    keepAlive?: string;
  }>;

export type TypeSafeConfig =
  | Readonly<{ status: "inactive" | "invalid"; detail: string }>
  | (ModelConfig & Readonly<{ status: "configured"; apiKey: string; timeoutMs: number }>);

export type CacheConfig = Readonly<{ ttlMs: number; maxEntries: number; maxBytes: number }>;

// Model revisions are unknown until provider discovery reports them, so entries stay short-lived.
const MAX_CACHE_TTL_MS = 300_000;

export type RouteTarget = Readonly<{ provider: ProviderId; model: string }>;

export type RoutingConfig = Readonly<{
  retryAttempts: number;
  retryBilled: boolean;
  fallback: readonly RouteTarget[];
}>;

export type ProviderConfig = Readonly<{
  cache: CacheConfig;
  routing: RoutingConfig;
  actionPolicyTimeoutMs: number;
  actionPolicyFailureMode: ActionPolicyFailureMode;
  actionPolicyScope: "consequential" | "strict";
  defaultProvider: ProviderId;
  allowedProviders: readonly ProviderId[];
  ollama: OllamaConfig;
  typesafe: TypeSafeConfig;
}>;

function parseProviderId(value: string, setting: string): ProviderId {
  const provider = providerIds.find((id) => id === value);
  if (!provider)
    throw new DecisionError("configuration", `${setting} must name a supported provider.`);
  return provider;
}

function parseList(value: string): readonly string[] {
  return Object.freeze(
    value
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean),
  );
}

function validateModelName(value: string, setting: string): string {
  if (value.length > 256 || !value.trim() || value !== value.trim() || /\p{Cc}/u.test(value)) {
    throw new DecisionError(
      "configuration",
      `${setting} must be a nonblank model name of at most 256 characters without surrounding whitespace or control characters.`,
    );
  }
  return value;
}

function parseBoolean(value: string | undefined, name: string): boolean {
  if (value === undefined || value === "false") return false;
  if (value === "true") return true;
  throw new DecisionError("configuration", `${name} must be true or false.`);
}

function parseTimeout(value: string | undefined, fallback: number, name: string): number {
  const timeout = Number(value ?? fallback);
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MS) {
    throw new DecisionError(
      "configuration",
      `${name} must be an integer between 1 and ${MAX_TIMEOUT_MS}.`,
    );
  }
  return timeout;
}

function readOllama(env: NodeJS.ProcessEnv, localOnly: boolean): OllamaConfig {
  let url: URL;
  try {
    url = new URL(env.OLLAMA_BASE_URL ?? "http://127.0.0.1:11434");
  } catch {
    throw new DecisionError(
      "configuration",
      "OLLAMA_BASE_URL must be an absolute HTTP or HTTPS URL.",
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new DecisionError(
      "configuration",
      "OLLAMA_BASE_URL must be an absolute HTTP or HTTPS URL.",
    );
  }
  if (url.username || url.password || /[?#]/.test(url.href)) {
    throw new DecisionError(
      "configuration",
      "OLLAMA_BASE_URL must omit credentials, queries and fragments.",
    );
  }
  const host = url.hostname;
  const loopback =
    host === "localhost" || host === "[::1]" || (isIP(host) === 4 && host.startsWith("127."));
  const insecureHttp = parseBoolean(env.OLLAMA_ALLOW_INSECURE_HTTP, "OLLAMA_ALLOW_INSECURE_HTTP");
  if (url.protocol === "http:" && !loopback && !insecureHttp) {
    throw new DecisionError(
      "configuration",
      "Non-loopback Ollama endpoints require HTTPS or OLLAMA_ALLOW_INSECURE_HTTP=true.",
    );
  }
  return Object.freeze({
    baseUrl: url.href.replace(/\/+$/, ""),
    loopback,
    localOnly,
    defaultModel: validateModelName(env.OLLAMA_DECISION_MODEL ?? "nimble", "OLLAMA_DECISION_MODEL"),
    allowedModels:
      env.OLLAMA_ALLOWED_MODELS === undefined ? undefined : parseList(env.OLLAMA_ALLOWED_MODELS),
    timeoutMs: parseTimeout(env.OLLAMA_TIMEOUT_MS, 120_000, "OLLAMA_TIMEOUT_MS"),
    keepAlive: env.OLLAMA_KEEP_ALIVE,
  });
}

function readTypeSafe(env: NodeJS.ProcessEnv, allowed: boolean): TypeSafeConfig {
  const apiKey = env.TYPESAFE_API_KEY?.trim();
  if (!apiKey) {
    return Object.freeze({ status: "inactive", detail: "TYPESAFE_API_KEY is not configured." });
  }
  try {
    if (!/^[!-~]+$/.test(apiKey)) {
      throw new DecisionError("configuration", "TYPESAFE_API_KEY must be a single ASCII token.");
    }
    return Object.freeze({
      status: "configured",
      apiKey,
      timeoutMs: parseTimeout(env.TYPESAFE_TIMEOUT_MS, 30_000, "TYPESAFE_TIMEOUT_MS"),
      defaultModel: validateModelName(
        env.TYPESAFE_DECISION_MODEL ?? "jev-latest",
        "TYPESAFE_DECISION_MODEL",
      ),
      allowedModels:
        env.TYPESAFE_ALLOWED_MODELS === undefined
          ? undefined
          : parseList(env.TYPESAFE_ALLOWED_MODELS),
    });
  } catch (error) {
    if (allowed) throw error;
    return Object.freeze({
      status: "invalid",
      detail: "TypeSafe configuration is invalid.",
    });
  }
}

function parseBoundedInteger(
  value: string | undefined,
  fallback: number,
  minimum: number,
  maximum: number,
  name: string,
): number {
  const parsed = Number(value ?? fallback);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new DecisionError(
      "configuration",
      `${name} must be an integer between ${minimum} and ${maximum}.`,
    );
  }
  return parsed;
}

export function readCacheConfig(env: NodeJS.ProcessEnv): CacheConfig {
  return Object.freeze({
    ttlMs: parseBoundedInteger(
      env.DECISION_CACHE_TTL_MS,
      0,
      0,
      MAX_CACHE_TTL_MS,
      "DECISION_CACHE_TTL_MS",
    ),
    maxEntries: parseBoundedInteger(
      env.DECISION_CACHE_MAX_ENTRIES,
      256,
      1,
      10_000,
      "DECISION_CACHE_MAX_ENTRIES",
    ),
    maxBytes: 8 * 1_048_576,
  });
}

export type TelemetryConfig = Readonly<{ file?: string; maxBytes: number; maxFiles: number }>;

// Telemetry is off unless an operator names an absolute audit file.
export function readTelemetryConfig(env: NodeJS.ProcessEnv): TelemetryConfig {
  const file = env.DECISION_TELEMETRY_FILE;
  if (file !== undefined && !isAbsolute(file)) {
    throw new DecisionError("configuration", "DECISION_TELEMETRY_FILE must be an absolute path.");
  }
  if (file !== undefined) {
    try {
      if (lstatSync(file, { throwIfNoEntry: false })?.isFile() === false) throw new Error();
    } catch {
      throw new DecisionError(
        "configuration",
        "DECISION_TELEMETRY_FILE must name a regular file or a new file.",
      );
    }
  }
  return Object.freeze({
    file,
    maxBytes: parseBoundedInteger(
      env.DECISION_TELEMETRY_MAX_BYTES,
      10 * 1_048_576,
      65_536,
      1_073_741_824,
      "DECISION_TELEMETRY_MAX_BYTES",
    ),
    maxFiles: parseBoundedInteger(
      env.DECISION_TELEMETRY_MAX_FILES,
      3,
      1,
      20,
      "DECISION_TELEMETRY_MAX_FILES",
    ),
  });
}

function readRouting(
  env: NodeJS.ProcessEnv,
  allowedProviders: readonly ProviderId[],
  ollama: OllamaConfig,
  typesafe: TypeSafeConfig,
): RoutingConfig {
  const allowRemote = parseBoolean(
    env.DECISION_FALLBACK_ALLOW_REMOTE,
    "DECISION_FALLBACK_ALLOW_REMOTE",
  );
  const fallback: RouteTarget[] = [];
  for (const entry of parseList(env.DECISION_FALLBACK ?? "")) {
    // Provider IDs contain no colon, while Ollama model names usually do.
    const separator = entry.indexOf(":");
    const model = entry.slice(separator + 1);
    if (separator < 1 || !model) {
      throw new DecisionError(
        "configuration",
        "DECISION_FALLBACK entries must have the form provider:model.",
      );
    }
    const provider = parseProviderId(entry.slice(0, separator), "DECISION_FALLBACK");
    if (!allowedProviders.includes(provider)) {
      throw new DecisionError(
        "configuration",
        "DECISION_FALLBACK must name providers in DECISION_ALLOWED_PROVIDERS.",
      );
    }
    let locality: ReturnType<typeof classifyOllamaLocality> = "non-local";
    if (provider === "ollama") {
      resolveModel(ollama, model, "OLLAMA_ALLOWED_MODELS");
      locality = classifyOllamaLocality(ollama, model);
    } else {
      if (typesafe.status !== "configured")
        throw new DecisionError("configuration", typesafe.detail);
      resolveModel(typesafe, model, "TYPESAFE_ALLOWED_MODELS");
    }
    if (locality !== "local" && (ollama.localOnly || !allowRemote)) {
      throw new DecisionError(
        "configuration",
        "A DECISION_FALLBACK target that is not an approved local model requires DECISION_FALLBACK_ALLOW_REMOTE=true and is not allowed in local-only mode.",
      );
    }
    if (fallback.some((target) => target.provider === provider && target.model === model)) {
      throw new DecisionError("configuration", "DECISION_FALLBACK contains a duplicate target.");
    }
    fallback.push(Object.freeze({ provider, model }));
  }
  if (fallback.length > 4) {
    throw new DecisionError("configuration", "DECISION_FALLBACK accepts at most 4 targets.");
  }
  return Object.freeze({
    retryAttempts: parseBoundedInteger(
      env.DECISION_RETRY_ATTEMPTS,
      0,
      0,
      3,
      "DECISION_RETRY_ATTEMPTS",
    ),
    retryBilled: parseBoolean(env.DECISION_RETRY_BILLED, "DECISION_RETRY_BILLED"),
    fallback: Object.freeze(fallback),
  });
}

export function readActionPolicyFailureMode(env: NodeJS.ProcessEnv): ActionPolicyFailureMode {
  const mode = env.DECISION_ACTION_POLICY_FAILURE_MODE ?? "native";
  if (mode === "native" || mode === "review" || mode === "block") return mode;
  throw new DecisionError(
    "configuration",
    "DECISION_ACTION_POLICY_FAILURE_MODE must be native, review, or block.",
  );
}

export function readActionPolicyScope(env: NodeJS.ProcessEnv): ProviderConfig["actionPolicyScope"] {
  const scope = env.DECISION_ACTION_POLICY_SCOPE ?? "consequential";
  if (scope === "consequential" || scope === "strict") return scope;
  throw new DecisionError(
    "configuration",
    "DECISION_ACTION_POLICY_SCOPE must be consequential or strict.",
  );
}

export function readProviderConfig(env: NodeJS.ProcessEnv): ProviderConfig {
  const defaultProvider = parseProviderId(env.DECISION_PROVIDER ?? "ollama", "DECISION_PROVIDER");
  const configured = env.DECISION_ALLOWED_PROVIDERS;
  const allowedProviders = Object.freeze(
    configured !== undefined
      ? parseList(configured).map((id) => parseProviderId(id, "DECISION_ALLOWED_PROVIDERS"))
      : [defaultProvider],
  );
  if (!allowedProviders.includes(defaultProvider)) {
    throw new DecisionError(
      "configuration",
      "DECISION_ALLOWED_PROVIDERS must include DECISION_PROVIDER.",
    );
  }
  const localOnly = parseBoolean(env.DECISION_LOCAL_ONLY, "DECISION_LOCAL_ONLY");
  if (localOnly && defaultProvider === "typesafe") {
    throw new DecisionError(
      "configuration",
      "Local-only mode requires Ollama as the default provider.",
    );
  }
  const typesafe: TypeSafeConfig = localOnly
    ? Object.freeze({
        status: "inactive",
        detail: "Local-only mode does not allow the hosted TypeSafe provider.",
      })
    : readTypeSafe(env, allowedProviders.includes("typesafe"));
  if (defaultProvider === "typesafe" && typesafe.status !== "configured") {
    throw new DecisionError("configuration", typesafe.detail);
  }
  const ollama = readOllama(env, localOnly);
  return Object.freeze({
    cache: readCacheConfig(env),
    routing: readRouting(env, allowedProviders, ollama, typesafe),
    defaultProvider,
    allowedProviders,
    actionPolicyFailureMode: readActionPolicyFailureMode(env),
    actionPolicyScope: readActionPolicyScope(env),
    actionPolicyTimeoutMs: parseTimeout(
      env.DECISION_ACTION_POLICY_TIMEOUT_MS,
      25_000,
      "DECISION_ACTION_POLICY_TIMEOUT_MS",
    ),
    ollama,
    typesafe,
  });
}

export function resolveModel(
  config: ModelConfig,
  requested: string | undefined,
  allowlistSetting: string,
): string {
  const model = validateModelName(requested ?? config.defaultModel, "The model");
  if (config.allowedModels && !config.allowedModels.includes(model)) {
    throw new DecisionError(
      "configuration",
      `The model is not allowed. Check ${allowlistSetting}.`,
    );
  }
  return model;
}

export function classifyOllamaLocality(
  config: OllamaConfig,
  model: string,
): "local" | "non-local" | "unknown" {
  const modelName = model.split("/").at(-1) ?? model;
  if (!config.loopback || /[:-]cloud(?:$|[-:@])/i.test(modelName)) return "non-local";
  if (config.allowedModels?.includes(model)) return "local";
  return "unknown";
}
