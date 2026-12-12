import {
  allowlistSetting,
  classifyOllamaLocality,
  providerIds,
  readProviderConfig,
  readTelemetryConfig,
  type ProviderConfig,
  type ProviderId,
  type TelemetryConfig,
} from "./config.js";
import { createDecisionEngine, type DecisionEngine } from "./engine.js";
import { DecisionError } from "./errors.js";
import { nodeRequirement } from "./package-info.js";
import { approvedModels } from "./providers/discovery.js";
import { createProviderRegistry, type ProviderRegistry } from "./providers/index.js";
import { hostCheckSteps, hostChecks, type HostId } from "./setup.js";
import type { ModelReadiness, ProviderReadiness, ProviderStatus } from "./types.js";

// Reports for `verdict config show`, `verdict doctor` and `verdict models list`. They read
// settings and provider readiness, never run inference, and never include a secret value.

// Every setting that the server, the CLI or an integration reads, in .env.example order.
const settingNames = [
  "DECISION_PROVIDER",
  "DECISION_ALLOWED_PROVIDERS",
  "DECISION_LOCAL_ONLY",
  "DECISION_ACTION_POLICY_TIMEOUT_MS",
  "DECISION_ACTION_POLICY_FAILURE_MODE",
  "DECISION_ACTION_POLICY_SCOPE",
  "DECISION_ACTION_POLICY_MODE",
  "DECISION_POLICY_PROFILE",
  "DECISION_ACTION_POLICY_CONSENSUS",
  "DECISION_CACHE_TTL_MS",
  "DECISION_CACHE_MAX_ENTRIES",
  "DECISION_TELEMETRY_FILE",
  "DECISION_TELEMETRY_MAX_BYTES",
  "DECISION_TELEMETRY_MAX_FILES",
  "DECISION_RETRY_ATTEMPTS",
  "DECISION_RETRY_BILLED",
  "DECISION_FALLBACK",
  "DECISION_FALLBACK_ALLOW_REMOTE",
  "DECISION_TEMPLATE_DIR",
  "DECISION_POLICY_DIR",
  "DECISION_ROUTING_DIR",
  "DECISION_ACTION_POLICY_MODULE",
  "OLLAMA_BASE_URL",
  "OLLAMA_DECISION_MODEL",
  "OLLAMA_TIMEOUT_MS",
  "OLLAMA_KEEP_ALIVE",
  "OLLAMA_ALLOWED_MODELS",
  "OLLAMA_ALLOW_INSECURE_HTTP",
  "TYPESAFE_API_KEY",
  "TYPESAFE_DECISION_MODEL",
  "TYPESAFE_TIMEOUT_MS",
  "TYPESAFE_ALLOWED_MODELS",
  "OPENCODE_GO_API_KEY",
  "OPENCODE_GO_DECISION_MODEL",
  "OPENCODE_GO_TIMEOUT_MS",
  "OPENCODE_GO_ALLOWED_MODELS",
];

const secretSettings = new Set(["TYPESAFE_API_KEY", "OPENCODE_GO_API_KEY"]);

// Prefixes that only this package uses. Ollama reads other OLLAMA_ variables itself.
const ownPrefixes = ["DECISION_", "TYPESAFE_", "OPENCODE_GO_"];

const redacted = "[redacted]";

export type SettingReport = { name: string; source: "environment" | "default"; value?: string };

export type ConfigReport = {
  valid: boolean;
  error?: string;
  settings: SettingReport[];
  // Names this package does not read. Their values are never reported.
  unknown: string[];
};

// Also removes the credentials from a URL value, such as OLLAMA_BASE_URL, which the
// configuration rejects but an operator may still have set.
function redactValue(name: string, value: string): string {
  if (secretSettings.has(name)) return redacted;
  return value.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/]*@/i, `$1${redacted}@`);
}

export function inspectConfig(env: NodeJS.ProcessEnv): ConfigReport {
  const settings = settingNames.map((name): SettingReport => {
    const value = env[name];
    if (value === undefined) return { name, source: "default" };
    return { name, source: "environment", value: redactValue(name, value) };
  });
  const unknown = Object.keys(env)
    .filter((name) => ownPrefixes.some((prefix) => name.startsWith(prefix)))
    .filter((name) => !settingNames.includes(name))
    .sort();
  try {
    createDecisionEngine({ env });
    return { valid: true, settings, unknown };
  } catch (error) {
    if (!(error instanceof DecisionError)) throw error;
    return { valid: false, error: error.message, settings, unknown };
  }
}

