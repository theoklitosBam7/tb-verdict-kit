import * as z from "zod/v4";
import type { HostedConfig } from "../config.js";
import { getJson } from "../http.js";
import {
  discovered,
  discoveryFailure,
  PROBE_TIMEOUT_MS,
  unexpectedModelList,
} from "./discovery.js";
import { SystemOneProvider } from "./system-one.js";

// Lists the models available to the authenticated account without running inference.
const MODELS_URL = "https://api.typesafe.ai/v1/models";

const modelListSchema = z.object({ models: z.array(z.looseObject({ name: z.string() })) });

export function createTypeSafeProvider(config: HostedConfig) {
  return new SystemOneProvider(config, {
    id: "typesafe",
    description: "Official TypeSafe AI System One API",
    url: "https://api.typesafe.ai/v1/systemone",
    async discover({ apiKey, defaultModel }, names) {
      let raw: unknown;
      try {
        raw = await getJson("typesafe", MODELS_URL, {
          headers: { Authorization: `Bearer ${apiKey}` },
          timeoutMs: PROBE_TIMEOUT_MS,
        });
      } catch (error) {
        return discoveryFailure("TypeSafe", error);
      }
      const parsed = modelListSchema.safeParse(raw);
      if (!parsed.success) return unexpectedModelList("TypeSafe");

      const listed = new Set(parsed.data.models.map((model) => model.name));
      return discovered(
        names.map((name) => ({
          name,
          default: name === defaultModel,
          status: listed.has(name) ? "ready" : "missing",
          locality: "non-local",
        })),
      );
    },
  });
}
