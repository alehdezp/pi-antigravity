import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type Api, type AssistantMessageEvent, type Model, type OAuthCredentials, type OAuthLoginCallbacks, type TranscriptContext } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionFactory, ExtensionCommandContext, ExtensionToolContext, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, Editor, SelectList, type TUI } from "@earendil-works/pi-tui";
import { installAccounts } from "../index.ts";
import { Vault } from "../src/store.ts";
import { AccountPool } from "../src/pool.ts";
import { UsageStore } from "../src/store.ts";
import { withCommandArguments } from "../command-argument-completion.ts";

const credential = (name: string): OAuthCredentials => ({ access: JSON.stringify({ token: `fake-token-${name}`, projectId: `fake-project-${name}` }), refresh: `fake-refresh-${name}`, expires: Date.now() + 3_600_000 });
const callbacks: OAuthLoginCallbacks = { onAuth() {}, onDeviceCode() {}, onSelect: async () => undefined, onPrompt: async () => "fake-code", onProgress() {} };
const context = { messages: [{ role: "user", content: "hello", timestamp: Date.now() }] } as unknown as TranscriptContext;

type Handler = (event: unknown, ctx: ExtensionCommandContext) => unknown;
function harness(t: { after: (callback: () => void) => void }, factory?: ExtensionFactory) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "ag-integration-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const providers = new Map<string, ProviderConfig>();
  const commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  const tools = new Map<string, Parameters<ExtensionAPI["registerTool"]>[0]>();
  const handlers = new Map<string, Handler[]>();
  const notifications: string[] = [];
  let rawApiKeyCalls = 0;
  const pi = {
    registerProvider(name: string, config: ProviderConfig) { assert.equal(providers.has(name), false); providers.set(name, config); },
    registerCommand(name: string, command: Parameters<ExtensionAPI["registerCommand"]>[1]) { commands.set(name, command); },
    registerTool(tool: Parameters<ExtensionAPI["registerTool"]>[0]) { tools.set(tool.name, tool); },
    on(event: string, handler: Handler) { handlers.set(event, [...(handlers.get(event) || []), handler]); return () => {}; },
  } as unknown as ExtensionAPI;
  installAccounts(pi, factory, directory);
  const vault = new Vault(join(directory, "antigravity-accounts", "vault.db"));
  const pool = new AccountPool(vault, async c => c);
  const ctx = {
    hasUI: true, mode: "tui", signal: new AbortController().signal, isIdle: () => true,
    model: { provider: "antigravity", id: "gemini-test" },
    ui: { notify: (message: string) => notifications.push(message), setStatus() {}, setWidget() {}, confirm: async () => true },
    modelRegistry: { getProviderAuthStatus: () => ({ configured: true }), getApiKeyForProvider: async () => { rawApiKeyCalls++; return credential("root").access; }, refresh: async () => {} },
  } as unknown as ExtensionCommandContext;
  const command = (args: string) => commands.get("ag-accounts")!.handler(args, ctx);
  const remember = (name: string) => pool.remember(credential(name), { subject: `subject-${name}`, label: `${name}@example.invalid` });
  return { directory, providers, commands, tools, handlers, notifications, ctx, command, vault, pool, remember, rawApiKeyCalls: () => rawApiKeyCalls };
}

function fakeBase(overrides: Partial<ProviderConfig> = {}, extra?: (pi: ExtensionAPI) => void): ExtensionFactory {
  return pi => {
    pi.registerProvider("antigravity", {
      api: "test-api", baseUrl: "https://example.invalid", models: [],
      oauth: { name: "Antigravity", login: async () => credential("new"), refreshToken: async () => credential("root-refreshed"), getApiKey: c => c.access },
      streamSimple: () => createAssistantMessageEventStream(),
      refreshModels: async () => [], ...overrides,
    });
    extra?.(pi);
  };
}

test("pinned provider registers once and preserves its commands and web search tool", t => {
  const h = harness(t);
  assert.ok(h.providers.get("antigravity")!.oauth);
  assert.ok(h.commands.has("antigravity")); assert.ok(h.commands.has("ag-accounts"));
  assert.ok(h.tools.has("antigravity_websearch"));
});

test("repeated OAuth login remembers identities and does not lose earlier accounts", async t => {
  let next = "A";
  t.mock.method(globalThis, "fetch", async () => Response.json({ sub: `subject-${next}`, email: `${next}@example.invalid`, email_verified: true }));
  const h = harness(t, fakeBase({ oauth: { name: "Antigravity", login: async () => credential(next), refreshToken: async c => c, getApiKey: c => c.access } }));
  await h.providers.get("antigravity")!.oauth!.login(callbacks); next = "B";
  await h.providers.get("antigravity")!.oauth!.login(callbacks);
  assert.equal(h.vault.read().accounts.length, 2);
  assert.equal(h.vault.read().managed, true);
});

test("OAuth chooser retains consent, state-checks callback URL and extracts only its code", async t => {
  let authUrl = "";
  const h = harness(t, fakeBase({ oauth: {
    name: "Antigravity", getApiKey: c => c.access, refreshToken: async c => c,
    login: async cb => {
      cb.onAuth({ url: "https://accounts.google.com/o/oauth2/auth?state=expected&prompt=consent" });
      assert.equal(await cb.onPrompt({ message: "code" }), "checked-code");
      return credential("A");
    },
  } }));
  t.mock.method(globalThis, "fetch", async () => Response.json({ sub: "subject-A" }));
  await h.providers.get("antigravity")!.oauth!.login({ ...callbacks, onAuth: ({ url }) => { authUrl = url; }, onPrompt: async () => "https://antigravity.google/oauth-callback?state=expected&code=checked-code" });
  assert.equal(new URL(authUrl).searchParams.get("prompt"), "consent select_account");
  await assert.rejects(h.providers.get("antigravity")!.oauth!.login({ ...callbacks, onPrompt: async () => "https://antigravity.google/oauth-callback?state=wrong&code=checked-code" }), /login or secure account save failed/);
});

