import * as z from "zod/v4";
import type { HostedConfig } from "../config.js";
import { getJson } from "../http.js";
import { packageVersion } from "../package-info.js";
import {
  discovered,
  discoveryFailure,
  PROBE_TIMEOUT_MS,
  unexpectedModelList,
} from "./discovery.js";
import { SystemOneProvider } from "./system-one.js";

// The model list is public, so discovery never sends the API key.
const MODELS_URL = "https://opencode.ai/inference/go/v1/models";

const modelListSchema = z.object({
  data: z.array(z.looseObject({ id: z.string(), type: z.string().optional() })),
});

export function createOpenCodeGoProvider(config: HostedConfig) {
  return new SystemOneProvider(config, {
    id: "opencode-go",
    description: "OpenCode Go System One API for hosted decision models such as Jev",
    url: "https://opencode.ai/inference/go/systemone/v1/systemone",
    // OpenCode Go asks clients to identify themselves instead of sending a library name.
    headers: {
      "User-Agent": `verdict-kit/${packageVersion} (+https://github.com/theoklitosBam7/tb-verdict-kit)`,
    },
    async discover({ defaultModel }, names) {
      let raw: unknown;
      try {
        raw = await getJson("opencode-go", MODELS_URL, { timeoutMs: PROBE_TIMEOUT_MS });
      } catch (error) {
        return discoveryFailure("OpenCode Go", error);
      }
      const parsed = modelListSchema.safeParse(raw);
      if (!parsed.success) return unexpectedModelList("OpenCode Go");

      const decisionModels = new Set(
        parsed.data.data.filter((model) => model.type === "decision").map((model) => model.id),
      );
      return discovered(
        names.map((name) => ({
          name,
          default: name === defaultModel,
          status: decisionModels.has(name) ? "ready" : "missing",
          locality: "non-local",
        })),
      );
    },
  });
}
