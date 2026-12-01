import { join } from "node:path";
import { homedir } from "node:os";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import {
  readStoredCredential,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
  type ExtensionFactory,
  type ProviderConfig,
} from "@earendil-works/pi-coding-agent";
import {
  createAntigravityProvider,
  registerBaseAntigravityProvider,
  PROVIDER_ID,
} from "./src/provider/index.ts";
import { registerWebSearchTool } from "./src/provider/search.ts";
import { AccountPool, identify } from "./src/pool.ts";
import { UsageStore, Vault, VaultDomainError, type Credentials } from "./src/store.ts";
import { createRotatingStream } from "./src/rotation.ts";
import { accountUsage, cachedQuotaRows } from "./src/quota.ts";
import { QuotaDashboard } from "./src/dashboard.ts";
import { isolatedProvider, pause } from "./src/priming.ts";
import { cleanText, formatQuotaPreview } from "./src/quota-view.ts";
import { closeClaudeToolCalls } from "./src/claude-transcript.ts";
import { validateClaudeToolResults } from "./src/claude-wire.ts";
import { withSignatureRepair } from "./src/payload-repair.ts";
import { sanitizePayload } from "./src/wire-hygiene.ts";

const PROVIDER = PROVIDER_ID;
const CATALOG_TTL_MS = 10 * 60_000;

/** pi-cache-optimizer sets PI_CACHE_RETENTION=long, so Gemini models need promptCache.long=short for Pi CacheWarmer to run. */
export function withLongPromptCache<T>(models: T): T {
  if (!Array.isArray(models)) return models;
  return models.map((model) => {
    if (!model || typeof model !== "object") return model;
    const cache = (model as { promptCache?: { short?: number; long?: number } }).promptCache;
    if (!cache || typeof cache.short !== "number" || typeof cache.long === "number") return model;
    return { ...model, promptCache: { ...cache, long: cache.short } };
  }) as T;
}

/** Claude requires every parallel result in the immediately following user message. */
function groupClaudeToolResults(payload: unknown): unknown {
  type Content = { role: string; parts: Record<string, unknown>[] };
  const body = payload as { request?: { contents?: Content[] } } | null;
  const contents = body?.request?.contents;
  if (!Array.isArray(contents)) return payload;
  const grouped: Content[] = [];
  const isResult = (content: Content | undefined) =>
    content?.role === "user" &&
    Array.isArray(content.parts) &&
    content.parts.some((part) => "functionResponse" in part);
  for (const content of contents) {
    const previous = grouped.at(-1);
    if (isResult(previous) && isResult(content)) {
      grouped[grouped.length - 1] = { ...previous!, parts: [...previous!.parts, ...content.parts] };
    } else {
      grouped.push(content);
    }
  }
  if (grouped.length === contents.length) return payload;
  return { ...body, request: { ...body!.request, contents: grouped } };
}

/**
 * Delegates `modelRegistry.getApiKeyForProvider("antigravity")` to the active pooled account
 * without using a Proxy facade over `ExtensionAPI`.
 */
function withPooledCredentials<T extends ExtensionContext>(ctx: T, pool: AccountPool): T {
  const baseRegistry = ctx.modelRegistry;
  const pooledRegistry = Object.create(baseRegistry, {
    getApiKeyForProvider: {
      enumerable: true,
      configurable: true,
      value: async (provider: string) => {
        const configured = await baseRegistry.getApiKeyForProvider(provider);
        if (provider === PROVIDER && configured) {
          return (await pool.acquire("", new Set())).apiKey;
        }
        return configured;
      },
    },
  });
  return Object.create(ctx, {
    modelRegistry: {
      enumerable: true,
      configurable: true,
      value: pooledRegistry,
    },
  }) as T;
}

type CollectedRegistrations = {
  providerConfig?: ProviderConfig;
  commands: Array<{ name: string; command: Parameters<ExtensionAPI["registerCommand"]>[1] }>;
  tools: Array<Parameters<ExtensionAPI["registerTool"]>[0]>;
};

