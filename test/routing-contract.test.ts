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
import { usageFor } from "../src/quota.ts";

const id = "gemini-test-model";
const credential = (name: string) => ({ access: JSON.stringify({ token: `routing-${name}`, projectId: `project-${name}` }), refresh: `refresh-${name}`, expires: Date.now() + 3_600_000 });
const entry = (name: string, extra: object = {}) => ({ model: `ENUM_${name}`, displayName: id, supportsThinking: true, ...extra });
const model = { id, name: id, api: "antigravity-api", provider: "antigravity", reasoning: true, input: ["text"], contextWindow: 1000000, maxTokens: 8192, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as Model<Api>;
const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: Date.now() }] });

async function fixture(t: { after: (fn: () => void) => void; mock: typeof import("node:test").mock }, catalogs: Record<string, object>, quota = new Set<string>()) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "ag-routing-contract-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const authPath = join(directory, "auth.json");
  writeFileSync(authPath, JSON.stringify({ antigravity: { type: "oauth", ...credential("A") } }), { mode: 0o600 });
  const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  const vault = new Vault(join(directory, "antigravity-accounts", "vault.db"));
  const pool = new AccountPool(vault, async () => { throw Error("unexpected token refresh"); });
  for (const name of Object.keys(catalogs)) await pool.remember(credential(name), { subject: name, label: `${name}@example.invalid` });
  installAccounts({ registerProvider: (name: string, config: ProviderConfig) => runtime.registerProvider(name, config), registerCommand() {}, registerTool() {}, on() { return () => {}; } } as unknown as ExtensionAPI, undefined, directory);
  const catalogCalls: string[] = [];
  const generated: Array<{ account: string; body: { model: string; request: { labels: Record<string, string> } } }> = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    const account = new Headers(init?.headers).get("Authorization")!.replace("Bearer routing-", "");
    assert.ok(account in catalogs);
    if (String(url).endsWith("/v1internal:fetchAvailableModels")) {
      catalogCalls.push(account);
      return Response.json(catalogs[account]);
    }
    if (String(url).endsWith("/v1internal:retrieveUserQuotaSummary")) {
      return Response.json({ groups: [{ displayName: "Shared model quota", buckets: [{ bucketId: "shared", window: "daily", remainingFraction: 1 }] }] });
    }
    assert.ok(String(url).endsWith("/v1internal:streamGenerateContent?alt=sse"), "no unmocked endpoint");
    const body = JSON.parse(String(init?.body));
    generated.push({ account, body });
    if (quota.has(account)) return Response.json({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exhausted", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED" }] } }, { status: 429 });
    return new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}}\n\n', { headers: { "Content-Type": "text/event-stream" } });
  });
  await pool.use("1");
  await runtime.refresh({ providers: ["antigravity"], allowNetwork: true, force: true });
  catalogCalls.length = 0;
  return { runtime, vault, pool, generated, catalogCalls };
}

test("real provider skips disabled B after A quota and sticks to compatible C", async t => {
  const f = await fixture(t, { A: { models: { [id]: entry("A") } }, B: { models: { [id]: entry("B", { disabled: true }) } }, C: { models: { [id]: entry("C") } } }, new Set(["A"]));
  assert.equal((await f.runtime.streamSimple(model, context).result()).stopReason, "stop");
  assert.deepEqual(f.catalogCalls, ["A", "B", "C"]);
  assert.deepEqual(f.generated.map(x => x.account), ["A", "C"]);
  for (const attempt of f.generated) { assert.equal(attempt.body.model, id); assert.equal(attempt.body.request.labels.model_enum, `ENUM_${attempt.account}`); }
  assert.equal((await f.runtime.streamSimple(model, context).result()).stopReason, "stop");
  assert.deepEqual(f.generated.map(x => x.account), ["A", "C", "C"]);
});

test("grouped full quota does not imply an absent model is available", async t => {
  const absent = { models: { "other-model": entry("other") } };
  const f = await fixture(t, { A: absent, B: absent, C: absent });
  for (const name of ["A", "B", "C"]) {
    const quota = await usageFor(credential(name));
    assert.equal(quota.groups[0]!.buckets[0]!.remainingFraction, 1);
  }
  const result = await f.runtime.streamSimple(model, context).result();
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage!, /No eligible Antigravity account can serve/);
  assert.deepEqual(f.catalogCalls, ["A", "B", "C"]);
  assert.deepEqual(f.generated, []);
});

test("requested HIGH must not silently run an account's only LOW variant", async t => {
  const low = { models: { [`${id}-low`]: entry("LOW", { thinkingLevel: 1 }) } };
  const high = { models: { [`${id}-high`]: entry("HIGH", { thinkingLevel: 3 }) } };
  const f = await fixture(t, { A: low, B: { models: {} }, C: high });
  const result = await f.runtime.streamSimple(model, context, { reasoning: "high" }).result();
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(f.generated.map(x => x.account), ["C"], "only an account advertising the requested HIGH variant may receive generation");
  assert.equal(f.generated[0]!.body.request.labels.model_enum, "ENUM_HIGH");
});

test("default reasoning skips a sole LOW variant and uses HIGH", async t => {
  const low = { models: { [`${id}-low`]: entry("LOW", { thinkingLevel: 1 }) } };
  const high = { models: { [`${id}-high`]: entry("HIGH", { thinkingLevel: 3 }) } };
  const f = await fixture(t, { A: low, B: low, C: high });
  const result = await f.runtime.streamSimple(model, context).result();
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(f.catalogCalls, ["A", "B", "C"]);
  assert.deepEqual(f.generated.map(x => x.account), ["C"]);
  assert.equal(f.generated[0]!.body.model, `${id}-high`);
  assert.equal(f.generated[0]!.body.request.labels.model_enum, "ENUM_HIGH");
});