test("Pi refresh uses vault's current credential, never replays a stale root token", async t => {
  let baseRefreshCalls = 0;
  const h = harness(t, fakeBase({ oauth: { name: "Antigravity", login: async () => credential("new"), refreshToken: async () => { baseRefreshCalls++; return credential("bad-root"); }, getApiKey: c => c.access } }));
  await h.remember("A"); await h.remember("B");
  const result = await h.providers.get("antigravity")!.oauth!.refreshToken(credential("stale-root"), new AbortController().signal);
  assert.equal(result.access, credential("B").access);
  assert.equal(baseRefreshCalls, 0);
});

test("empty initialized pool does not revive root auth or import a substituted account", async t => {
  let baseRefreshCalls = 0; let baseStreamCalls = 0;
  const h = harness(t, fakeBase({
    oauth: { name: "Antigravity", login: async () => credential("new"), refreshToken: async () => { baseRefreshCalls++; return credential("root"); }, getApiKey: c => c.access },
    streamSimple: () => { baseStreamCalls++; return createAssistantMessageEventStream(); },
  }));
  await h.remember("A"); await h.command("import");
  assert.match(h.notifications.at(-1)!, /Import is only/); assert.equal(h.rawApiKeyCalls(), 0);
  await h.command("remove 1");
  assert.equal(h.vault.read().managed, true); assert.equal(h.vault.read().accounts.length, 0);
  await assert.rejects(h.providers.get("antigravity")!.oauth!.refreshToken(credential("stale-root"), new AbortController().signal), /No eligible/);
  const stream = h.providers.get("antigravity")!.streamSimple!({ api: "test-api", provider: "antigravity", id: "model" } as Model<Api>, context);
  const events: AssistantMessageEvent[] = []; for await (const e of stream) events.push(e);
  assert.equal(events.at(-1)!.type, "error"); assert.equal(baseStreamCalls, 0); assert.equal(baseRefreshCalls, 0);
});

test("search context uses active account; pooled quota coordinator is suppressed", async t => {
  let eventCalls = 0; let seen: string | undefined;
  const h = harness(t, fakeBase({}, pi => {
    pi.on("agent_settled", () => { eventCalls++; });
    pi.registerCommand("antigravity", { description: "fake", handler: async (_args, ctx) => { seen = await ctx.modelRegistry.getApiKeyForProvider("antigravity"); } });
    pi.registerTool({ name: "fake_search", label: "search", description: "test", parameters: Type.Object({}), execute: async (_id, _params, _signal, _update, ctx) => { seen = await ctx.modelRegistry.getApiKeyForProvider("antigravity"); return { content: [], details: {} }; } });
  }));
  await h.remember("A"); await h.remember("B"); await h.command("use 1");
  await h.commands.get("antigravity")!.handler("models", h.ctx); assert.equal(seen, credential("A").access);
  await h.tools.get("fake_search")!.execute("id", {}, undefined, undefined, h.ctx as unknown as ExtensionToolContext); assert.equal(seen, credential("A").access);
  for (const handler of h.handlers.get("agent_settled") || []) await handler({}, h.ctx);
  assert.equal(eventCalls, 0); assert.equal(h.rawApiKeyCalls(), 2);
});

test("quota responses stay bound to their account even during a concurrent switch", async t => {
  const h = harness(t);
  await h.remember("A"); await h.remember("B"); await h.command("use 1");
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let fetched!: () => void; const started = new Promise<void>(resolve => { fetched = resolve; });
  t.mock.method(globalThis, "fetch", async (_url: string | URL | Request, init?: RequestInit) => {
    const authorization = new Headers(init?.headers).get("Authorization");
    if (authorization === "Bearer fake-token-A") { fetched(); await gate; }
    return Response.json({ groups: [{ displayName: "Gemini", buckets: [{ window: "5h", remainingFraction: authorization === "Bearer fake-token-A" ? 0.1 : 0.9 }] }] });
  });
  const first = h.commands.get("antigravity")!.handler("usage", h.ctx); await started;
  await h.command("use 2"); await h.commands.get("antigravity")!.handler("usage", h.ctx); release(); await first;
  assert.ok(h.notifications.some(n => n.startsWith("A@example.invalid") && n.includes("10% left")));
  assert.ok(h.notifications.some(n => n.startsWith("B@example.invalid") && n.includes("90% left")));
});

