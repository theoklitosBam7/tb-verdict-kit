import type { ModelConfig } from "../config.js";
import { DecisionProviderError } from "../http.js";
import type { ModelReadiness, ProviderReadiness, ProviderStatus } from "../types.js";

export const PROBE_TIMEOUT_MS = 2_000;
const PROBE_TTL_MS = 10_000;

export const QUESTION_TYPES: NonNullable<ProviderStatus["questionTypes"]> = [
  "choice",
  "noul",
  "score",
];

// Concurrent callers share one probe, and a result is reused briefly to bound provider load.
export function cachedProbe(probe: () => Promise<ProviderStatus>) {
  let cached: { status: ProviderStatus; expiresAt: number } | undefined;
  let inflight: Promise<ProviderStatus> | undefined;
  return () => {
    if (cached && Date.now() < cached.expiresAt) return Promise.resolve(cached.status);
    inflight ??= probe()
      .then((status) => {
        cached = { status, expiresAt: Date.now() + PROBE_TTL_MS };
        return status;
      })
      .finally(() => {
        inflight = undefined;
      });
    return inflight;
  };
}

// Report only models the server accepts, so discovery never names a denied model.
export function approvedModels(config: ModelConfig): string[] | undefined {
  if (!config.allowedModels) return [config.defaultModel];
  if (!config.allowedModels.includes(config.defaultModel)) return undefined;
  return [...config.allowedModels];
}

export function notConfigured(detail: string): ProviderStatus {
  return { ok: false, readiness: "not_configured", detail };
}

const defaultModelReadiness: Record<ModelReadiness["status"], ProviderReadiness> = {
  ready: "ready",
  missing: "model_missing",
  unsupported: "model_unsupported",
  unknown: "unknown",
};

const readinessDetail: Partial<Record<ProviderReadiness, string>> = {
  model_missing: "The default model is not available.",
  model_unsupported: "The default model does not report decision support.",
  unknown: "The provider could not confirm that the default model supports decisions.",
};

export function discovered(models: ModelReadiness[]): ProviderStatus {
  const readiness =
    defaultModelReadiness[models.find((model) => model.default)?.status ?? "unknown"];
  const detail = readinessDetail[readiness];
  return {
    ok: true,
    readiness,
    ...(detail ? { detail } : {}),
    questionTypes: QUESTION_TYPES,
    models,
  };
}

export function unexpectedModelList(label: string): ProviderStatus {
  return {
    ok: true,
    readiness: "unknown",
    detail: `${label} returned an unexpected model list.`,
    questionTypes: QUESTION_TYPES,
  };
}

export function discoveryFailure(label: string, error: unknown): ProviderStatus {
  if (error instanceof DecisionProviderError) {
    if (error.code === "invalid_response") return unexpectedModelList(label);
    if (error.status === 401 || error.status === 403) {
      return {
        ok: false,
        readiness: "unauthenticated",
        detail: `${label} rejected the credentials.`,
      };
    }
    if (error.code === "http" && error.status !== 429 && (error.status ?? 500) < 500) {
      return { ok: false, readiness: "unknown", detail: `${label} returned HTTP ${error.status}.` };
    }
  }
  return { ok: false, readiness: "unreachable", detail: `${label} discovery request failed.` };
}
