import type { DecisionErrorCode } from "../errors.js";
import type { ProviderRegistry } from "../providers/index.js";
import type { DecisionProvider } from "../types.js";

export type RouteTarget = { provider: string; model: string };
export type RouteAttempt = RouteTarget & { outcome: "ok" | DecisionErrorCode | "internal" };

// The primary target passes the provider and model allowlists before any inference starts.
// An explicit provider or model keeps the request fixed to that target.
export function planTargets(
  registry: ProviderRegistry,
  provider?: string,
  model?: string,
): RouteTarget[] {
  const id = registry.getProvider(provider).id;
  const targets = [{ provider: id, model: registry.effectiveModel(id, model) }];
  if (provider !== undefined || model !== undefined) return targets;
  for (const target of registry.routing.fallback) {
    const known = targets.some(
      (planned) => planned.provider === target.provider && planned.model === target.model,
    );
    if (!known) targets.push({ provider: target.provider, model: target.model });
  }
  return targets;
}

// A fallback target is skipped when discovery shows that it cannot answer.
export async function canServe(
  provider: DecisionProvider,
  model: string,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  try {
    const status = await provider.available(signal, deadlineAt);
    if (!status.ok) return false;
    const entry = status.models?.find((candidate) => candidate.name === model);
    return entry === undefined || entry.status === "ready" || entry.status === "unknown";
  } catch {
    return false;
  }
}