test("real pinned provider HTTP429 envelope drives A to B without duplicate stream output", async t => {
  const h = harness(t); const a = await h.remember("A"); await h.remember("B"); await h.command("use 1");
  const requests: string[] = [];
  const enums: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url); const authorization = new Headers(init?.headers).get("Authorization") || "";
    if (path.includes("fetchAvailableModels")) return Response.json({ models: { "gemini-test": { model: authorization.endsWith("-A") ? "MODEL_A" : "MODEL_B", displayName: "Test", maxTokens: 100000, maxOutputTokens: 1000, supportsThinking: false } } });
    assert.ok(path.endsWith("/v1internal:streamGenerateContent?alt=sse")); requests.push(authorization);
    enums.push(JSON.parse(String(init?.body)).request.labels.model_enum);
    if (authorization === "Bearer fake-token-A") return Response.json({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "You have exhausted your capacity on this model. Your quota will reset after 1h2m3s.", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED" }] } }, { status: 429 });
    return new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}}\n\n', { headers: { "Content-Type": "text/event-stream" } });
  });
  const models = await h.providers.get("antigravity")!.refreshModels!({ allowNetwork: true, credential: { type: "oauth", ...credential("stale") }, stored: undefined, signal: new AbortController().signal, publish: async () => true });
  assert.equal(models.length, 1);
  const events: AssistantMessageEvent[] = [];
  for await (const event of h.providers.get("antigravity")!.streamSimple!(models[0] as Model<Api>, context)) events.push(event);
  assert.deepEqual(requests, ["Bearer fake-token-A", "Bearer fake-token-B"]);
  assert.deepEqual(enums, ["MODEL_A", "MODEL_B"], "each attempt must use its own account's wire enum, not the foreground catalog");
  assert.equal(events.filter(e => e.type === "start").length, 1); assert.equal(events.filter(e => e.type === "done").length, 1);
  assert.equal(events.filter(e => e.type === "error").length, 0);
  const until = h.vault.read().accounts.find(item => item.id === a.poolAccountId)!.cooldowns["gemini-test"]!;
  assert.ok(until > Date.now() + 3_720_000 && until <= Date.now() + 3_724_000);
});

test("uninitialized wrapper never refreshes or streams the independent root credential", async t => {
  let refreshCalls = 0; let streamCalls = 0;
  const h = harness(t, fakeBase({
    oauth: { name: "Antigravity", login: async () => credential("new"), refreshToken: async () => { refreshCalls++; return credential("new-root"); }, getApiKey: c => c.access },
    streamSimple: () => { streamCalls++; return createAssistantMessageEventStream(); },
  }));
  await assert.rejects(h.providers.get("antigravity")!.oauth!.refreshToken(credential("root"), new AbortController().signal), /No eligible/);
  for await (const _event of h.providers.get("antigravity")!.streamSimple!({ api: "test-api", provider: "antigravity", id: "model" } as Model<Api>, context)) {}
  assert.equal(refreshCalls, 0); assert.equal(streamCalls, 0);
});

test("initial import verifies fresh identity, is initial-only and never rotates an expired seed", async t => {
  let refreshCalls = 0; let lookups = 0;
  t.mock.method(globalThis, "fetch", async () => { lookups++; return Response.json({ sub: "subject-root" }); });
  const h = harness(t, fakeBase({ oauth: { name: "Antigravity", login: async () => credential("new"), refreshToken: async () => { refreshCalls++; return credential("rotated"); }, getApiKey: c => c.access } }));
  writeFileSync(join(h.directory, "auth.json"), JSON.stringify({ antigravity: { type: "oauth", ...credential("root"), expires: 0 } }), { mode: 0o600 });
  await h.command("import");
  assert.match(h.notifications.at(-1)!, /expired or nearly expired/);
  assert.equal(h.vault.read().managed, false); assert.equal(refreshCalls, 0); assert.equal(lookups, 0);
  writeFileSync(join(h.directory, "auth.json"), JSON.stringify({ antigravity: { type: "oauth", ...credential("root") } }), { mode: 0o600 });
  await Promise.all([h.command("import"), h.command("import")]);
  assert.equal(h.vault.read().managed, true); assert.equal(h.vault.read().accounts.length, 1); assert.equal(lookups, 1);
  assert.equal(h.rawApiKeyCalls(), 0); assert.equal(refreshCalls, 0);
});

for (const mode of ["cold", "wrong-account", "rotation-off"] as const) {
  test(`Argon uses only the account that advertises it (${mode} foreground catalog)`, async t => {
    const h = harness(t);
    const a = await h.remember("A"); await h.remember("B"); const c = await h.remember("C");
    await h.command("use 1");
    if (mode === "rotation-off") await h.command("rotation off");
    const generated: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("Authorization") || "";
      if (String(url).includes("fetchAvailableModels")) {
        const argon = authorization === "Bearer fake-token-C";
        return Response.json({ models: { [argon ? "gemini-4-argon" : "gemini-test"]: { model: argon ? "MODEL_ARGON_C" : "MODEL_OTHER", displayName: "Test", maxTokens: 100000, maxOutputTokens: 1000, supportsThinking: false } } });
      }
      assert.ok(String(url).endsWith("/v1internal:streamGenerateContent?alt=sse"));
      generated.push(authorization);
      const body = JSON.parse(String(init?.body));
      assert.equal(authorization, "Bearer fake-token-C");
      assert.equal(body.model, "gemini-4-argon");
      assert.equal(body.request.labels.model_enum, "MODEL_ARGON_C");
      return new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}}\n\n', { headers: { "Content-Type": "text/event-stream" } });
    });
    const provider = h.providers.get("antigravity")!;
    if (mode === "wrong-account") await provider.refreshModels!({ allowNetwork: true, credential: { type: "oauth", ...credential("A") }, stored: undefined, signal: new AbortController().signal, publish: async () => true });
    const argon = { id: "gemini-4-argon", api: "antigravity-api", provider: "antigravity", maxTokens: 10, contextWindow: 100000, reasoning: false, input: ["text"] } as Model<Api>;
    const result = await provider.streamSimple!(argon, context).result();
    if (mode === "rotation-off") {
      assert.equal(result.stopReason, "error"); assert.match(result.errorMessage!, /selected Antigravity account does not offer/);
      assert.deepEqual(generated, []); assert.equal(h.vault.read().selectedId, a.poolAccountId);
    } else {
      assert.equal(result.stopReason, "stop"); assert.deepEqual(generated, ["Bearer fake-token-C"]);
      assert.equal(h.vault.read().selectedId, c.poolAccountId);
    }
    assert.ok(h.vault.read().accounts.every(account => Object.keys(account.cooldowns).length === 0), "missing-model accounts are not quota-exhausted");
  });
}