/**
 * Plain non-Proxy collector used ONLY when tests supply a custom mock `ExtensionFactory`.
 * Production startup instantiates first-party `createAntigravityProvider()` directly.
 */
function collectCustomFactory(factory: ExtensionFactory): CollectedRegistrations {
  const collected: CollectedRegistrations = { commands: [], tools: [] };
  const collector = {
    registerProvider(name: string, config: ProviderConfig) {
      if (name !== PROVIDER || !config.oauth || !config.streamSimple || !config.refreshModels) {
        throw new Error("Unsupported Antigravity provider contract.");
      }
      collected.providerConfig = config;
    },
    registerCommand(name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) {
      collected.commands.push({ name, command });
    },
    registerTool(tool: Parameters<ExtensionAPI["registerTool"]>[0]) {
      collected.tools.push(tool);
    },
    on() {
      return () => {};
    },
  } as unknown as ExtensionAPI;

  const result = factory(collector);
  if (result !== undefined) {
    throw new Error("Unsupported asynchronous Antigravity extension factory.");
  }
  if (!collected.providerConfig) {
    throw new Error("Antigravity provider was not registered.");
  }
  return collected;
}

/**
 * First-party Antigravity provider + multi-account pool + quota dashboard + wire hygiene.
 * Owns `registerProvider("antigravity", ...)` directly with zero Proxy interception.
 */
