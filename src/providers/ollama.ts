import * as z from "zod/v4";
import { classifyOllamaLocality, resolveModel, type OllamaConfig } from "../config.js";
import { DecisionError } from "../errors.js";
import { getJson, postJson } from "../http.js";
import { validateDecisionResponse } from "../response.js";
import type {
  DecisionProvider,
  DecisionRequest,
  DecisionResponse,
  ModelReadiness,
  ProviderStatus,
} from "../types.js";
import {
  approvedModels,
  cachedProbe,
  discovered,
  discoveryFailure,
  notConfigured,
  PROBE_TIMEOUT_MS,
  unexpectedModelList,
} from "./discovery.js";

// Ollama's GET /api/tags lists installed models. Ollama 0.40.19 also returns each model's capabilities.
const tagsSchema = z.object({
  models: z.array(
    z.looseObject({
      name: z.string(),
      model: z.string().optional(),
      digest: z.string().optional(),
      capabilities: z.array(z.string()).optional(),
    }),
  ),
});

// Ollama treats a model name without a tag as the latest tag.
function withTag(name: string) {
  return /:[^/]*$/.test(name) ? name : `${name}:latest`;
}

export class OllamaProvider implements DecisionProvider {
  readonly id = "ollama";
  readonly description = "Ollama /v1/systemone decision models";

  constructor(private readonly config: OllamaConfig) {}

  get timeoutMs() {
    return this.config.timeoutMs;
  }

  readonly available = cachedProbe(() => this.discover());

  private async discover(): Promise<ProviderStatus> {
    const { baseUrl, defaultModel, loopback, localOnly } = this.config;
    if (localOnly && !loopback) {
      return notConfigured("Local-only mode requires a loopback Ollama endpoint.");
    }
    const names = approvedModels(this.config);
    if (!names) return notConfigured("The default model is not in OLLAMA_ALLOWED_MODELS.");
    if (localOnly && classifyOllamaLocality(this.config, defaultModel) !== "local") {
      return notConfigured("Local-only mode requires an approved local default model.");
    }

    let raw: unknown;
    try {
      raw = await getJson(this.id, `${baseUrl}/api/tags`, { timeoutMs: PROBE_TIMEOUT_MS });
    } catch (error) {
      return discoveryFailure("Ollama", error);
    }
    const parsed = tagsSchema.safeParse(raw);
    if (!parsed.success) return unexpectedModelList("Ollama");

    return discovered(
      names
        .filter((name) => !localOnly || classifyOllamaLocality(this.config, name) === "local")
        .map((name): ModelReadiness => {
          const locality = classifyOllamaLocality(this.config, name);
          const installed = parsed.data.models.find((model) =>
            [model.name, model.model].some(
              (installedName) => installedName && withTag(installedName) === withTag(name),
            ),
          );
          const identity = { name, default: name === defaultModel, locality };
          if (!installed) return { ...identity, status: "missing" };
          const status = !installed.capabilities
            ? "unknown"
            : installed.capabilities.includes("decision")
              ? "ready"
              : "unsupported";
          return {
            ...identity,
            status,
            ...(installed.digest && /^[0-9a-f]{12,64}$/i.test(installed.digest)
              ? { revision: installed.digest }
              : {}),
          };
        }),
    );
  }

  async decide(request: DecisionRequest): Promise<DecisionResponse> {
    const { baseUrl, keepAlive, localOnly, timeoutMs } = this.config;
    const model = resolveModel(this.config, request.model, "OLLAMA_ALLOWED_MODELS");
    if (localOnly && classifyOllamaLocality(this.config, model) !== "local") {
      throw new DecisionError(
        "configuration",
        "Local-only mode requires a loopback endpoint and an approved local Ollama model.",
      );
    }

    const payload: Record<string, unknown> = {
      model,
      state: request.state,
      questions: request.questions,
    };
    if (keepAlive) payload.keep_alive = keepAlive;

    const raw = await postJson(this.id, `${baseUrl}/v1/systemone`, payload, {
      context: request.context,
      timeoutMs,
    });

    return validateDecisionResponse(this.id, request, raw, model);
  }
}
