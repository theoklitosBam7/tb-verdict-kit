import {
  allowlistSetting,
  classifyOllamaLocality,
  readProviderConfig,
  resolveModel,
} from "../config.js";
import { DecisionError } from "../errors.js";
import type { DecisionProvider } from "../types.js";
import { notConfigured } from "./discovery.js";
import { OllamaProvider } from "./ollama.js";
import { createOpenCodeGoProvider } from "./opencode-go.js";
import { createTypeSafeProvider } from "./typesafe.js";

export function createProviderRegistry(env: NodeJS.ProcessEnv) {
  const config = readProviderConfig(env);
  const providers = new Map<string, DecisionProvider>([
    ["ollama", new OllamaProvider(config.ollama)],
    ["typesafe", createTypeSafeProvider(config.typesafe)],
    ["opencode-go", createOpenCodeGoProvider(config.opencodeGo)],
  ]);
  const allowedProviders = new Set<string>(config.allowedProviders);

  function getProvider(id: string = config.defaultProvider): DecisionProvider {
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
  }

  function configuredSettings(id: string) {
    getProvider(id);
    const settings =
      id === "ollama" ? config.ollama : id === "typesafe" ? config.typesafe : config.opencodeGo;
    if ("status" in settings && settings.status !== "configured") {
      throw new DecisionError("configuration", settings.detail);
    }
    return settings;
  }

  function effectiveModel(id: string = config.defaultProvider, requestedModel?: string) {
    return resolveModel(configuredSettings(id), requestedModel, allowlistSetting(id));
  }

  function locality(id: string, model: string) {
    return id === "ollama" ? classifyOllamaLocality(config.ollama, model) : "non-local";
  }

  return {
    cache: config.cache,
    routing: config.routing,
    localOnly: config.ollama.localOnly,
    locality,
    actionPolicyTimeoutMs: config.actionPolicyTimeoutMs,
    actionPolicyFailureMode: config.actionPolicyFailureMode,
    actionPolicyScope: config.actionPolicyScope,
    defaultProvider: config.defaultProvider,
    getProvider,
    effectiveModel,
    resolveActionPolicyTarget(id: string = config.defaultProvider, requestedModel?: string) {
      const settings = configuredSettings(id);
      const model = effectiveModel(id, requestedModel);
      const targetLocality = locality(id, model);
      const modelApproved =
        model === settings.defaultModel || settings.allowedModels?.includes(model) === true;
      return {
        model,
        locality: targetLocality,
        modelApproved: modelApproved && (!config.ollama.localOnly || targetLocality === "local"),
      };
    },
    listProviders(): DecisionProvider[] {
      return [...providers.values()].map((provider) =>
        allowedProviders.has(provider.id)
          ? provider
          : {
              id: provider.id,
              description: provider.description,
              available: async () =>
                notConfigured("Provider is not in DECISION_ALLOWED_PROVIDERS."),
              decide: async (request) => getProvider(provider.id).decide(request),
            },
      );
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