test("an unavailable catalog is re-read three times on the same account, then fails closed without generation or trying another account", async t => {
  const h = harness(t); const a = await h.remember("A"); await h.remember("B"); await h.command("use 1");
  const fetched: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    assert.ok(String(url).includes("fetchAvailableModels"), "a failed catalog must never reach generation");
    fetched.push(new Headers(init?.headers).get("Authorization") || "");
    return Response.json({ error: "fake sensitive body" }, { status: 503 });
  });
  const result = await h.providers.get("antigravity")!.streamSimple!({ id: "gemini-4-argon", api: "antigravity-api", provider: "antigravity" } as Model<Api>, context).result();
  assert.equal(result.stopReason, "error"); assert.match(result.errorMessage!, /account-specific Antigravity model catalog/);
  assert.doesNotMatch(result.errorMessage!, /fake sensitive body/);
  assert.deepEqual(fetched, ["Bearer fake-token-A", "Bearer fake-token-A", "Bearer fake-token-A"]);
  assert.equal(h.vault.read().selectedId, a.poolAccountId);
});

test("a transient catalog failure is retried on the same account and the turn proceeds", async t => {
  const h = harness(t); const a = await h.remember("A"); await h.remember("B"); await h.command("use 1");
  const fetched: string[] = [];
  let catalogCalls = 0;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    fetched.push(`${String(url).includes("fetchAvailableModels") ? "catalog" : "generate"} ${new Headers(init?.headers).get("Authorization")}`);
    if (String(url).includes("fetchAvailableModels")) {
      if (++catalogCalls === 1) return Response.json({ error: "transient" }, { status: 503 });
      return Response.json({ models: { "gemini-4-argon": { model: "MODEL_ARGON_C", displayName: "Test", maxTokens: 100000, maxOutputTokens: 1000, supportsThinking: false } } });
    }
    return new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}}\n\n', { headers: { "Content-Type": "text/event-stream" } });
  });
  const result = await h.providers.get("antigravity")!.streamSimple!({ id: "gemini-4-argon", api: "antigravity-api", provider: "antigravity", maxTokens: 10, contextWindow: 100000, reasoning: false, input: ["text"] } as Model<Api>, context).result();
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(fetched, ["catalog Bearer fake-token-A", "catalog Bearer fake-token-A", "generate Bearer fake-token-A"]);
  assert.equal(h.vault.read().selectedId, a.poolAccountId);
});

for (const mode of ["hidden-sort", "missing-enum", "all-missing"] as const) {
  test(`the pinned resolver, not the curated public list, determines compatibility (${mode})`, async t => {
    const h = harness(t); const a = await h.remember("A"); await h.remember("B"); await h.command("use 1");
    const before = h.vault.read(); const generated: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const authorization = new Headers(init?.headers).get("Authorization") || "";
      if (String(url).includes("fetchAvailableModels")) {
        const enumAvailable = mode === "hidden-sort" || mode === "missing-enum" && authorization.endsWith("-B");
        return Response.json({ models: {
          "gemini-test": { model: "MODEL_OTHER", displayName: "Other", maxTokens: 100000, maxOutputTokens: 1000 },
          "gemini-4-argon": { ...(enumAvailable ? { model: "MODEL_ARGON" } : {}), displayName: "Argon", maxTokens: 100000, maxOutputTokens: 1000 },
        }, ...(mode === "hidden-sort" ? { agentModelSorts: [{ groups: [{ modelIds: ["gemini-test"] }] }] } : {}) });
      }
      assert.ok(String(url).endsWith("/v1internal:streamGenerateContent?alt=sse")); generated.push(authorization);
      assert.equal(JSON.parse(String(init?.body)).request.labels.model_enum, "MODEL_ARGON");
      return new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}}\n\n', { headers: { "Content-Type": "text/event-stream" } });
    });
    const model = { id: "gemini-4-argon", api: "antigravity-api", provider: "antigravity", maxTokens: 10, reasoning: false } as Model<Api>;
    const result = await h.providers.get("antigravity")!.streamSimple!(model, context).result();
    if (mode === "all-missing") {
      assert.equal(result.stopReason, "error"); assert.match(result.errorMessage!, /No eligible Antigravity account can serve/);
      assert.doesNotMatch(result.errorMessage!, /Unknown model/); assert.deepEqual(generated, []);
      assert.equal(h.vault.read().selectedId, a.poolAccountId);
      assert.deepEqual(h.vault.read().accounts.map(account => account.lastUsedAt), before.accounts.map(account => account.lastUsedAt));
    } else {
      assert.equal(result.stopReason, "stop");
      assert.deepEqual(generated, [mode === "hidden-sort" ? "Bearer fake-token-A" : "Bearer fake-token-B"]);
    }
    assert.ok(h.vault.read().accounts.every(account => Object.keys(account.cooldowns).length === 0));
  });
}

