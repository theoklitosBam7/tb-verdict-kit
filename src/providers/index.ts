import { readProviderConfig } from "../config.js";
import { DecisionError } from "../errors.js";
import type { DecisionProvider } from "../types.js";
import { OllamaProvider } from "./ollama.js";
import { TypeSafeProvider } from "./typesafe.js";

export function createProviderRegistry(env: NodeJS.ProcessEnv) {
  const config = readProviderConfig(env);
  const providers = new Map<string, DecisionProvider>([
    ["ollama", new OllamaProvider(config.ollama)],
    ["typesafe", new TypeSafeProvider(config.typesafe)],
  ]);
  const allowedProviders = new Set<string>(config.allowedProviders);

  return {
    actionPolicyTimeoutMs: config.actionPolicyTimeoutMs,
    actionPolicyFailureMode: config.actionPolicyFailureMode,
    defaultProvider: config.defaultProvider,
    getProvider(id: string = config.defaultProvider): DecisionProvider {
      const provider = providers.get(id);
      if (!provider) {
        throw new DecisionError(
          "configuration",
          `Unknown decision provider '${id}'. Available providers: ${[...providers.keys()].join(", ")}.`,
        );
      }
      if (!allowedProviders.has(id)) {
        throw new DecisionError(
          "configuration",
          `Decision provider '${id}' is not allowed. Set DECISION_ALLOWED_PROVIDERS to permit it.`,
        );
      }
      return provider;
    },
    listProviders(): DecisionProvider[] {
      return [...providers.values()];
    },
  };
}

export type ProviderRegistry = ReturnType<typeof createProviderRegistry>;
let processRegistry: ProviderRegistry | undefined;

export function getProviderRegistry(): ProviderRegistry {
  processRegistry ??= createProviderRegistry(process.env);
  return processRegistry;
}

export function getProvider(id?: string, registry = getProviderRegistry()): DecisionProvider {
  return registry.getProvider(id);
}

export function listProviders(): DecisionProvider[] {
  return getProviderRegistry().listProviders();
}
