import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type Api, type Model } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime, type ExtensionAPI, type ExtensionFactory, type ExtensionCommandContext, type ExtensionToolContext, type ProviderConfig } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { installAccounts } from "../index.ts";
import { AccountPool } from "../src/pool.ts";
import { Vault } from "../src/store.ts";

const credential = {
  access: JSON.stringify({ token: "fake-token", projectId: "fake-project" }),
  refresh: "fake-refresh",
  expires: Date.now() + 3_600_000,
};

test("Pi runtime requires its OAuth login even when the account pool is populated", async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "ag-runtime-auth-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const authPath = join(directory, "auth.json");
  writeFileSync(authPath, JSON.stringify({ antigravity: { type: "oauth", ...credential } }), { mode: 0o600 });
  const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  const vault = new Vault(join(directory, "antigravity-accounts", "vault.db"));
  const pool = new AccountPool(vault, async () => { throw new Error("unexpected refresh"); });
  await pool.remember(credential, { subject: "fake-subject", label: "fake account" });

  const model = { id: "fake-model", name: "Fake", api: "test-api", provider: "antigravity", baseUrl: "https://example.invalid", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 } as Model<Api>;
  let streamCalls = 0;
  let receivedKey: string | undefined;
  const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
  let toolCredential: string | undefined;
  let quotaFetches = 0;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    assert.ok(String(url).endsWith("/v1internal:retrieveUserQuotaSummary"));
    quotaFetches++;
    return Response.json({ groups: [] });
  });
  const base: ExtensionFactory = pi => {
    pi.registerCommand("antigravity", { description: "test", handler: async () => {} });
    pi.registerTool({
      name: "fake_search", label: "search", description: "test", parameters: Type.Object({}),
      execute: async (_id, _params, _signal, _update, ctx) => {
        toolCredential = await ctx.modelRegistry.getApiKeyForProvider("antigravity");
        return { content: [], details: {} };
      },
    });
    pi.registerProvider("antigravity", {
    api: "test-api", baseUrl: "https://example.invalid", models: [],
    oauth: { name: "Antigravity", login: async () => credential, refreshToken: async () => { throw new Error("unexpected refresh"); }, getApiKey: c => c.access },
    refreshModels: async () => [model],
    streamSimple: (model, _context, options) => {
      streamCalls++;
      receivedKey = options?.apiKey;
      const stream = createAssistantMessageEventStream();
      const message = { role: "assistant" as const, content: [], api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop" as const, timestamp: Date.now() };
      stream.push({ type: "done", reason: "stop", message });
      stream.end();
      return stream;
    },
    });
  };
  const pi = {
    registerProvider: (name: string, config: ProviderConfig) => runtime.registerProvider(name, config),
    registerCommand(name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) { commands.set(name, command); },
    registerTool(tool: Parameters<ExtensionAPI["registerTool"]>[0]) { tools.set(tool.name, tool); },
    on() { return () => {}; },
  } as unknown as ExtensionAPI;
  installAccounts(pi, base, directory);
  const context = { messages: [] };
  const notifications: string[] = [];
  const extensionContext = {
    modelRegistry: new ModelRegistry(runtime), model, hasUI: true, mode: "rpc", isIdle: () => true,
    signal: new AbortController().signal,
    ui: { notify: (message: string) => notifications.push(message), setStatus() {}, setWidget() {}, confirm: async () => true },
  } as unknown as ExtensionCommandContext;
  const runUsage = async () => {
    await commands.get("antigravity")!.handler("usage", extensionContext);
    await commands.get("ag-accounts")!.handler("usage", extensionContext);
  };
  const runSearch = async () => {
    toolCredential = undefined;
    await tools.get("fake_search")!.execute("test", {}, undefined, undefined, extensionContext as unknown as ExtensionToolContext);
  };

  assert.equal((await runtime.getAuth(model))?.auth.apiKey, credential.access);
  const first = await runtime.streamSimple(model, context).result();
  assert.equal(first.stopReason, "stop");
  assert.equal(streamCalls, 1);
  assert.equal(receivedKey, credential.access);
  // The quota commands gate on Pi's provider status, which the registration's availability pass fills in.
  await runtime.refresh({ allowNetwork: false });
  assert.equal(runtime.getProviderAuthStatus("antigravity").configured, true, "logged in before quota is requested");
  await runUsage();
  assert.equal(quotaFetches, 2, "both quota commands fetch while logged in");
  await runSearch();
  assert.equal(toolCredential, credential.access, "the wrapped tool receives the pooled credential while logged in");

  await runtime.logout("antigravity");
  assert.equal(vault.read().accounts.length, 1);
  assert.equal(await runtime.getAuth(model), undefined);
  const afterLogout = await runtime.streamSimple(model, context).result();
  assert.equal(afterLogout.stopReason, "error");
  assert.match(afterLogout.errorMessage ?? "", /Provider is not configured: antigravity/);
  assert.equal(streamCalls, 1, "provider stream must not run without Pi's root login");
  await runUsage();
  assert.equal(quotaFetches, 2, "neither quota command fetches after logout");
  await runSearch();
  assert.equal(toolCredential, undefined, "the wrapped tool must not resolve pool credentials after logout");
  assert.equal(vault.read().accounts.length, 1, "logout retains the saved pool account");
  assert.ok(notifications.length > 0);
});