test("account-specific thinking tiers preserve the requested effort and choose the matching wire enum", async t => {
  const h = harness(t); await h.remember("A"); await h.remember("B");
  let wanted = "low"; const generated: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const account = new Headers(init?.headers).get("Authorization")!.endsWith("-A") ? "A" : "B";
    if (String(url).includes("fetchAvailableModels")) {
      const levels = account === "A" ? ["medium", "high"] : ["low", "high"];
      return Response.json({ models: Object.fromEntries(levels.map(level => [`gemini-4-argon-${level}`, { model: `MODEL_${account}_${level.toUpperCase()}`, displayName: "Argon", maxTokens: 100000, maxOutputTokens: 8192, supportsThinking: true, thinkingLevel: level === "low" ? 1 : level === "medium" ? 2 : 3 }])) });
    }
    assert.ok(String(url).endsWith("/v1internal:streamGenerateContent?alt=sse"));
    generated.push(account); const body = JSON.parse(String(init?.body));
    assert.equal(body.model, `gemini-4-argon-${wanted}`);
    assert.equal(body.request.labels.model_enum, `MODEL_${account}_${wanted.toUpperCase()}`);
    assert.equal(body.request.generationConfig.thinkingConfig.thinkingLevel, wanted.toUpperCase());
    return new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}}\n\n', { headers: { "Content-Type": "text/event-stream" } });
  });
  const model = { id: "gemini-4-argon", api: "antigravity-api", provider: "antigravity", maxTokens: 8192, reasoning: true } as Model<Api>;
  for (const reasoning of ["low", "high"] as const) {
    await h.command("use 1"); generated.length = 0; wanted = reasoning;
    const result = await h.providers.get("antigravity")!.streamSimple!(model, context, { reasoning }).result();
    assert.equal(result.stopReason, "stop");
    assert.deepEqual(generated, [reasoning === "low" ? "B" : "A"]);
  }
});

test("removal during catalog preparation prevents payload dispatch through the real provider", async t => {
  const h = harness(t); await h.remember("A"); await h.remember("B"); await h.command("use 1");
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void; const started = new Promise<void>(resolve => { entered = resolve; });
  let generations = 0;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    if (String(url).includes("fetchAvailableModels")) {
      entered(); await gate;
      return Response.json({ models: { "gemini-test": { model: "MODEL_TEST", displayName: "Test", maxTokens: 100000, maxOutputTokens: 1000 } } });
    }
    generations++; throw Error("unexpected generation");
  });
  const pending = h.providers.get("antigravity")!.streamSimple!({ id: "gemini-test", api: "antigravity-api", provider: "antigravity", maxTokens: 1000 } as Model<Api>, context).result();
  await started;
  try { await h.pool.remove("1"); } finally { release(); }
  const result = await pending;
  assert.equal(result.stopReason, "error"); assert.match(result.errorMessage!, /no longer available/);
  assert.equal(generations, 0); assert.equal(h.vault.read().accounts.length, 1);
});

test("account action autocomplete covers switches, retry and current account numbers without network or side effects", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("autocomplete must not fetch"); });
  const h = harness(t);
  await h.remember("A"); await h.remember("B");
  const complete = h.commands.get("ag-accounts")!.getArgumentCompletions!;
  const values = async (prefix: string) => (await complete(prefix))?.map(item => item.value) ?? [];
  const before = h.vault.read();
  assert.deepEqual(await values(""), ["usage", "list", "status", "use ", "remove ", "rotation ", "prime ", "auto ", "import", "help"]);
  assert.deepEqual(await values("pr"), ["prime "]);
  assert.deepEqual(await values("auto "), ["auto on", "auto off"]);
  assert.deepEqual(await values("rotation of"), ["rotation off"]);
  assert.deepEqual(await values("prime r"), ["prime retry"]);
  assert.deepEqual(await values("use "), ["use 1", "use 2"]);
  assert.deepEqual(await values("remove 2"), ["remove 2"]);
  for (const prefix of ["unknown", "status ", "auto on ", "prime retry extra"]) assert.deepEqual(await values(prefix), []);
  assert.deepEqual(h.vault.read(), before, "completion never changes selection, recency or credentials");
  await h.remember("C");
  assert.deepEqual(await values("use 3"), ["use 3"], "account numbers are read fresh, not captured at registration");
  await h.vault.update(state => { state.accounts[1]!.disabled = true; });
  assert.deepEqual(await values("use "), ["use 1", "use 3"]);
  assert.deepEqual(await values("remove "), ["remove 1", "remove 2", "remove 3"]);
  const inherited = h.commands.get("antigravity")!.getArgumentCompletions!;
  assert.ok((await inherited("ref"))?.some(item => item.value === "refresh"), "upstream completions are preserved");
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(h.notifications, []);
});

test("refreshModels fills missing promptCache.long from short on Gemini models for CacheWarmer", async t => {
  let publishedModels: unknown;
  const fakeModels = [
    { id: "gemini-4-carbon", promptCache: { short: 300 } },
    { id: "claude-opus-5-5", promptCache: { short: 300, long: 3600 } },
  ] as unknown as NonNullable<ProviderConfig["models"]>;
  const h = harness(t, fakeBase({
    refreshModels: async ctx => {
      if (!ctx.allowNetwork) return [...(ctx.stored?.models ?? [])] as NonNullable<ProviderConfig["models"]>;
      await ctx.publish?.({ persist: { models: fakeModels as never } });
      return fakeModels;
    },
  }));
  await h.remember("A");
  const returned = await h.providers.get("antigravity")!.refreshModels!({
    allowNetwork: true,
    credential: { type: "oauth", ...credential("A") },
    publish: async (payload: { persist?: { models?: unknown } | null }) => { publishedModels = payload.persist?.models; return true; },
  } as never) as Array<{ id: string; promptCache?: { short?: number; long?: number } }>;
  assert.deepEqual(returned.map(m => m.promptCache), [{ short: 300, long: 300 }, { short: 300, long: 3600 }]);
  assert.deepEqual((publishedModels as typeof returned).map(m => m.promptCache), [{ short: 300, long: 300 }, { short: 300, long: 3600 }]);
  const offline = await h.providers.get("antigravity")!.refreshModels!({
    allowNetwork: false,
    stored: { models: fakeModels },
  } as never) as typeof returned;
  assert.deepEqual(offline.map(m => m.promptCache), [{ short: 300, long: 300 }, { short: 300, long: 3600 }]);
});

