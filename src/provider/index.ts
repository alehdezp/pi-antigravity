import type { ExtensionAPI, ExtensionCommandContext, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { loginAntigravity, refreshAntigravityToken, getApiKey } from "./auth.ts";
import { getInitialBaseUrl, PROVIDER_ID, PROVIDER_NAME } from "./constants.ts";
import { createModelCatalog, type ModelCatalog } from "./model-catalog.ts";
import { streamAntigravity } from "./stream.ts";
import { createAntigravityCommands, type AntigravityCommands } from "./commands.ts";
import { registerWebSearchTool } from "./search.ts";
import type { AntigravityClient } from "./protocol.ts";

export { PROVIDER_ID, PROVIDER_NAME };

export interface AntigravityProviderInstance {
  readonly catalog: ModelCatalog;
  readonly providerConfig: ProviderConfig;
  readonly commands: AntigravityCommands;
}

/**
 * Constructs an isolated first-party Antigravity provider instance with its own
 * model catalog (no Proxy interception or singleton catalog cross-talk).
 */
export function createAntigravityProvider(deps?: {
  client?: AntigravityClient;
  onUsage?: (ctx: ExtensionCommandContext) => Promise<void>;
  onSettings?: (ctx: ExtensionCommandContext) => Promise<void> | void;
}): AntigravityProviderInstance {
  const catalog = createModelCatalog({ client: deps?.client });
  const commands = createAntigravityCommands({
    catalog,
    onUsage: deps?.onUsage,
    onSettings: deps?.onSettings,
  });

  const providerConfig: ProviderConfig = {
    name: PROVIDER_NAME,
    baseUrl: getInitialBaseUrl(),
    api: "antigravity-api",
    models: [],
    oauth: {
      name: PROVIDER_NAME,
      isSubscription: true,
      login: loginAntigravity,
      refreshToken: refreshAntigravityToken,
      getApiKey,
    },
    streamSimple: (model, context, options) =>
      streamAntigravity(model, context, options, catalog, deps?.client),
    refreshModels: async (context) => catalog.refresh(context),
  };

  return { catalog, providerConfig, commands };
}

/** Standalone factory matching Pi's ExtensionFactory shape (used for isolated catalogs & tests). */
export function registerBaseAntigravityProvider(pi: ExtensionAPI): void {
  const instance = createAntigravityProvider();
  pi.registerProvider(PROVIDER_ID, instance.providerConfig);
  pi.registerCommand("antigravity", {
    description: "Antigravity quota, models and settings",
    getArgumentCompletions: (prefix) => instance.commands.complete(prefix),
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      await instance.commands.handle(args, ctx);
    },
  });
  registerWebSearchTool(pi);
}