// Aligns columns with two spaces between them, for terminal output.
function table(rows: string[][]): string[] {
  const widths = rows[0]?.map((_, column) => Math.max(...rows.map((row) => row[column].length)));
  return rows.map((row) =>
    row
      .map((cell, column) => cell.padEnd(widths?.[column] ?? 0))
      .join("  ")
      .trimEnd(),
  );
}

export function formatConfigReport({ valid, error, settings, unknown }: ConfigReport): string {
  const lines = table(settings.map(({ name, source, value }) => [name, source, value ?? ""]));
  if (unknown.length > 0) lines.push("", `Unknown settings: ${unknown.join(", ")}`);
  lines.push("", valid ? "The configuration is valid." : `The configuration is invalid: ${error}`);
  return lines.join("\n");
}

export type ModelsReport = {
  models: Array<ModelReadiness & { provider: string }>;
  // Providers that reported no models, such as an unreachable or unconfigured one.
  unavailable: Array<{ provider: string; readiness: ProviderReadiness; detail?: string }>;
};

// Uses provider discovery, which lists models without running inference.
export async function listModels(engine: DecisionEngine, signal: AbortSignal) {
  const { providers } = await engine.providers({ signal });
  const report: ModelsReport = {
    models: providers.flatMap(({ id, models = [] }) =>
      models.map((model) => ({ provider: id, ...model })),
    ),
    unavailable: providers
      .filter(({ models = [] }) => models.length === 0)
      .map(({ id, readiness, detail }) => ({
        provider: id,
        readiness,
        ...(detail === undefined ? {} : { detail }),
      })),
  };
  return report;
}

export function formatModelsReport({ models, unavailable }: ModelsReport): string {
  const lines = table(
    models.map(({ provider, name, status, locality, revision, default: isDefault }) => [
      provider,
      isDefault ? `${name} (default)` : name,
      status,
      locality,
      revision?.slice(0, 12) ?? "",
    ]),
  );
  if (unavailable.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(
      ...table(
        unavailable.map(({ provider, readiness, detail }) => [provider, readiness, detail ?? ""]),
      ),
    );
  }
  return lines.join("\n");
}

type CheckStatus = "pass" | "warn" | "fail" | "skip";

export type DoctorCheck = { name: string; status: CheckStatus; detail: string };

export type DoctorReport = {
  // False when any check failed. Warnings and skipped checks keep it true.
  ok: boolean;
  // False when --no-discovery skipped every discovery request.
  discovery: boolean;
  checks: DoctorCheck[];
};

export type DoctorOptions = {
  env: NodeJS.ProcessEnv;
  discovery: boolean;
  signal?: AbortSignal;
  // Defaults to the running Node.js version.
  nodeVersion?: string;
  // The host whose hook configuration doctor also checks.
  host?: HostId;
};

// The readiness steps of one provider, in the order discovery proves them. Only Ollama
// reports model revisions.
type Step = "reachable" | "authentication" | "model" | "capability" | "revision";

function stepsOf(provider: ProviderId): Step[] {
  const steps: Step[] = ["reachable", "authentication", "model", "capability"];
  return provider === "ollama" ? [...steps, "revision"] : steps;
}

// The step at which a readiness value stops. Ready providers pass every step.
const stoppingStep: Record<Exclude<ProviderReadiness, "ready" | "unknown">, Step> = {
  not_configured: "reachable",
  unreachable: "reachable",
  unauthenticated: "authentication",
  model_missing: "model",
  model_unsupported: "capability",
};

const passDetail: Record<Exclude<Step, "revision">, string> = {
  reachable: "The provider answered discovery.",
  authentication: "The provider accepted the request.",
  model: "The default model is available.",
  capability: "The default model supports decisions.",
};

function runtimeCheck(nodeVersion: string): DoctorCheck {
  const required = Number(/^>=\s*(\d+)/.exec(nodeRequirement)?.[1]);
  const meets = Number(nodeVersion.split(".")[0]) >= required;
  return {
    name: "runtime",
    status: meets ? "pass" : "fail",
    detail: `Node.js ${nodeVersion} ${meets ? "meets" : "does not meet"} ${nodeRequirement}.`,
  };
}

// The checks that need no network: a hosted provider's key, the allowlist and local-only
// mode. Discovery repeats them, so discovery can run for a provider that passes here.
function settingsProblem(config: ProviderConfig, provider: ProviderId): string | undefined {
  const settings =
    provider === "ollama"
      ? config.ollama
      : provider === "typesafe"
        ? config.typesafe
        : config.opencodeGo;
  if ("status" in settings && settings.status !== "configured") return settings.detail;
  if (!approvedModels(settings))
    return `The default model is not in ${allowlistSetting(provider)}.`;
  const { ollama } = config;
  if (
    provider === "ollama" &&
    ollama.localOnly &&
    (!ollama.loopback || classifyOllamaLocality(ollama, ollama.defaultModel) !== "local")
  ) {
    return "Local-only mode requires a loopback endpoint and an approved local default model.";
  }
  return undefined;
}

