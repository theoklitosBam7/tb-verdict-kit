import { providerIds } from "../config.js";
import { randomUUID } from "node:crypto";
import type { RouteAttempt } from "../routing/router.js";

export type TelemetryEvent = Record<string, unknown>;
export type TelemetryDetails = {
  errorCode?: string;
  policy?: { status: string; action: string; reasonCode: string };
  attempts?: RouteAttempt[];
};

// Every field comes from a fixed vocabulary or a bounded identifier. Request state,
// tool input, answers, reasons and error messages are never copied into an event.
// Model names have passed the model allowlist, and template, policy, cascade and
// consensus IDs come from trusted registries, so they carry no caller data.
const CODE = /^[a-z][a-z_]{0,39}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const PROVIDERS = new Set<string>(providerIds);
const ACTIONS = new Set(["allow", "review", "block"]);
const OUTCOMES = new Set([
  "evaluated",
  "skipped",
  "failed",
  "accepted",
  "abstained",
  "agreed",
  "disagreed",
  "no_quorum",
]);
const CACHE = new Set(["hit", "miss", "shared", "bypass"]);
const MAX_ATTEMPTS = 8;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function pick(value: unknown, pattern: RegExp) {
  return typeof value === "string" && pattern.test(value) ? value : undefined;
}

function member(value: unknown, allowed: Set<string>) {
  return typeof value === "string" && allowed.has(value) ? value : undefined;
}

function identity(value: unknown) {
  const entry = record(value);
  const id = pick(entry?.id, NAME);
  const version = entry?.version;
  return id && Number.isSafeInteger(version) && (version as number) > 0
    ? { id, version }
    : undefined;
}

function attempts(list: unknown) {
  if (!Array.isArray(list)) return undefined;
  return list.slice(0, MAX_ATTEMPTS).flatMap((attempt) => {
    const entry = record(attempt);
    const provider = member(entry?.provider, PROVIDERS);
    const model = pick(entry?.model, NAME);
    const outcome = pick(entry?.outcome, CODE);
    return provider && model && outcome ? [{ provider, model, outcome }] : [];
  });
}

// Builds one event from an MCP tool result. Fields that do not match their bounded
// form are left out instead of being escaped.
export function toolEvent(
  tool: string,
  result: { structuredContent?: unknown; _meta?: unknown },
  latencyMs: number,
  details?: TelemetryDetails,
): TelemetryEvent {
  const content = record(result.structuredContent);
  const meta = record(result._meta);
  const policy = record(meta?.["decision-models/policy"]);
  const outcome = details?.policy?.status ?? content?.status ?? policy?.status;
  const reasonCode = details?.policy?.reasonCode ?? content?.reasonCode ?? policy?.reasonCode;
  const errorCode =
    details?.errorCode ?? (outcome === "failed" ? (reasonCode ?? "internal") : undefined);
  const fields: TelemetryEvent = {
    event: "decision_telemetry",
    version: 1,
    id: randomUUID(),
    time: new Date().toISOString(),
    tool,
    status: errorCode === undefined ? "ok" : "error",
    latencyMs: Math.max(0, Math.round(latencyMs)),
    errorCode: errorCode === undefined ? undefined : (pick(errorCode, CODE) ?? "internal"),
    provider: member(content?.provider, PROVIDERS),
    model: pick(content?.model, NAME),
    template: identity(content?.template),
    profile: identity(content?.profile ?? policy?.profile),
    cascade: identity(content?.cascade),
    consensus: identity(content?.consensus ?? policy?.consensus),
    outcome: member(outcome, OUTCOMES),
    action: member(details?.policy?.action ?? content?.action, ACTIONS),
    reasonCode: pick(reasonCode, CODE),
    items: Array.isArray(content?.results) ? content.results.length : undefined,
    cache: member(record(meta?.["decision-models/cache"])?.status, CACHE),
    attempts: attempts(
      details?.attempts?.length
        ? details.attempts
        : record(meta?.["decision-models/routing"])?.attempts,
    ),
  };
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}
