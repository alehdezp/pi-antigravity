import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime, type ExtensionAPI, type ProviderConfig } from "@earendil-works/pi-coding-agent";
import { normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import { installAccounts } from "../index.ts";
import { AccountPool } from "../src/pool.ts";
import { Vault } from "../src/store.ts";

// Public IDs observed in the three live metadata catalogs. All credentials, HTTP and generations below are fake.
const advertised: Record<string, string[]> = {
  A: ["gemini-3.8-flash", "claude-sonnet-4-6", "claude-opus-4-6-thinking", "gpt-oss-120b"],
  B: ["gemini-3.8-flash", "claude-sonnet-4-6", "claude-opus-4-6-thinking", "gpt-oss-120b"],
  C: ["gemini-4-argon", "gemini-3.8-flash", "claude-opus-5-5", "claude-sonnet-5-5", "gpt-oss-120b"],
};
const credential = (name: string) => ({ access: JSON.stringify({ token: `matrix-${name}`, projectId: `project-${name}` }), refresh: `refresh-${name}`, expires: Date.now() + 3_600_000 });
const wireEnum = (account: string, id: string) => `MODEL_${account}_${id.replace(/-/g, "_").toUpperCase()}`;

for (const id of new Set(Object.values(advertised).flat())) {
  test(`Pi model matrix: ${id} preserves its ID and rotates only among compatible accounts`, async t => {
    const directory = realpathSync(mkdtempSync(join(tmpdir(), "ag-model-matrix-")));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const authPath = join(directory, "auth.json");
    writeFileSync(authPath, JSON.stringify({ antigravity: { type: "oauth", ...credential("A") } }), { mode: 0o600 });
    const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
    const vault = new Vault(join(directory, "antigravity-accounts", "vault.db"));
    const pool = new AccountPool(vault, async () => { throw new Error("matrix must not refresh tokens"); });
    const ids = new Map<string, string>();
    for (const account of ["A", "B", "C"]) {
      const saved = await pool.remember(credential(account), { subject: account, label: `${account}@example.invalid` });
      ids.set(account, saved.poolAccountId as string);
    }
    installAccounts({ registerProvider: (name: string, config: ProviderConfig) => runtime.registerProvider(name, config), registerCommand() {}, registerTool() {}, on() { return () => {}; } } as unknown as ExtensionAPI, undefined, directory);
    let failQuotaFor: string | undefined;
    const generated: string[] = [];
    let hooks = 0;
    t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
      const account = new Headers(init?.headers).get("Authorization")!.replace("Bearer matrix-", "");
      assert.ok(account in advertised);
      if (String(url).endsWith("/v1internal:fetchAvailableModels")) {
        return Response.json({ models: Object.fromEntries(advertised[account]!.map(modelId => [modelId, { model: wireEnum(account, modelId), displayName: modelId, maxTokens: 1000000, maxOutputTokens: 128000, supportsThinking: true }])) });
      }
      assert.ok(String(url).endsWith("/v1internal:streamGenerateContent?alt=sse"), "no unmocked endpoint may be called");
      const body = JSON.parse(String(init?.body));
      assert.equal(body.model, id, "never silently substitute another model generation or version");
      assert.ok(advertised[account]!.includes(id), "unsupported accounts must never receive generation");
      assert.equal(body.request.labels.model_enum, wireEnum(account, id));
      assert.equal(body.request.labels.matrix_hook, "preserved");
      assert.equal(body.request.generationConfig.maxOutputTokens, 8192);
      generated.push(account);
      if (account === failQuotaFor) return Response.json({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exhausted", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED" }] } }, { status: 429 });
      return new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}}\n\n', { headers: { "Content-Type": "text/event-stream" } });
    });
    await pool.use("1");
    await runtime.refresh({ providers: ["antigravity"], allowNetwork: true, force: true });
    assert.equal(runtime.getProviderAuthStatus("antigravity").configured, true);
    const model = { id, name: id, api: "antigravity-api", provider: "antigravity", reasoning: true, input: ["text"], contextWindow: 1000000, maxTokens: 128000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as Model<Api>;
    const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] });
    for (const selected of ["A", "B", "C"]) for (const quota of [false, true]) {
      await vault.update(state => { for (const account of state.accounts) account.cooldowns = {}; });
      await pool.use(String(["A", "B", "C"].indexOf(selected) + 1));
      const compatible = [selected, ...["A", "B", "C"].filter(account => account !== selected)].filter(account => advertised[account]!.includes(id));
      generated.length = 0; hooks = 0; failQuotaFor = quota ? compatible[0] : undefined;
      const result = await runtime.streamSimple(model, context, { maxTokens: 8192, onPayload(payload) {
        const body = payload as { request: { labels: Record<string, string> } };
        body.request.labels.matrix_hook = "preserved"; hooks++;
      } }).result();
      const expected = quota ? compatible.slice(0, 2) : compatible.slice(0, 1);
      assert.deepEqual(generated, expected, `${id}: selected ${selected}, quota=${quota}`);
      assert.equal(hooks, expected.length);
      assert.equal(result.model, id);
      assert.equal(result.stopReason, quota && compatible.length === 1 ? "error" : "stop");
      assert.equal(vault.read().selectedId, ids.get(expected.at(-1)!));
      assert.equal(vault.read().accounts.filter(account => account.cooldowns[id]).length, quota ? 1 : 0);
    }
    const beforeLogout = generated.length;
    await runtime.logout("antigravity");
    const loggedOut = await runtime.streamSimple(model, context).result();
    assert.equal(loggedOut.stopReason, "error");
    assert.match(loggedOut.errorMessage!, /Provider is not configured: antigravity/);
    assert.equal(generated.length, beforeLogout, "Pi logout must gate the provider before any generation");
    assert.equal(vault.read().accounts.length, 3);
  });
}
