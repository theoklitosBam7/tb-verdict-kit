import { lstatSync } from "node:fs";
import { isIP } from "node:net";
import { isAbsolute } from "node:path";
import { DecisionError } from "./errors.js";

export const providerIds = ["ollama", "typesafe", "opencode-go"] as const;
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

// Settings for a hosted System One provider, such as TypeSafe or OpenCode Go.
export type HostedConfig =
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
  typesafe: HostedConfig;
  opencodeGo: HostedConfig;
}>;

export function isProviderId(value: string): value is ProviderId {
  return providerIds.some((id) => id === value);
}

function parseProviderId(value: string, setting: string): ProviderId {
  if (!isProviderId(value))
    throw new DecisionError("configuration", `${setting} must name a supported provider.`);
  return value;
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

// The Ollama defaults, which `verdict init` also writes into its example.
export const ollamaDefaultBaseUrl = "http://127.0.0.1:11434";
export const ollamaDefaultModel = "d3:4b";

function readOllama(env: NodeJS.ProcessEnv, localOnly: boolean): OllamaConfig {
  let url: URL;
  try {
    url = new URL(env.OLLAMA_BASE_URL ?? ollamaDefaultBaseUrl);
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
    defaultModel: validateModelName(
      env.OLLAMA_DECISION_MODEL ?? ollamaDefaultModel,
      "OLLAMA_DECISION_MODEL",
    ),
    allowedModels:
      env.OLLAMA_ALLOWED_MODELS === undefined ? undefined : parseList(env.OLLAMA_ALLOWED_MODELS),
    timeoutMs: parseTimeout(env.OLLAMA_TIMEOUT_MS, 120_000, "OLLAMA_TIMEOUT_MS"),
    keepAlive: env.OLLAMA_KEEP_ALIVE,
  });
}

type HostedSpec = Readonly<{ id: ProviderId; prefix: string; label: string; defaultModel: string }>;

export const hostedSpecs = [
  { id: "typesafe", prefix: "TYPESAFE", label: "TypeSafe", defaultModel: "jev-latest" },
  { id: "opencode-go", prefix: "OPENCODE_GO", label: "OpenCode Go", defaultModel: "jev-1.14" },
] as const satisfies readonly HostedSpec[];

// The allowlist setting that names the approved models of each provider.
export function allowlistSetting(provider: string): string {
  const spec = hostedSpecs.find(({ id }) => id === provider);
  return spec ? `${spec.prefix}_ALLOWED_MODELS` : "OLLAMA_ALLOWED_MODELS";
}

function readHosted(env: NodeJS.ProcessEnv, spec: HostedSpec, allowed: boolean): HostedConfig {
  const { prefix, label } = spec;
  const apiKey = env[`${prefix}_API_KEY`]?.trim();
  if (!apiKey) {
    return Object.freeze({ status: "inactive", detail: `${prefix}_API_KEY is not configured.` });
  }
  try {
    if (!/^[!-~]+$/.test(apiKey)) {
      throw new DecisionError("configuration", `${prefix}_API_KEY must be a single ASCII token.`);
    }
    const allowedModels = env[`${prefix}_ALLOWED_MODELS`];
    return Object.freeze({
      status: "configured",
      apiKey,
      timeoutMs: parseTimeout(env[`${prefix}_TIMEOUT_MS`], 30_000, `${prefix}_TIMEOUT_MS`),
      defaultModel: validateModelName(
        env[`${prefix}_DECISION_MODEL`] ?? spec.defaultModel,
        `${prefix}_DECISION_MODEL`,
      ),
      allowedModels: allowedModels === undefined ? undefined : parseList(allowedModels),
    });
  } catch (error) {
    if (allowed) throw error;
    return Object.freeze({ status: "invalid", detail: `${label} configuration is invalid.` });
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
  hosted: Readonly<Record<Exclude<ProviderId, "ollama">, HostedConfig>>,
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
      const settings = hosted[provider];
      if (settings.status !== "configured")
        throw new DecisionError("configuration", settings.detail);
      resolveModel(settings, model, allowlistSetting(provider));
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
  if (localOnly && defaultProvider !== "ollama") {
    throw new DecisionError(
      "configuration",
      "Local-only mode requires Ollama as the default provider.",
    );
  }
  const [typesafe, opencodeGo] = hostedSpecs.map((spec): HostedConfig => {
    const settings: HostedConfig = localOnly
      ? Object.freeze({
          status: "inactive",
          detail: `Local-only mode does not allow the hosted ${spec.label} provider.`,
        })
      : readHosted(env, spec, allowedProviders.includes(spec.id));
    if (defaultProvider === spec.id && settings.status !== "configured") {
      throw new DecisionError("configuration", settings.detail);
    }
    return settings;
  });
  const ollama = readOllama(env, localOnly);
  return Object.freeze({
    cache: readCacheConfig(env),
    routing: readRouting(env, allowedProviders, ollama, { typesafe, "opencode-go": opencodeGo }),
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
    opencodeGo,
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
