import { allowlistSetting, resolveModel, type HostedConfig } from "../config.js";
import { DecisionError } from "../errors.js";
import { postJson } from "../http.js";
import { validateDecisionResponse } from "../response.js";
import type {
  DecisionProvider,
  DecisionRequest,
  DecisionResponse,
  ProviderStatus,
} from "../types.js";
import { approvedModels, cachedProbe, notConfigured } from "./discovery.js";

export type SystemOneEndpoint = Readonly<{
  id: string;
  description: string;
  // Fixed official URL. Callers cannot choose where requests or the API key go.
  url: string;
  headers?: Readonly<Record<string, string>>;
  // Lists models for discovery. It receives only approved model names.
  discover(
    config: Extract<HostedConfig, { status: "configured" }>,
    names: string[],
  ): Promise<ProviderStatus>;
}>;

// A hosted provider that speaks the System One request format, such as TypeSafe or
// OpenCode Go. Both send the same request and return the same answer contract.
export class SystemOneProvider implements DecisionProvider {
  readonly id: string;
  readonly description: string;

  constructor(
    private readonly config: HostedConfig,
    private readonly endpoint: SystemOneEndpoint,
  ) {
    this.id = endpoint.id;
    this.description = endpoint.description;
  }

  get timeoutMs() {
    return this.config.status === "configured" ? this.config.timeoutMs : undefined;
  }

  readonly available = cachedProbe(async () => {
    if (this.config.status !== "configured") return notConfigured(this.config.detail);
    const names = approvedModels(this.config);
    if (!names) {
      return notConfigured(`The default model is not in ${allowlistSetting(this.id)}.`);
    }
    return this.endpoint.discover(this.config, names);
  });

  async decide(request: DecisionRequest): Promise<DecisionResponse> {
    if (this.config.status !== "configured")
      throw new DecisionError("configuration", this.config.detail);
    const { apiKey, timeoutMs } = this.config;
    const model = resolveModel(this.config, request.model, allowlistSetting(this.id));
    const payload = { model, state: request.state, questions: request.questions };
    const raw = await postJson(this.id, this.endpoint.url, payload, {
      context: request.context,
      headers: { ...this.endpoint.headers, Authorization: `Bearer ${apiKey}` },
      timeoutMs,
    });
    return validateDecisionResponse(this.id, request, raw, model);
  }
}