test("Pi's autocomplete provider replaces the complete argument prefix without duplicating the action", async t => {
  const h = harness(t);
  const autocomplete = new CombinedAutocompleteProvider([{ name: "ag-accounts", ...h.commands.get("ag-accounts")! }], h.directory, null);
  const line = "/ag-accounts auto of";
  const suggestions = await autocomplete.getSuggestions([line], 0, line.length, { signal: new AbortController().signal });
  assert.ok(suggestions);
  assert.equal(suggestions.items.length, 1);
  const completed = autocomplete.applyCompletion([line], 0, line.length, suggestions.items[0]!, suggestions.prefix);
  assert.equal(completed.lines[0]!.trimEnd(), "/ag-accounts auto off");
});

test("real Tab presses reach account actions and their next options without executing the command", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("Tab must not fetch"); });
  const h = harness(t);
  await h.remember("A"); await h.remember("B");
  const before = h.vault.read();
  const provider = new CombinedAutocompleteProvider([{ name: "ag-accounts", ...h.commands.get("ag-accounts")! }], h.directory, null);
  const plain = (text: string) => text;
  const editor = new Editor({ requestRender() {}, terminal: { rows: 40 } } as TUI, { borderColor: plain, selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain } });
  editor.setAutocompleteProvider(withCommandArguments(provider));
  let submitted = false;
  editor.onSubmit = () => { submitted = true; };
  const press = async (key: string) => { editor.handleInput(key); await new Promise<void>(resolve => setImmediate(resolve)); };
  editor.setText("/ag-accounts ");
  await press("\t");
  assert.equal(editor.isShowingAutocomplete(), true, "Tab shows actions even when the argument is empty");
  assert.match(editor.render(120).join("\n"), /usage/);
  for (const action of ["auto", "rotation", "use", "remove", "prime"]) {
    editor.setText(`/ag-accounts ${action}`);
    await press("\t");
    assert.equal(editor.getText(), `/ag-accounts ${action} `, "accepting the action inserts the separator");
    await press("\t");
    if (action === "prime") {
      assert.equal(editor.getText(), "/ag-accounts prime retry", "a unique next option completes immediately");
    } else {
      assert.equal(editor.isShowingAutocomplete(), true, `${action} offers its next options`);
      const rendered = editor.render(120).join("\n");
      assert.match(rendered, action === "use" || action === "remove" ? /A@example\.invalid/ : /on/);
    }
  }
  editor.setText("/ag-accounts auto ");
  await press("\t");
  await press("\u001b[B");
  await press("\t");
  assert.equal(editor.getText(), "/ag-accounts auto off");
  writeFileSync(join(h.directory, "completion-fixture.ts"), "// local completion fixture\n");
  for (const line of ["completion-fixture", "/read completion-fixture"]) {
    editor.setText(line);
    await press("\t");
    assert.equal(editor.getText(), `${line}.ts`, "ordinary files and file arguments retain Tab completion");
  }
  editor.setText("/ag-acc");
  await press("\t");
  await press("\t");
  assert.equal(editor.getText(), "/ag-accounts ", "command-name completion is unchanged");
  assert.equal(submitted, false);
  assert.equal(fetch.mock.callCount(), 0);
  assert.deepEqual(h.vault.read(), before);
});

test("account choices show usernames and cached Argon then Claude/Opus balances without requests", async t => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("quota previews must not fetch"); });
  const h = harness(t);
  const first = await h.remember("A");
  const second = await h.remember("B");
  const store = new UsageStore(join(h.directory, "antigravity-accounts", "usage.db"));
  await store.update(state => {
    state.snapshots[first.poolAccountId] = { fetchedAt: now, groups: [
      { id: "claude", name: "Claude and GPT models", buckets: [
        { id: "3p-5h", window: "5h", remainingFraction: 0.42, timer: "running", resetAt: now + 4 * 3_600_000 },
        { id: "3p-weekly", window: "weekly", remainingFraction: 0.88, timer: "running", resetAt: now + 6 * 86_400_000 },
      ] },
      { id: "argon", name: "Gemini 4 Argon", buckets: [{ id: "argon-weekly", window: "weekly", remainingFraction: 0.25, timer: "running", resetAt: now + 2 * 86_400_000 + 3 * 3_600_000 }] },
    ] };
    state.snapshots[second.poolAccountId] = { fetchedAt: now, groups: [{ id: "claude", name: "Claude and GPT models", buckets: [{ id: "3p-5h", window: "5h", remainingFraction: 0, timer: "running", resetAt: now + 3_600_000 }] }] };
  });
  const before = h.vault.read();
  const usageBefore = store.read();
  const complete = h.commands.get("ag-accounts")!.getArgumentCompletions!;
  const choices = await complete("use ");
  assert.equal(choices?.[0]?.label, "1 · A@example.invalid");
  assert.equal(choices?.[0]?.description, "Argon Wk 25% 2d3h · Claude/Opus 5h 42% 4h Wk 88% 6d");
  assert.equal(choices?.[1]?.label, "2 · B@example.invalid");
  assert.equal(choices?.[1]?.description, "Claude/Opus 5h 0% 1h");
  assert.deepEqual(choices?.map(item => item.value), ["use 1", "use 2"]);
  const autocomplete = new CombinedAutocompleteProvider([{ name: "ag-accounts", ...h.commands.get("ag-accounts")! }], h.directory, null);
  const line = "/ag-accounts use ";
  const suggestions = await autocomplete.getSuggestions([line], 0, line.length, { signal: new AbortController().signal });
  assert.ok(suggestions);
  const plain = (text: string) => text;
  const dropdown = new SelectList(suggestions.items, 5, { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain });
  const rendered = dropdown.render(120);
  assert.match(rendered[0]!, /A@example\.invalid.*Argon Wk 25%.*Claude\/Opus 5h 42%.*Wk 88%/);
  assert.match(rendered[1]!, /B@example\.invalid.*Claude\/Opus 5h 0%/);
  const picked = autocomplete.applyCompletion([line], 0, line.length, suggestions.items[0]!, suggestions.prefix);
  assert.equal(picked.lines[0]!.trimEnd(), "/ag-accounts use 1", "the username and quota are display-only, never inserted as command arguments");
  assert.deepEqual(h.vault.read(), before);
  assert.deepEqual(store.read(), usageBefore);
  assert.equal(fetch.mock.callCount(), 0);
});

