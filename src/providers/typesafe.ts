import { resolveModel, type TypeSafeConfig } from "../config.js";
import { DecisionError } from "../errors.js";
import { postJson } from "../http.js";
import { validateDecisionResponse } from "../response.js";
import type { DecisionProvider, DecisionRequest, DecisionResponse } from "../types.js";

const SYSTEM_ONE_URL = "https://api.typesafe.ai/v1/systemone";

export class TypeSafeProvider implements DecisionProvider {
  readonly id = "typesafe";
  readonly description = "Official TypeSafe AI System One API";

  constructor(private readonly config: TypeSafeConfig) {}

  get timeoutMs() {
    return this.config.status === "configured" ? this.config.timeoutMs : undefined;
  }

  async available() {
    if (this.config.status !== "configured") {
      return { ok: false, detail: this.config.detail };
    }
    return {
      ok: true,
      detail: "Configured. Authentication and model availability are unverified.",
    };
  }

  async decide(request: DecisionRequest): Promise<DecisionResponse> {
    if (this.config.status !== "configured")
      throw new DecisionError("configuration", this.config.detail);
    const { apiKey, timeoutMs } = this.config;
    const model = resolveModel(this.config, request.model, "TYPESAFE_ALLOWED_MODELS");
    const payload = { model, state: request.state, questions: request.questions };
    const raw = await postJson(this.id, SYSTEM_ONE_URL, payload, {
      context: request.context,
      headers: { Authorization: `Bearer ${apiKey}` },
      timeoutMs,
    });
    return validateDecisionResponse(this.id, request, raw, model);
  }
}