export function installAccounts(
  pi: ExtensionAPI,
  customBase?: ExtensionFactory,
  directory = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
): void {
  const effectiveBase: ExtensionFactory = customBase ?? registerBaseAntigravityProvider;
  let latestContext: ExtensionContext | undefined;
  let dashboard: QuotaDashboard | undefined;

  type CachedCatalog = {
    fetchedAt: number;
    access: string;
    provider: ProviderConfig;
    runtimeIds: string[];
    enums?: object;
    models: Awaited<ReturnType<NonNullable<ProviderConfig["refreshModels"]>>>;
  };
  const catalogs = new Map<string, CachedCatalog>();
  const vault = new Vault(join(directory, "antigravity-accounts", "vault.db"));

  async function requirePiLogin(ctx: ExtensionContext): Promise<void> {
    if (!ctx.modelRegistry.getProviderAuthStatus(PROVIDER).configured) {
      throw new VaultDomainError("Use /login antigravity before requesting quota or search.");
    }
  }

  // Instantiate either first-party provider directly or a test-injected mock factory.
  let baseConfig: ProviderConfig;
  let firstPartyInstance: ReturnType<typeof createAntigravityProvider> | undefined;
  let customCollected: CollectedRegistrations | undefined;

  if (customBase) {
    customCollected = collectCustomFactory(customBase);
    baseConfig = customCollected.providerConfig!;
  } else {
    firstPartyInstance = createAntigravityProvider();
    baseConfig = firstPartyInstance.providerConfig;
  }

  const baseOauth = baseConfig.oauth!;
  const accounts = new AccountPool(vault, (credential, signal) => baseOauth.refreshToken(credential, signal));

  const paint = () => {
    if (!latestContext || !latestContext.isIdle()) return;
    const state = vault.read();
    const account = state.accounts.find((item) => item.id === state.selectedId);
    latestContext.ui.setStatus(
      "antigravity-accounts",
      latestContext.model?.provider === PROVIDER && account
        ? `AG ${account.label} · ${state.accounts.length} accounts · failover ${state.rotation ? "on" : "off"}`
        : undefined,
    );
    dashboard?.paint();
  };
  accounts.onChange = paint;

  const createIsolatedAccountProvider = (): ProviderConfig =>
    customBase ? isolatedProvider(effectiveBase) : createAntigravityProvider().providerConfig;

  pi.registerProvider(PROVIDER, {
    ...baseConfig,
    ...(Array.isArray(baseConfig.models) ? { models: withLongPromptCache([...baseConfig.models]) } : {}),
    oauth: {
      ...baseOauth,
      login: async (callbacks) => {
        try {
          let state: string | null = null;
          const credential = await baseOauth.login({
            ...callbacks,
            onAuth: (info) => {
              const url = new URL(info.url);
              state = url.searchParams.get("state");
              url.searchParams.set("prompt", "consent select_account");
              callbacks.onAuth({ ...info, url: url.toString() });
            },
            onPrompt: async (prompt) => {
              const input = await callbacks.onPrompt(prompt);
              if (/^https?:\/\//i.test(input.trim())) {
                const callback = new URL(input.trim());
                if (!state || callback.searchParams.get("state") !== state) {
                  throw new Error("OAuth callback state mismatch");
                }
                const code = callback.searchParams.get("code");
                if (!code || callback.searchParams.has("error")) {
                  throw new Error("OAuth callback did not contain a code");
                }
                return code;
              }
              return input;
            },
          });
          return await accounts.remember(credential, await identify(credential, callbacks.signal));
        } catch {
          if (callbacks.signal?.aborted) throw new Error("Antigravity login cancelled.");
          throw new Error(
            "Antigravity login or secure account save failed. No token details were printed; retry /login antigravity.",
          );
        }
      },
      refreshToken: async (_credential, signal) => {
        const active = await accounts.acquire("", new Set(), signal);
        return { ...active.credential, poolAccountId: active.id };
      },
    },
    streamSimple: createRotatingStream(
      baseConfig.streamSimple!,
      accounts,
      createAssistantMessageEventStream,
      async (account, model, signal, reasoning) => {
        const cached = catalogs.get(account.id);
        const freshCache =
          cached && cached.access === account.credential.access && Date.now() - cached.fetchedAt < CATALOG_TTL_MS
            ? cached
            : undefined;
        let provider = freshCache?.provider;
        let runtimeIds = freshCache?.runtimeIds ?? [];
        let enums = freshCache?.enums;
        let models = freshCache?.models;
        if (!freshCache) {
          provider = createIsolatedAccountProvider();
          const credential = account.credential;
          let refreshed = false;
          for (let attempt = 1; attempt <= 3 && !refreshed && !models?.length; attempt++) {
            if (attempt > 1) await pause(attempt * 2_000, signal);
            const catalogSignal = signal
              ? AbortSignal.any([signal, AbortSignal.timeout(15_000)])
              : AbortSignal.timeout(15_000);
            models = await provider.refreshModels!({
              allowNetwork: true,
              credential: { type: "oauth", ...credential },
              stored: undefined,
              signal: catalogSignal,
              publish: async ({ persist }) => {
                refreshed = true;
                const snapshot: unknown = persist && Reflect.get(persist, "pi-provider-antigravity");
                if (
                  snapshot &&
                  typeof snapshot === "object" &&
                  "runtimeIds" in snapshot &&
                  Array.isArray(snapshot.runtimeIds)
                ) {
                  runtimeIds = snapshot.runtimeIds.filter((id: unknown): id is string => typeof id === "string");
                }
                if (
                  snapshot &&
                  typeof snapshot === "object" &&
                  "enums" in snapshot &&
                  snapshot.enums &&
                  typeof snapshot.enums === "object"
                ) {
                  enums = snapshot.enums;
                }
                return true;
              },
            });
          }
          if (!refreshed && !models?.length) {
            throw new Error("No fresh account-specific model catalog was retrieved.");
          }
          catalogs.set(account.id, {
            fetchedAt: Date.now(),
            access: credential.access,
            provider,
            runtimeIds,
            enums,
            models: withLongPromptCache(models ?? []),
          });
        }

        const tiered = runtimeIds.some(
          (id) =>
            /-(?:low|medium|high|xhigh|max)$/.test(id) &&
            id.replace(/-(?:low|medium|high|xhigh|max)$/, "") === model.id,
        );
        if (tiered && !runtimeIds.includes(model.id) && !runtimeIds.includes(`${model.id}-${reasoning ?? "high"}`)) {
          return undefined;
        }
        const wireId =
          tiered && runtimeIds.includes(`${model.id}-${reasoning ?? "high"}`)
            ? `${model.id}-${reasoning ?? "high"}`
            : model.id;
        if (enums && !Object.hasOwn(enums, wireId)) return undefined;

        const candidate = models?.find((item) => item.id === model.id);
        const accountModel = candidate && (!candidate.type || candidate.type === "chat") ? candidate : undefined;
        const thinkingLevelMap = {
          ...accountModel?.thinkingLevelMap,
          ...(reasoning ? { [reasoning]: reasoning } : {}),
        };

        return (requested, context, options) => {
          const effectiveModel = { ...requested, ...accountModel, thinkingLevelMap };
          const biliArmed = Boolean(Reflect.get(globalThis, Symbol.for("billion-context.native-intercept-state")));
          const biliHeaders: Record<string, string> = {};
          if (biliArmed) {
            biliHeaders["x-bili-plugin"] = "pi";
            if (options?.sessionId && options.sessionId.trim()) {
              biliHeaders["x-bili-plugin-conversation"] = options.sessionId.trim();
            }
            if (
              typeof effectiveModel.contextWindow === "number" &&
              Number.isFinite(effectiveModel.contextWindow) &&
              effectiveModel.contextWindow > 0
            ) {
              biliHeaders["x-bili-plugin-context-window"] = String(Math.floor(effectiveModel.contextWindow));
            }
            if (
              typeof effectiveModel.maxTokens === "number" &&
              Number.isFinite(effectiveModel.maxTokens) &&
              effectiveModel.maxTokens > 0
            ) {
              biliHeaders["x-bili-plugin-max-output"] = String(Math.floor(effectiveModel.maxTokens));
            }
            if (wireId) biliHeaders["x-bili-plugin-model"] = wireId;
          }

          return withSignatureRepair(
            (mutate) =>
              provider!.streamSimple!(
                effectiveModel,
                requested.id.startsWith("claude-") ? closeClaudeToolCalls(context) : context,
                {
                  ...options,
                  headers: biliArmed ? { ...biliHeaders, ...options?.headers } : options?.headers,
                  onPayload: async (payload, selected) => {
                    const replacement = await options?.onPayload?.(payload, selected);
                    const outgoing = replacement === undefined ? payload : replacement;
                    const grouped = requested.id.startsWith("claude-")
                      ? groupClaudeToolResults(outgoing)
                      : outgoing;
                    if (requested.id.startsWith("claude-")) validateClaudeToolResults(grouped);
                    return mutate(sanitizePayload(grouped, options?.sessionId));
                  },
                },
              ),
            createAssistantMessageEventStream,
          );
        };
      },
    ),
    refreshModels: async (context) => {
      type RefreshCtx = Parameters<NonNullable<ProviderConfig["refreshModels"]>>[0];
      const wrapRefreshContext = (extra: Partial<RefreshCtx>): RefreshCtx => ({
        ...context,
        ...extra,
        stored:
          context.stored && Array.isArray(context.stored.models)
            ? { ...context.stored, models: withLongPromptCache([...context.stored.models]) }
            : context.stored,
        publish: (publication) =>
          context.publish(
            publication?.persist && Array.isArray(publication.persist.models)
              ? {
                  ...publication,
                  persist: {
                    ...publication.persist,
                    models: withLongPromptCache([...publication.persist.models]),
                  },
                }
              : publication,
          ),
      });
      if (!context.allowNetwork || !context.credential) {
        return withLongPromptCache(await baseConfig.refreshModels!(wrapRefreshContext({ allowNetwork: false })));
      }
      catalogs.clear();
      const active = await accounts.acquire("", new Set(), context.signal);
      return withLongPromptCache(
        await baseConfig.refreshModels!(
          wrapRefreshContext({ credential: { type: "oauth", ...active.credential } }),
        ),
      );
    },
  });

  // Register /antigravity command and web search tool directly on `pi` (zero Proxy interception).
  const handleAntigravityUsage = async (ctx: ExtensionCommandContext) => {
    try {
      await requirePiLogin(ctx);
      ctx.ui.notify(await accountUsage(accounts, ctx.signal), "info");
    } catch (error) {
      ctx.ui.notify(
        error instanceof VaultDomainError
          ? error.message
          : "Could not retrieve account-specific quota; no credentials were printed.",
        "error",
      );
    }
  };

  if (customCollected) {
    for (const { name, command } of customCollected.commands) {
      pi.registerCommand(name, {
        ...command,
        handler: async (args, ctx) => {
          const subcommand = args.trim().split(/\s+/)[0]?.toLowerCase();
          if (name === "antigravity") {
            if (subcommand === "usage") {
              await handleAntigravityUsage(ctx);
              return;
            }
            if (subcommand === "settings" || subcommand === "setting") {
              ctx.ui.notify(
                "The single-account quota footer is disabled while pooling. Use /ag-accounts for account settings and /antigravity usage for a fresh account-specific quota.",
                "info",
              );
              return;
            }
          }
          await command.handler(args, withPooledCredentials(ctx, accounts));
        },
      });
    }
    for (const tool of customCollected.tools) {
      pi.registerTool({
        ...tool,
        execute: (id, params, signal, update, ctx) =>
          tool.execute(id, params, signal, update, withPooledCredentials(ctx, accounts)),
      });
    }
  } else if (firstPartyInstance) {
    const commands = firstPartyInstance.commands;
    pi.registerCommand("antigravity", {
      description: "Antigravity quota, models and settings",
      getArgumentCompletions: (prefix) => commands.complete(prefix),
      handler: async (args: string, ctx: ExtensionCommandContext) => {
        const subcommand = args.trim().split(/\s+/)[0]?.toLowerCase();
        if (subcommand === "usage") {
          await handleAntigravityUsage(ctx);
          return;
        }
        if (subcommand === "settings" || subcommand === "setting") {
          ctx.ui.notify(
            "The single-account quota footer is disabled while pooling. Use /ag-accounts for account settings and /antigravity usage for a fresh account-specific quota.",
            "info",
          );
          return;
        }
        await commands.handle(args, withPooledCredentials(ctx, accounts));
      },
    });
    // Register first-party web search tool with pooled credentials.
    registerWebSearchTool({
      registerTool(tool: Parameters<ExtensionAPI["registerTool"]>[0]) {
        pi.registerTool({
          ...tool,
          execute: (id, params, signal, update, ctx) =>
            tool.execute(id, params, signal, update, withPooledCredentials(ctx, accounts)),
        });
      },
    } as unknown as ExtensionAPI);
  }

  dashboard = new QuotaDashboard(
    accounts,
    new UsageStore(join(directory, "antigravity-accounts", "usage.db")),
    effectiveBase,
  );

  pi.on("session_start", (_event, ctx) => {
    latestContext = ctx;
    void dashboard!.start(ctx);
    paint();
  });
  pi.on("model_select", (_event, ctx) => {
    latestContext = ctx;
    dashboard!.attach(ctx);
    paint();
  });
  pi.on("agent_start", () => {
    dashboard!.pause();
  });
  pi.on("agent_settled", (_event, ctx) => {
    latestContext = ctx;
    paint();
    void dashboard!.settled(ctx);
  });
  pi.on("session_shutdown", () => {
    dashboard!.close();
    latestContext = undefined;
  });
  pi.on("cache_warming_decision", (event, ctx) => {
    if (ctx.model?.provider !== PROVIDER || event.action === "warm") return;
    const tokens = ctx.getContextUsage()?.tokens ?? 0;
    if (tokens >= 32_000) return { action: "warm" };
  });

  pi.registerCommand("ag-accounts", {
    description:
      "One-shot account quota report and idle-group clock check; prime, auto on|off, use/remove <number>, rotation on|off, import, status",
    getArgumentCompletions: (prefix) => {
      const [action = "", partial, ...extra] = prefix.trimStart().split(/\s+/);
      if (partial === undefined) {
        const actions: [string, string][] = [
          ["usage", "Show quotas and check idle groups"],
          ["list", "Show all-account quotas"],
          ["status", "Show accounts, cooldowns and help"],
          ["use", "Select a saved account"],
          ["remove", "Confirm removal of a saved account"],
          ["rotation", "Enable or disable quota failover"],
          ["prime", "Start idle clocks with minimal requests"],
          ["auto", "Enable or disable automatic priming"],
          ["import", "Import the initial Pi login"],
          ["help", "Show command help"],
        ];
        return actions
          .filter(([value]) => value.startsWith(action.toLowerCase()))
          .map(([value, description]) => ({
            value: ["use", "remove", "rotation", "prime", "auto"].includes(value) ? `${value} ` : value,
            label: value,
            description,
          }));
      }
      if (extra.length) return null;
      const values: { value: string; label?: string; description: string }[] =
        action === "auto" || action === "rotation"
          ? ["on", "off"].map((value) => ({ value, description: `${action} ${value}` }))
          : action === "prime"
            ? [
                {
                  value: "retry",
                  description: "Allow another attempt; previous requests may have consumed quota",
                },
              ]
            : action === "use" || action === "remove"
              ? cachedQuotaRows(accounts, dashboard!.store).flatMap((account, index) =>
                  action === "use" && account.disabled
                    ? []
                    : [
                        {
                          value: String(index + 1),
                          label: `${index + 1} · ${cleanText(account.label, "Account")}`,
                          description: `${
                            account.closedByGoogle
                              ? "closed by Google (ToS) · "
                              : account.disabled
                                ? "login required · "
                                : ""
                          }${formatQuotaPreview(account.quota)}`,
                        },
                      ],
                )
              : [];
      const matches = values
        .filter((item) => item.value.startsWith(partial))
        .map((item) => ({ ...item, label: item.label ?? item.value, value: `${action} ${item.value}` }));
      return matches.length ? matches : null;
    },
    handler: async (args, ctx) => {
      const [action = "", ...rest] = args.trim().split(/\s+/);
      try {
        if (action === "use") await accounts.use(rest.join(" "));
        else if (action === "remove") {
          if (!ctx.hasUI) throw new Error("Remove accounts interactively so the local deletion can be confirmed.");
          if (
            !(await ctx.ui.confirm(
              "Forget pool account?",
              "This removes its saved pool tokens, not Google's authorization or Pi's separate login.",
            ))
          ) {
            return;
          }
          await accounts.remove(rest.join(" "));
        } else if (action === "rotation") {
          if (rest[0] !== "on" && rest[0] !== "off") throw new Error("Use /ag-accounts rotation on or off.");
          await accounts.setRotation(rest[0] === "on");
        } else if (action === "import") {
          await accounts.importCurrent(() => {
            const credential = readStoredCredential(PROVIDER, join(directory, "auth.json"));
            return credential?.type === "oauth" ? (credential as Credentials) : undefined;
          }, ctx.signal);
        } else if (["", "list", "usage"].includes(action)) {
          await dashboard!.show(ctx);
          return;
        } else if (action === "hide") {
          dashboard!.hide(ctx);
          return;
        } else if (action === "prime") {
          if (rest[0] === "retry") await dashboard!.retry(ctx);
          else if (rest.length) throw new VaultDomainError("Use /ag-accounts prime or prime retry.");
          else await dashboard!.prime(ctx);
          return;
        } else if (action === "auto") {
          if (rest[0] !== "on" && rest[0] !== "off") {
            throw new VaultDomainError("Use /ag-accounts auto on or off.");
          }
          await dashboard!.setAuto(ctx, rest[0] === "on");
          return;
        } else if (action !== "status" && action !== "help") {
          throw new Error("Unknown command. Run /ag-accounts status for help.");
        }
        if (action === "use" || action === "import") {
          await ctx.modelRegistry.refresh({ providers: [PROVIDER], force: true });
        }
        ctx.ui.notify(accounts.summary(), "info");
      } catch (error) {
        if (!ctx.isIdle()) return;
        ctx.ui.notify(
          error instanceof VaultDomainError ||
            (error instanceof Error &&
              /^(Account not found|That account|Use \/ag-accounts|No existing OAuth|Unknown command|Remove accounts|Import is only)/.test(
                error.message,
              ))
            ? error.message
            : "Antigravity account operation failed. Check the private vault, connectivity, or log in again; no credentials were printed.",
          "error",
        );
      }
    },
  });
}

export default function piAntigravity(pi: ExtensionAPI): void {
  installAccounts(pi);
}