function readinessChecks(
  provider: ProviderId,
  status: ProviderStatus,
  failure: CheckStatus,
): DoctorCheck[] {
  const { readiness = "unknown", detail = readiness, ok } = status;
  // An unknown readiness from a provider that answered is uncertain, so it warns at the
  // capability step. A provider that did not answer, such as one that returned an HTTP
  // error, failed discovery.
  const stop =
    readiness === "ready"
      ? undefined
      : readiness === "unknown"
        ? ok
          ? { step: "capability", status: "warn" as const }
          : { step: "reachable", status: failure }
        : { step: stoppingStep[readiness], status: failure };
  let stopped = false;
  return stepsOf(provider).map((step): DoctorCheck => {
    const name = `${provider} ${step}`;
    if (stopped) return { name, status: "skip", detail: "Skipped after an earlier check." };
    if (step === stop?.step) {
      stopped = true;
      return { name, status: stop.status, detail };
    }
    if (step !== "revision") return { name, status: "pass", detail: passDetail[step] };
    const revision = status.models?.find((model) => model.default)?.revision;
    return revision === undefined
      ? { name, status: "warn", detail: "The provider reports no revision for the default model." }
      : { name, status: "pass", detail: revision.slice(0, 12) };
  });
}

// Checks the runtime, the settings and each allowed provider. A failure on the default
// provider fails the report; a failure on another allowed provider only warns.
export async function runDoctor({
  env,
  discovery,
  signal,
  nodeVersion = process.versions.node,
  host,
}: DoctorOptions): Promise<DoctorReport> {
  const checks = [runtimeCheck(nodeVersion)];
  const finish = (): DoctorReport => ({
    ok: checks.every((check) => check.status !== "fail"),
    discovery,
    checks,
  });

  let config: ProviderConfig;
  let registry: ProviderRegistry;
  let telemetry: TelemetryConfig;
  try {
    config = readProviderConfig(env);
    registry = createProviderRegistry(env);
    telemetry = readTelemetryConfig(env);
    createDecisionEngine({ env, registry });
  } catch (error) {
    if (!(error instanceof DecisionError)) throw error;
    checks.push({ name: "configuration", status: "fail", detail: error.message });
    const skipped = ["local-only", "telemetry", ...providerIds.map((id) => `${id} settings`)];
    if (host !== undefined) skipped.push(...hostCheckSteps(host).map((step) => `${host} ${step}`));
    for (const name of skipped) {
      checks.push({ name, status: "skip", detail: "The configuration is invalid." });
    }
    return finish();
  }
  checks.push(
    { name: "configuration", status: "pass", detail: "The configuration is valid." },
    {
      name: "local-only",
      status: "pass",
      detail: `Local-only mode is ${config.ollama.localOnly ? "on" : "off"}.`,
    },
    {
      name: "telemetry",
      status: "pass",
      detail: telemetry.file ? `Telemetry writes to ${telemetry.file}.` : "Telemetry is off.",
    },
  );

  for (const id of providerIds) {
    if (!config.allowedProviders.includes(id)) {
      checks.push({ name: id, status: "skip", detail: "Not in DECISION_ALLOWED_PROVIDERS." });
      continue;
    }
    const failure: CheckStatus = id === config.defaultProvider ? "fail" : "warn";
    const problem = settingsProblem(config, id);
    checks.push({
      name: `${id} settings`,
      status: problem ? failure : "pass",
      detail: problem ?? "The settings are complete.",
    });
    if (problem || !discovery) {
      const detail = problem ? "Skipped after an earlier check." : "Skipped with --no-discovery.";
      checks.push(
        ...stepsOf(id).map((step) => ({ name: `${id} ${step}`, status: "skip" as const, detail })),
      );
      continue;
    }
    const status = await registry.getProvider(id).available(signal);
    checks.push(...readinessChecks(id, status, failure));
  }
  if (host !== undefined) {
    checks.push(...hostChecks(host, registry.actionPolicyTimeoutMs, process.cwd()));
  }
  return finish();
}

export function formatDoctorReport({ checks }: DoctorReport): string {
  const lines = table(
    checks.map(({ name, status, detail }) => [status.toUpperCase(), name, detail]),
  );
  const count = (status: CheckStatus) => checks.filter((check) => check.status === status).length;
  const warnings = count("warn");
  lines.push(
    "",
    `${count("fail")} failed, ${warnings} ${warnings === 1 ? "warning" : "warnings"}, ${count("pass")} passed.`,
  );
  return lines.join("\n");
}
