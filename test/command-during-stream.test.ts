import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type Api, type Model } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager, type ExtensionFactory, type ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { installAccounts } from "../index.ts";
import { AccountPool } from "../src/pool.ts";
import { Vault } from "../src/store.ts";

const credential = { access: JSON.stringify({ token: "fake-token", projectId: "fake-project" }), refresh: "fake-refresh", expires: Date.now() + 3_600_000 };
const fakeModel = { id: "fake-model", name: "Fake", api: "fake-stream", provider: "fake-provider", baseUrl: "https://example.invalid", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 100 } as Model<Api>;
const antigravityModel = { ...fakeModel, api: "fake-ag", provider: "antigravity" } as Model<Api>;

// Real SDK session and extension runner; only the provider, quota endpoint and UI are fakes.
for (const model of [fakeModel, antigravityModel]) test(`account report during ${model.provider} foreground streaming is deferred until settlement`, { timeout: 10_000 }, async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "ag-stream-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "auth.json"), JSON.stringify({ antigravity: { type: "oauth", ...credential } }), { mode: 0o600 });
  const vault = new Vault(join(directory, "antigravity-accounts", "vault.db"));
  await new AccountPool(vault, async () => { throw new Error("unexpected token refresh"); }).remember(credential, { subject: "fake-subject", label: "fake account" });
  const activation = t.mock.method(AccountPool.prototype, "activate");
  let fetches = 0, tokenRefreshes = 0, catalogRefreshes = 0;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    assert.ok(String(url).endsWith("/v1internal:retrieveUserQuotaSummary"));
    fetches++;
    return Response.json({ groups: [] });
  });
  const stream = createAssistantMessageEventStream();
  let generationSignal: AbortSignal | undefined;
  let signalStarted!: () => void, startFailed!: (error: unknown) => void;
  const started = new Promise<void>((resolve, reject) => { signalStarted = resolve; startFailed = reject; });
  const base: ExtensionFactory = pi => pi.registerProvider("antigravity", {
    api: "fake-ag", baseUrl: "https://example.invalid", models: [antigravityModel],
    oauth: { name: "fake", login: async () => credential, refreshToken: async () => { tokenRefreshes++; throw new Error("unexpected token refresh"); }, getApiKey: c => c.access },
    refreshModels: async () => { catalogRefreshes++; return [antigravityModel]; },
    streamSimple: (selected, _context, options) => {
      generationSignal = options?.signal;
      void Promise.resolve(options?.onPayload?.({}, selected)).then(signalStarted, startFailed);
      return stream;
    },
  });
  const settings = SettingsManager.inMemory({});
  const runtime = await ModelRuntime.create({ authPath: join(directory, "auth.json"), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  await runtime.setRuntimeApiKey("fake-provider", "fake-api-key");
  const loader = new DefaultResourceLoader({ cwd: directory, agentDir: directory, settingsManager: settings, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [pi => {
    installAccounts(pi, base, directory);
    pi.registerProvider("fake-provider", { api: "fake-stream", baseUrl: "https://example.invalid", models: [fakeModel], streamSimple: (_model, _context, options) => { generationSignal = options?.signal; signalStarted(); return stream; } });
  }] });
  await loader.reload();
  const { session, extensionsResult } = await createAgentSession({ cwd: directory, agentDir: directory, modelRuntime: runtime, model, settingsManager: settings, sessionManager: SessionManager.inMemory(directory), resourceLoader: loader, noTools: "all" });
  assert.deepEqual(extensionsResult.errors, []);
  t.after(() => session.dispose());
  const writes: string[] = [];
  let reportReady!: () => void;
  const report = new Promise<void>(resolve => { reportReady = resolve; });
  const ui = {
    notify: (message: string) => { writes.push(`notify:${message}`); if (message.includes("AG quota")) reportReady(); },
    setWidget: () => { writes.push("setWidget"); },
    setStatus: () => { writes.push("setStatus"); },
  } as unknown as ExtensionUIContext;
  const errors: string[] = [];
  await session.bindExtensions({ mode: "tui", uiContext: ui, onError: error => errors.push(error.error) });
  await runtime.refresh({ providers: ["antigravity"], allowNetwork: false });
  assert.equal(runtime.getProviderAuthStatus("antigravity").configured, true);
  writes.length = 0;
  const generation = session.prompt("fake request");
  await started;
  assert.equal(session.isStreaming, true);
  assert.ok(generationSignal);
  assert.equal(activation.mock.callCount(), model.provider === "antigravity" ? 1 : 0, "foreground rotation must activate its account before dispatch");
  const priorModel = session.model;
  const baseline = { fetches, tokenRefreshes, catalogRefreshes, activations: activation.mock.callCount(), writes: writes.length };
  await session.prompt("/ag-accounts usage", { streamingBehavior: "steer" });
  assert.equal(session.isStreaming, true);
  assert.equal(generationSignal.aborted, false);
  assert.deepEqual(session.getSteeringMessages(), []);
  assert.deepEqual(session.getFollowUpMessages(), []);
  assert.equal(fetches, baseline.fetches);
  assert.equal(tokenRefreshes, baseline.tokenRefreshes);
  assert.equal(catalogRefreshes, baseline.catalogRefreshes);
  assert.equal(activation.mock.callCount(), baseline.activations);
  assert.deepEqual(writes.slice(baseline.writes), [], "no UI writes while streaming");
  assert.equal(session.model, priorModel);
  assert.deepEqual(errors, []);
  const message = { role: "assistant" as const, content: [{ type: "text" as const, text: "finished normally" }], api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "stop" as const, timestamp: Date.now() };
  stream.push({ type: "done", reason: "stop", message });
  stream.end();
  await generation;
  let reportTimeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([report, new Promise<never>((_resolve, reject) => { reportTimeout = setTimeout(() => reject(new Error(`queued quota report did not drain; idle=${session.isIdle} configured=${runtime.getProviderAuthStatus("antigravity").configured} fetches=${fetches} writes=${JSON.stringify(writes)} errors=${JSON.stringify(errors)}`)), 2_000); })]);
  } finally { clearTimeout(reportTimeout); }
  assert.equal(generationSignal.aborted, false);
  assert.equal(fetches, baseline.fetches + 1);
  assert.ok(session.messages.some(item => item.role === "assistant" && item.stopReason === "stop" && item.content.some(part => part.type === "text" && part.text === "finished normally")));
  assert.deepEqual(errors, []);
});