const signed = { messages: [
  { role: "user", content: "hello", timestamp: Date.now() },
  { role: "assistant", provider: "antigravity", model: "gemini-4-argon", api: "antigravity-api", stopReason: "stop", timestamp: Date.now(), usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    content: [{ type: "text", text: "first", textSignature: "b3RoZXJwcm9jZXNzc2lnbmF0dXJlMQ==" }, { type: "text", text: "second", textSignature: "b3RoZXJwcm9jZXNzc2lnbmF0dXJlMg==" }] },
  { role: "user", content: "again", timestamp: Date.now() },
] } as unknown as TranscriptContext;
const argon = { id: "gemini-4-argon", api: "antigravity-api", provider: "antigravity", maxTokens: 10, contextWindow: 100000, reasoning: false, input: ["text"] } as Model<Api>;
const okSse = () => new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}}\n\n', { headers: { "Content-Type": "text/event-stream" } });
const invalid = () => Response.json({ error: { code: 400, message: "Request contains an invalid argument.", status: "INVALID_ARGUMENT" } }, { status: 400 });
const signaturesOf = (body: unknown): string[] => JSON.stringify(body).match(/"thoughtSignature":"[^"]*"/g) ?? [];

for (const repairResult of ["ok", "invalid"] as const) {
  test(`a rejected signature replay gets one same-account sentinel repair (${repairResult})`, async t => {
    const h = harness(t); await h.remember("A"); await h.remember("B"); await h.command("use 1");
    const generated: { authorization: string; contents: unknown[] }[] = [];
    t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("fetchAvailableModels")) return Response.json({ models: { "gemini-4-argon": { model: "MODEL_ARGON", displayName: "Test", maxTokens: 100000, maxOutputTokens: 1000, supportsThinking: false } } });
      generated.push({ authorization: new Headers(init?.headers).get("Authorization")!, contents: JSON.parse(String(init?.body)).request.contents });
      return generated.length === 1 || repairResult === "invalid" ? invalid() : okSse();
    });
    const events: AssistantMessageEvent[] = [];
    for await (const event of h.providers.get("antigravity")!.streamSimple!(argon, signed)) events.push(event);
    assert.equal(generated.length, 2, "exactly one repair generation, never a third");
    assert.deepEqual(generated.map(g => g.authorization), ["Bearer fake-token-A", "Bearer fake-token-A"]);
    assert.ok(signaturesOf(generated[0].contents).length > 0);
    assert.ok(signaturesOf(generated[1].contents).every(s => s === '"thoughtSignature":"c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I="'));
    assert.equal(signaturesOf(generated[1].contents).length, signaturesOf(generated[0].contents).length);
    assert.equal(JSON.stringify(generated[1].contents).replace(/"thoughtSignature":"[^"]*"/g, ""), JSON.stringify(generated[0].contents).replace(/"thoughtSignature":"[^"]*"/g, ""), "part count and order unchanged");
    assert.equal(events.filter(e => e.type === "start").length, 1);
    const last = events.at(-1)!;
    if (repairResult === "ok") { assert.equal(last.type, "done"); assert.equal(events.filter(e => e.type === "error").length, 0); }
    else { assert.equal(last.type, "error"); assert.match(last.type === "error" ? last.error.errorMessage! : "", /^Signature replay:/); }
    assert.ok(h.vault.read().accounts.every(account => Object.keys(account.cooldowns).length === 0), "no quota write");
  });
}

