import { postJson } from "../http.js";
import { validateDecisionResponse } from "../response.js";
import type { DecisionProvider, DecisionRequest, DecisionResponse } from "../types.js";

const SYSTEM_ONE_URL = "https://api.typesafe.ai/v1/systemone";
const DEFAULT_MODEL = "jev-latest";

function readConfig() {
  const apiKey = process.env.TYPESAFE_API_KEY?.trim();
  if (!apiKey) throw new Error("TYPESAFE_API_KEY is not configured.");
  if (!/^[!-~]+$/.test(apiKey)) {
    throw new Error("TYPESAFE_API_KEY must be a single ASCII token.");
  }

  const timeoutMs = Number(process.env.TYPESAFE_TIMEOUT_MS ?? 30_000);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2_147_483_647) {
    throw new Error("TYPESAFE_TIMEOUT_MS must be an integer between 1 and 2147483647.");
  }

  return {
    apiKey,
    timeoutMs,
    defaultModel: process.env.TYPESAFE_DECISION_MODEL?.trim() || DEFAULT_MODEL,
  };
}

export class TypeSafeProvider implements DecisionProvider {
  readonly id = "typesafe";
  readonly description = "Official TypeSafe AI System One API";

  async available() {
    try {
      readConfig();
      return {
        ok: true,
        detail: "Configured. Authentication and model availability are unverified.",
      };
    } catch (error) {
      return {
        ok: false,
        detail: error instanceof Error ? error.message : "TypeSafe configuration is invalid.",
      };
    }
  }

  async decide(request: DecisionRequest): Promise<DecisionResponse> {
    const { apiKey, defaultModel, timeoutMs } = readConfig();
    const model = request.model ?? defaultModel;
    const payload = { model, state: request.state, questions: request.questions };
    const raw = await postJson(this.id, SYSTEM_ONE_URL, payload, {
      headers: { Authorization: `Bearer ${apiKey}` },
      timeoutMs,
    });
    return validateDecisionResponse(this.id, request, raw, model);
  }
}
