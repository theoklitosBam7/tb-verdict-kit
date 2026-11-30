import * as z from "zod/v4";
import { resolveModel, type TypeSafeConfig } from "../config.js";
import { DecisionError } from "../errors.js";
import { getJson, postJson } from "../http.js";
import { validateDecisionResponse } from "../response.js";
import type {
  DecisionProvider,
  DecisionRequest,
  DecisionResponse,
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

const SYSTEM_ONE_URL = "https://api.typesafe.ai/v1/systemone";
// Lists the models available to the authenticated account without running inference.
const MODELS_URL = "https://api.typesafe.ai/v1/models";

const modelListSchema = z.object({ models: z.array(z.looseObject({ name: z.string() })) });

export class TypeSafeProvider implements DecisionProvider {
  readonly id = "typesafe";
  readonly description = "Official TypeSafe AI System One API";

  constructor(private readonly config: TypeSafeConfig) {}

  get timeoutMs() {
    return this.config.status === "configured" ? this.config.timeoutMs : undefined;
  }

  readonly available = cachedProbe(() => this.discover());

  private async discover(): Promise<ProviderStatus> {
    if (this.config.status !== "configured") return notConfigured(this.config.detail);
    const names = approvedModels(this.config);
    if (!names) return notConfigured("The default model is not in TYPESAFE_ALLOWED_MODELS.");

    let raw: unknown;
    try {
      raw = await getJson(this.id, MODELS_URL, {
        headers: { Authorization: `Bearer ${this.config.apiKey}` },
        timeoutMs: PROBE_TIMEOUT_MS,
      });
    } catch (error) {
      return discoveryFailure("TypeSafe", error);
    }
    const parsed = modelListSchema.safeParse(raw);
    if (!parsed.success) return unexpectedModelList("TypeSafe");

    const listed = new Set(parsed.data.models.map((model) => model.name));
    const { defaultModel } = this.config;
    return discovered(
      names.map((name) => ({
        name,
        default: name === defaultModel,
        status: listed.has(name) ? "ready" : "missing",
        locality: "non-local",
      })),
    );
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
