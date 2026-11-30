import { classifyOllamaLocality, resolveModel, type OllamaConfig } from "../config.js";
import { DecisionError } from "../errors.js";
import { postJson } from "../http.js";
import { validateDecisionResponse } from "../response.js";
import type { DecisionProvider, DecisionRequest, DecisionResponse } from "../types.js";

export class OllamaProvider implements DecisionProvider {
  readonly id = "ollama";
  readonly description = "Ollama /v1/systemone decision models";

  constructor(private readonly config: OllamaConfig) {}

  get timeoutMs() {
    return this.config.timeoutMs;
  }

  async available(signal?: AbortSignal) {
    const { baseUrl, loopback, localOnly } = this.config;
    if (localOnly && !loopback) {
      return { ok: false, detail: "Local-only mode requires a loopback Ollama endpoint." };
    }
    try {
      const timeout = AbortSignal.timeout(2_000);
      signal?.throwIfAborted();
      const response = await fetch(`${baseUrl}/api/version`, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: "error",
      });
      void response.body?.cancel().catch(() => undefined);
      return response.ok
        ? { ok: true }
        : { ok: false, detail: `Ollama returned HTTP ${response.status}.` };
    } catch {
      return {
        ok: false,
        detail: "Ollama availability check failed.",
      };
    }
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
