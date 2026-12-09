import { createInterface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import {
  allowlistSetting,
  hostedSpecs,
  isProviderId,
  ollamaDefaultBaseUrl,
  ollamaDefaultModel,
  providerIds,
  type ProviderId,
} from "./config.js";
import { DecisionError } from "./errors.js";

// `verdict init`: an example environment for one provider. It never contains a secret,
// and the CLI writes it to stdout, never to a file.

export function envExample(provider: ProviderId): string {
  const lines = [
    "# Verdict Kit settings, written by `verdict init`.",
    "# The server reads its settings from the process environment and never loads a .env",
    "# file. Pass them to the MCP server through your host, or with `node --env-file`.",
    "# .env.example in the repository lists every setting.",
    "",
    `DECISION_PROVIDER=${provider}`,
    `DECISION_ALLOWED_PROVIDERS=${provider}`,
    "",
  ];
  const hosted = hostedSpecs.find(({ id }) => id === provider);
  if (hosted === undefined) {
    lines.push(
      `OLLAMA_BASE_URL=${ollamaDefaultBaseUrl}`,
      `OLLAMA_DECISION_MODEL=${ollamaDefaultModel}`,
      "# Approve the local default model for full-context action policy.",
      `${allowlistSetting(provider)}=${ollamaDefaultModel}`,
    );
  } else {
    lines.push(
      "# Keep the API key in your host's secret settings, not in a file that you commit.",
      `# ${hosted.prefix}_API_KEY=`,
      `${hosted.prefix}_DECISION_MODEL=${hosted.defaultModel}`,
      `${allowlistSetting(provider)}=${hosted.defaultModel}`,
    );
  }
  return lines.join("\n");
}

const noProvider = `Choose a provider with --provider: ${providerIds.join(", ")}.`;

// Asks on output until the answer names a supported provider. An empty answer chooses
// Ollama. The CLI asks only in a terminal; anywhere else it requires --provider. An
// aborted signal closes the prompt, because the CLI's signal handlers keep the process
// alive.
export async function askProvider(
  input: Readable,
  output: Writable,
  signal?: AbortSignal,
): Promise<ProviderId> {
  const prompt = `Provider (${providerIds.join(", ")}) [ollama]: `;
  const lines = createInterface({ input, output, terminal: false });
  const close = () => lines.close();
  signal?.addEventListener("abort", close, { once: true });
  try {
    if (!signal?.aborted) {
      output.write(prompt);
      for await (const line of lines) {
        const answer = line.trim() || "ollama";
        if (isProviderId(answer)) return answer;
        output.write(`${answer} is not a supported provider.\n${prompt}`);
      }
    }
  } finally {
    signal?.removeEventListener("abort", close);
    lines.close();
  }
  if (signal?.aborted) throw new DecisionError("cancelled", "Decision cancelled.");
  throw new DecisionError("invalid_request", noProvider);
}

// The provider for `verdict init`: the --provider value, or the answer in a terminal.
export async function chooseProvider(
  provider: string | undefined,
  signal?: AbortSignal,
): Promise<ProviderId> {
  if (provider !== undefined) {
    if (isProviderId(provider)) return provider;
    throw new DecisionError("invalid_request", `Unknown provider. ${noProvider}`);
  }
  if (process.stdin.isTTY && process.stderr.isTTY) {
    return askProvider(process.stdin, process.stderr, signal);
  }
  throw new DecisionError("invalid_request", noProvider);
}