for (const failure of ["429", "500", "400-unsigned", "400-after-content"] as const) {
  test(`no signature repair for ${failure}`, async t => {
    const h = harness(t); await h.remember("A"); await h.remember("B"); await h.command("use 1");
    const generated: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).includes("fetchAvailableModels")) return Response.json({ models: { "gemini-4-argon": { model: "MODEL_ARGON", displayName: "Test", maxTokens: 100000, maxOutputTokens: 1000, supportsThinking: false } } });
      const authorization = new Headers(init?.headers).get("Authorization")!; generated.push(authorization);
      if (failure === "429" && authorization.endsWith("-A")) return Response.json({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "You have exhausted your capacity on this model. Your quota will reset after 1h2m3s.", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED" }] } }, { status: 429 });
      if (failure === "429") return okSse();
      if (failure === "500") return Response.json({ error: { code: 500, status: "INTERNAL", message: "boom" } }, { status: 500 });
      if (failure === "400-unsigned") return invalid();
      return new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}}\n\ndata: {"error":{"code":400,"status":"INVALID_ARGUMENT","message":"late"}}\n\n', { headers: { "Content-Type": "text/event-stream" } });
    });
    const result = await h.providers.get("antigravity")!.streamSimple!(argon, failure === "400-unsigned" ? context : signed).result();
    if (failure === "429") { assert.deepEqual(generated, ["Bearer fake-token-A", "Bearer fake-token-B"]); assert.equal(result.stopReason, "stop"); return; }
    assert.ok(generated.length >= 1 && generated.every(a => a === "Bearer fake-token-A"), "never rotated");
    assert.equal(result.stopReason, "error");
    if (failure === "400-unsigned") { assert.equal(generated.length, 1); assert.match(result.errorMessage!, /^Invalid request:/); }
    if (failure === "400-after-content") assert.equal(generated.length, 1);
    assert.ok(h.vault.read().accounts.every(account => Object.keys(account.cooldowns).length === 0));
  });
}

test("Claude tool ids with pipes or over 64 chars stay paired after provider normalization", async t => {
  const h = harness(t); await h.remember("A"); await h.command("use 1");
  const long = `toolu_${"x".repeat(70)}|fc_1`;
  let contents: { role: string; parts: Record<string, { id?: string }>[] }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes("fetchAvailableModels")) return Response.json({ models: { "claude-opus-5-5": { model: "MODEL_OPUS", displayName: "Opus", maxTokens: 100000, maxOutputTokens: 1000, supportsThinking: false } } });
    contents = JSON.parse(String(init?.body)).request.contents;
    return okSse();
  });
  const transcript = { messages: [
    { role: "user", content: "go", timestamp: Date.now() },
    { role: "assistant", provider: "antigravity", model: "claude-opus-5-5", api: "antigravity-api", stopReason: "toolUse", timestamp: Date.now(), usage: (signed.messages[1] as { usage: unknown }).usage,
      content: [{ type: "toolCall", id: "call|abc", name: "read", arguments: {} }, { type: "toolCall", id: long, name: "read", arguments: {} }] },
    { role: "toolResult", toolCallId: "call|abc", toolName: "read", content: [{ type: "text", text: "1" }], isError: false, timestamp: Date.now() },
    { role: "toolResult", toolCallId: long, toolName: "read", content: [{ type: "text", text: "2" }], isError: false, timestamp: Date.now() },
  ] } as unknown as TranscriptContext;
  const result = await h.providers.get("antigravity")!.streamSimple!({ ...argon, id: "claude-opus-5-5" } as Model<Api>, transcript).result();
  assert.equal(result.stopReason, "stop", result.errorMessage);
  const calls = contents.flatMap(c => c.parts.flatMap(p => p.functionCall ? [p.functionCall.id] : []));
  const results = contents.flatMap(c => c.parts.flatMap(p => p.functionResponse ? [p.functionResponse.id] : []));
  assert.equal(calls.length, 2); assert.deepEqual(results, calls);
  assert.ok(calls.every(id => id && /^[A-Za-z0-9_-]{1,64}$/.test(id)));
});

test("wire hygiene sanitizes Gemini systemInstruction and caches per-account catalog across turns", async t => {
  const h = harness(t); await h.remember("A"); await h.command("use 1");
  let catalogCalls = 0;
  const sentBodies: Array<Record<string, unknown>> = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).includes("fetchAvailableModels")) {
      catalogCalls++;
      return Response.json({ models: { "gemini-4-argon": { model: "MODEL_ARGON", displayName: "Argon", maxTokens: 100000, maxOutputTokens: 1000, supportsThinking: false } } });
    }
    sentBodies.push(JSON.parse(String(init?.body)));
    return okSse();
  });
  const promptContext = {
    systemPrompt: "You are an expert coding assistant operating inside pi, a coding agent harness, practical, and tool-aware.",
    messages: [{ role: "user", content: "hello", timestamp: Date.now() }],
  } as unknown as TranscriptContext;
  const provider = h.providers.get("antigravity")!;
  assert.equal((await provider.streamSimple!(argon, promptContext).result()).stopReason, "stop");
  assert.equal((await provider.streamSimple!(argon, promptContext).result()).stopReason, "stop");
  assert.equal(catalogCalls, 1, "second turn on the same account reuses the cached catalog");
  assert.equal(sentBodies.length, 2);
  const first = sentBodies[0]!;
  assert.deepEqual(Object.keys(first).slice(0, 6), ["project", "requestId", "request", "model", "userAgent", "requestType"]);
  const systemText = (first.request as { systemInstruction?: { parts?: Array<{ text?: string }> } }).systemInstruction?.parts?.map(p => p.text).join("") ?? "";
  assert.doesNotMatch(systemText, /inside pi/i);
  assert.doesNotMatch(systemText, /tool-aware/i);
  assert.doesNotMatch(systemText, /\.,/);
  await provider.refreshModels!({ allowNetwork: true, credential: { type: "oauth", ...credential("A") }, stored: undefined, signal: new AbortController().signal, publish: async () => true });
  assert.equal((await provider.streamSimple!(argon, promptContext).result()).stopReason, "stop");
  assert.equal(catalogCalls, 3, "explicit refresh clears cache and fetches fresh catalog");
});