test("untiered model remains usable with explicit reasoning", async t => {
  const untiered = { models: { [id]: entry("BASE", { thinkingLevel: 3 }) } };
  const f = await fixture(t, { A: untiered, B: untiered, C: untiered });
  const result = await f.runtime.streamSimple(model, context, { reasoning: "high" }).result();
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(f.catalogCalls, ["A"]);
  assert.deepEqual(f.generated.map(x => x.account), ["A"]);
  assert.equal(f.generated[0]!.body.model, id);
  assert.equal(f.generated[0]!.body.request.labels.model_enum, "ENUM_BASE");
});

test("rotation off leaves selected account unchanged when requested tier is absent", async t => {
  const low = { models: { [`${id}-low`]: entry("LOW", { thinkingLevel: 1 }) } };
  const high = { models: { [`${id}-high`]: entry("HIGH", { thinkingLevel: 3 }) } };
  const f = await fixture(t, { A: low, B: high, C: high });
  await f.pool.setRotation(false);
  const before = f.vault.read();
  const result = await f.runtime.streamSimple(model, context, { reasoning: "high" }).result();
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage!, /requested reasoning level/);
  assert.deepEqual(f.catalogCalls, ["A"]);
  assert.deepEqual(f.generated, []);
  const after = f.vault.read();
  assert.equal(after.selectedId, before.selectedId);
  assert.deepEqual(after.accounts.map(a => [a.lastUsedAt, a.cooldowns]), before.accounts.map(a => [a.lastUsedAt, a.cooldowns]));
});

test("all tier-incompatible candidates leave selection, recency, and cooldowns unchanged", async t => {
  const low = { models: { [`${id}-low`]: entry("LOW", { thinkingLevel: 1 }) } };
  const f = await fixture(t, { A: low, B: low, C: low });
  const before = f.vault.read();
  const result = await f.runtime.streamSimple(model, context, { reasoning: "high" }).result();
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage!, /No eligible Antigravity account can serve/);
  assert.deepEqual(f.catalogCalls, ["A", "B", "C"]);
  assert.deepEqual(f.generated, []);
  const after = f.vault.read();
  assert.equal(after.selectedId, before.selectedId);
  assert.deepEqual(after.accounts.map(a => [a.lastUsedAt, a.cooldowns]), before.accounts.map(a => [a.lastUsedAt, a.cooldowns]));
});

test("foreground tier mapping cannot silently downgrade an explicitly requested HIGH", async t => {
  const both = { models: { [`${id}-low`]: entry("LOW", { thinkingLevel: 1 }), [`${id}-high`]: entry("HIGH", { thinkingLevel: 3 }) } };
  const f = await fixture(t, { A: both, B: both, C: both });
  const foreground = { ...model, thinkingLevelMap: { low: "low", high: null, medium: null, xhigh: null, max: null, off: null, minimal: null } } as Model<Api>;
  const result = await f.runtime.streamSimple(foreground, context, { reasoning: "high" }).result();
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(f.generated.map(x => x.account), ["A"]);
  assert.equal(f.generated[0]!.body.request.labels.model_enum, "ENUM_HIGH", "preflight must agree with the tier actually sent");
});

test("quota-exhausted compatible accounts rotate through third account to succeed", async t => {
  const f = await fixture(t, { A: { models: { [id]: entry("A") } }, B: { models: { [id]: entry("B") } }, C: { models: { [id]: entry("C") } } }, new Set(["A", "B"]));
  const result = await f.runtime.streamSimple(model, context, { reasoning: "high" }).result();
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(f.catalogCalls, ["A", "B", "C"]);
  assert.deepEqual(f.generated.map(x => x.account), ["A", "B", "C"]);
  assert.equal(f.generated[2]!.body.request.labels.model_enum, "ENUM_C");
  assert.deepEqual(f.vault.read().accounts.map(a => !!a.cooldowns[id]), [true, true, false]);
});

test("metadata-only incompatible scan skips unavailable account and succeeds on fourth account", async t => {
  const f = await fixture(t, { A: { models: { [id]: entry("A") } }, B: { models: { [id]: entry("B", { disabled: true }) } }, C: { models: { [id]: entry("C") } }, D: { models: { [id]: entry("D") } } }, new Set(["A", "C"]));
  const result = await f.runtime.streamSimple(model, context).result();
  assert.equal(result.stopReason, "stop");
  assert.deepEqual(f.catalogCalls, ["A", "B", "C", "D"]);
  assert.deepEqual(f.generated.map(x => x.account), ["A", "C", "D"]);
  assert.deepEqual(f.vault.read().accounts.map(a => !!a.cooldowns[id]), [true, false, true, false]);
});

test("a quota-shaped pre-dispatch hook error never triggers cooldown or retry", async t => {
  const compatible = { models: { [id]: entry("BASE") } };
  const f = await fixture(t, { A: compatible, B: compatible, C: compatible });
  const fakeQuota = 'Antigravity request to v1internal:streamGenerateContent?alt=sse failed (429): {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Quota exhausted secret"}}';
  const result = await f.runtime.streamSimple(model, context, { onPayload() { throw Error(fakeQuota); } }).result();
  assert.equal(result.stopReason, "error");
  assert.match(result.errorMessage!, /pre-dispatch failed/);
  assert.deepEqual(f.catalogCalls, ["A"]);
  assert.deepEqual(f.generated, []);
  assert.deepEqual(f.vault.read().accounts.map(a => !!a.cooldowns[id]), [false, false, false]);
});
