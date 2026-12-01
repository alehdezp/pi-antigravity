import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, type Api, type Model } from "@earendil-works/pi-ai";
import type { ExtensionFactory, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { AccountPool } from "../src/pool.ts";
import { Vault } from "../src/store.ts";
import { UsageStore, UsageStoreLockedError } from "../src/store.ts";
import { parseQuotaSummary, refreshQuotaRows } from "../src/quota.ts";
import { idleWindow, observedStart, primeAccounts, primingPool, retryableClaim } from "../src/priming.ts";

const FIVE_HOURS = 18_000_000;
const WEEK = 604_800_000;
const T = 1_793_000_000_000;
const credential = (name: string) => ({ access: JSON.stringify({ token: name, projectId: name }), refresh: `fake-refresh-${name}`, expires: Date.now() + 3_600_000 });
const model = (id: string) => ({ id, provider: "antigravity", api: "test-api", name: id, baseUrl: "https://example.invalid", input: ["text"], reasoning: true, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 1000 }) as Model<Api>;
function summary(now: number, name = "A", starts = new Map<string, number>()) {
  return { groups: ["gemini", "3p"].map(kind => ({
    displayName: kind === "gemini" ? "Gemini Models" : "Claude and GPT models",
    buckets: ["weekly", "5h"].map(window => {
      const start = starts.get(`${name}:${kind}`);
      return { bucketId: `${kind}-${window}`, window, remainingFraction: start === undefined ? 1 : 0.99999, resetTime: new Date((start ?? now) + (window === "5h" ? FIVE_HOURS : WEEK)).toISOString() };
    }),
  })) };
}

async function fixture(t: TestContext, count = 1, includeArgon = false) {
  let clock = T;
  t.mock.method(Date, "now", () => clock);
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "ag-prime-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let refreshes = 0;
  const pool = new AccountPool(new Vault(join(directory, "private", "vault.db")), async c => { refreshes++; return { ...c, expires: Date.now() + 3_600_000 }; });
  const store = new UsageStore(join(directory, "private", "usage.db"));
  for (let i = 0; i < count; i++) { const name = String.fromCharCode(65 + i); await pool.remember(credential(name), { subject: name, label: `${name}@example.invalid` }); }
  const starts = new Map<string, number>();
  let quotaCalls = 0, catalogCalls = 0, factories = 0;
  let mode: "success" | "error" | "no-effect" | "coarse" = "success";
  let quotaError = false;
  let emptyCatalog = false;
  const calls: { name: string; kind: string; model: string; at: number }[] = [];
  let weeklyRunning = false;
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    assert.ok(String(url).endsWith("/v1internal:retrieveUserQuotaSummary"), "maintenance must not use any other external endpoint in this fixture");
    quotaCalls++;
    if (quotaError) throw new Error("fake sensitive server body must not reach UI");
    const name = new Headers(init?.headers).get("Authorization")!.replace("Bearer ", "");
    const data = summary(clock, name, starts);
    if (weeklyRunning) for (const group of data.groups) for (const bucket of group.buckets) if (bucket.window === "weekly") {
      bucket.remainingFraction = 0.9; bucket.resetTime = new Date(T + WEEK).toISOString();
    }
    if (includeArgon) data.groups.push({ displayName: "Gemini Argon", buckets: [{ bucketId: "argon-weekly", window: "weekly", remainingFraction: starts.has(`${name}:argon`) ? 0.99999 : 1, resetTime: new Date((starts.get(`${name}:argon`) ?? clock) + WEEK).toISOString() }] });
    if (mode === "coarse") for (const group of data.groups) for (const bucket of group.buckets) {
      const call = calls.find(item => item.name === name && bucket.bucketId === `${item.kind}-5h`);
      if (call) bucket.resetTime = new Date(call.at + FIVE_HOURS).toISOString();
    }
    return Response.json(data);
  });
  const base: ExtensionFactory = pi => {
    factories++;
    let catalogOwner: string | undefined;
    pi.registerCommand("unused", { description: "ignored", handler: async () => {} });
    const config: ProviderConfig = {
      api: "test-api", models: [],
      refreshModels: async context => {
        catalogCalls++;
        assert.equal(context.stored, undefined);
        catalogOwner = JSON.parse((context.credential as { access: string }).access).token;
        return emptyCatalog ? [] : [model(`gemini-flash-${catalogOwner}`), model(`claude-sonnet-${catalogOwner}`), model(`gemini-4-argon-${catalogOwner}`)];
      },
      streamSimple: (selected, context, options) => {
        const name = JSON.parse(options!.apiKey!).token as string;
        assert.equal(catalogOwner, name, "the isolated catalog must belong to this credential, not the foreground registry");
        assert.ok(selected.id.endsWith(name));
        assert.equal(options?.maxTokens, 1); assert.equal(options?.reasoning, undefined);
        assert.equal(context.messages.length, 1); assert.equal(context.messages[0]!.role, "user");
        assert.equal((context.messages[0] as { content: string }).content, selected.id.startsWith("gemini") ? "Reply OK." : "OK");
        const payload = { request: { generationConfig: { maxOutputTokens: 1024, thinkingConfig: { thinkingBudget: 1024 } } } };
        options!.onPayload!(payload, selected);
        assert.deepEqual(payload.request.generationConfig, { maxOutputTokens: 1, thinkingConfig: { includeThoughts: false, thinkingBudget: 0 } });
        const kind = /argon/i.test(selected.id) ? "argon" : selected.id.startsWith("gemini") ? "gemini" : "3p";
        calls.push({ name, kind, model: selected.id, at: clock });
        if (mode === "success") starts.set(`${name}:${kind}`, clock);
        const stream = createAssistantMessageEventStream();
        const message = { role: "assistant" as const, content: [], api: selected.api, provider: selected.provider, model: selected.id, usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: mode === "error" ? "error" as const : "length" as const, timestamp: clock };
        if (mode === "error") stream.push({ type: "error", reason: "error", error: { ...message, stopReason: "error", errorMessage: "fake sensitive server body" } });
        else stream.push({ type: "done", reason: "length", message });
        stream.end();
        return stream;
      },
    };
    pi.registerProvider("antigravity", config);
  };
  const pause = async (ms: number) => { clock += ms; };
  const run = (allowed = async () => true, options: { windows?: ("5h" | "weekly")[]; dryRun?: boolean } = {}) => primeAccounts(pool, store, base, { allowed, pause, ...options });
  return { pool, store, calls, starts, run, pause, advance: (ms: number) => { clock += ms; }, counts: () => ({ quotaCalls, catalogCalls, factories, refreshes }), setWeeklyRunning: (value: boolean) => { weeklyRunning = value; }, setMode: (value: typeof mode) => { mode = value; }, setQuotaError: (value: boolean) => { quotaError = value; }, setEmptyCatalog: () => { emptyCatalog = true; } };
}

test("full placeholders are unknown first, idle when moving, fixed clocks are running, and consumed due clocks stay due", () => {
  const first = parseQuotaSummary(summary(T), T);
  assert.equal(first.groups[0]!.buckets[1]!.timer, "unknown");
  const moving = parseQuotaSummary(summary(T + 6_000), T + 6_000, first);
  assert.equal(moving.groups[0]!.buckets[1]!.timer, "idle");
  const nearby = parseQuotaSummary(summary(T + 7_000), T + 7_000, moving);
  assert.equal(nearby.groups[0]!.buckets[1]!.timer, "idle", "a fresh consistent sub-five-second read must retain verified idle state");
  const fixed = parseQuotaSummary(summary(T), T + 6_000, first);
  assert.equal(fixed.groups[0]!.buckets[1]!.timer, "running");
  const consumed = summary(T, "A", new Map([["A:gemini", T - FIVE_HOURS - 1]]));
  assert.equal(parseQuotaSummary(consumed, T).groups[0]!.buckets[1]!.timer, "running");
});

test("missing fractions/timestamps stay unknown and inference never crosses group identity", () => {
  const raw = { groups: [{ displayName: "One", buckets: [{ bucketId: "5h", window: "5h", remainingFraction: 1, resetTime: new Date(T + FIVE_HOURS).toISOString() }] }] };
  const first = parseQuotaSummary(raw, T);
  raw.groups[0]!.displayName = "Other";
  raw.groups[0]!.buckets[0]!.resetTime = new Date(T + FIVE_HOURS + 6_000).toISOString();
  assert.equal(parseQuotaSummary(raw, T + 6_000, first).groups[0]!.buckets[0]!.timer, "unknown");
  const missing = parseQuotaSummary({ groups: [{ buckets: [{ window: "5h" }, { remainingFraction: 2, resetTime: "bad" }] }] }, T);
  for (const bucket of missing.groups[0]!.buckets) { assert.equal(bucket.timer, "unknown"); assert.equal(bucket.remainingFraction, undefined); assert.equal(bucket.resetAt, undefined); }
});

test("confirmed full windows require positive companion quota; weekly-only Argon is independently eligible", () => {
  const first = parseQuotaSummary(summary(T), T);
  const idle = parseQuotaSummary(summary(T + 6_000), T + 6_000, first);
  assert.equal(primingPool(idle.groups[0]!), "gemini"); assert.equal(primingPool(idle.groups[1]!), "claude");
  assert.equal(idleWindow(idle.groups[0]!, T + 6_000), true);
  idle.groups[0]!.buckets[0]!.remainingFraction = 0;
  assert.equal(idleWindow(idle.groups[0]!, T + 6_000), false);
  idle.groups[0]!.buckets[0]!.remainingFraction = undefined;
  assert.equal(idleWindow(idle.groups[0]!, T + 6_000), false);
  const argon = { id: "argon", name: "Argon", buckets: [{ id: "argon-weekly", window: "weekly", remainingFraction: 1, timer: "idle" as const, resetAt: T + WEEK }] };
  assert.equal(primingPool(argon), "argon");
  assert.equal(idleWindow(argon, T, "weekly"), true);
  assert.equal(idleWindow(argon, T), false);
  argon.buckets[0]!.remainingFraction = 0;
  assert.equal(idleWindow(argon, T, "weekly"), false);
});

test("weekly-only groups without a known companion are eligible only for Argon", () => {
  const group = { id: "g", name: "Gemini", buckets: [{ id: "gemini-weekly", window: "weekly", remainingFraction: 1, timer: "idle" as const, resetAt: T + WEEK }] };
  assert.equal(idleWindow(group, T, "weekly"), false);
});

test("lock contention propagates instead of being mistaken for quota or preparation failure", async t => {
  const f = await fixture(t);
  t.mock.method(f.store, "update", async () => { throw new UsageStoreLockedError(); });
  await assert.rejects(f.run(), UsageStoreLockedError);
  assert.equal(f.calls.length, 0);
});

test("live or owner-less pending claims stay blocked while old failed/unconfirmed claims retry after cooldown", async t => {
  const f = await fixture(t);
  const id = f.pool.vault.read().accounts[0]!.id;
  await f.store.update(state => {
    state.claims[`${id}:gemini`] = { attemptedAt: T - WEEK, retryAt: 0, status: "pending", modelId: "fake" };
    state.claims[`${id}:claude`] = { attemptedAt: T - WEEK, retryAt: 0, status: "unconfirmed", modelId: "fake" };
  });
  await f.run();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0]!.kind, "3p");
});

test("empty isolated catalog is preparation failure for each eligible group, with no dispatch or reservation", async t => {
  const f = await fixture(t);
  f.setEmptyCatalog();
  const results = await f.run();
  assert.equal(results.length, 2);
  assert.ok(results.every(result => result.status === "failed" && /preparation failed/.test(result.detail)));
  assert.equal(f.counts().catalogCalls, 1, "a catalog failure is not retried for each group");
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.store.read().claims, {});
});

test("observedStart verifies a running deadline anchored at attemptedAt and rejects drifting or unelapsed checks", () => {
  const idle1 = parseQuotaSummary(summary(T), T);
  const idle2 = parseQuotaSummary(summary(T + 6_000), T + 6_000, idle1);
  const id = idle1.groups[0]!.id;
  assert.equal(observedStart(idle1, idle2, id, T), undefined);
  const starts = new Map([["A:gemini", T]]);
  const consumed = parseQuotaSummary(summary(T, "A", starts), T);
  const later = parseQuotaSummary(summary(T + 6_000, "A", starts), T + 6_000, consumed);
  assert.equal(observedStart(consumed, later, id, T), T + FIVE_HOURS);
  assert.equal(observedStart(consumed, later, id, T, "weekly"), T + WEEK);
  assert.equal(observedStart(consumed, later, id, T - 3 * 60_000), undefined);
  // A fixed full bucket (remainingFraction=1, timer=running) anchored at attemptedAt also counts as started.
  const fixedFirst = parseQuotaSummary(summary(T), T);
  const fixedSecond = parseQuotaSummary(summary(T), T + 6_000, fixedFirst);
  assert.equal(observedStart(fixedFirst, fixedSecond, id, T), T + FIVE_HOURS);
});

test("metadata reads preserve selected account, foreground recency and both model pools; failures retain stale figures with an error", async t => {
  const f = await fixture(t, 2);
  const before = f.pool.vault.read();
  const rows = await refreshQuotaRows(f.pool, f.store, undefined, true);
  assert.equal(rows.length, 2); assert.equal(f.calls.length, 0); assert.equal(f.counts().factories, 0);
  assert.equal(f.pool.vault.read().selectedId, before.selectedId);
  assert.deepEqual(f.pool.vault.read().accounts.map(a => a.lastUsedAt), before.accounts.map(a => a.lastUsedAt));
  const oldTime = rows[0]!.quota!.fetchedAt;
  f.advance(6 * 60_000); f.setQuotaError(true);
  const stale = await refreshQuotaRows(f.pool, f.store, undefined, true);
  assert.equal(stale[0]!.quota!.fetchedAt, oldTime); assert.equal(stale[0]!.quota!.groups.length, 2); assert.match(stale[0]!.quota!.error!, /last successful/);
  assert.doesNotMatch(JSON.stringify(stale), /fake sensitive/);
});

test("one bounded request per account/pool uses isolated catalogs, no thinking, durable claims and never steals selection", async t => {
  const f = await fixture(t, 2);
  const before = f.pool.vault.read();
  const results = await f.run();
  assert.equal(f.calls.length, 4); assert.equal(results.filter(r => r.status === "started").length, 4);
  assert.deepEqual(f.counts(), { quotaCalls: 16, catalogCalls: 2, factories: 2, refreshes: 0 });
  assert.equal(f.pool.vault.read().selectedId, before.selectedId);
  assert.deepEqual(f.pool.vault.read().accounts.map(a => a.lastUsedAt), before.accounts.map(a => a.lastUsedAt));
  for (const claim of Object.values(f.store.read().claims)) { assert.equal(claim.status, "started"); assert.equal(claim.ownerPid, process.pid); assert.ok(claim.retryAt > T + FIVE_HOURS); }
  await f.run(); assert.equal(f.calls.length, 4, "checking priming again must not replay any active pool");
});

test("running, weekly-exhausted and unknown windows do not send a model request", async t => {
  const f = await fixture(t);
  f.starts.set("A:gemini", T - 60_000); f.starts.set("A:3p", T - 60_000);
  await f.run(); assert.equal(f.calls.length, 0); assert.equal(f.counts().factories, 0);
});

test("API errors cool down for 10 minutes without exposing response bodies, then retry when still idle", async t => {
  const f = await fixture(t);
  f.setMode("error");
  const result = await f.run();
  assert.equal(f.calls.length, 2); assert.ok(result.every(r => r.status === "failed"));
  assert.doesNotMatch(JSON.stringify(result), /fake sensitive/);
  assert.ok(Object.values(f.store.read().claims).every(c => c.status === "failed" && c.reason === "request-failed"));
  await f.run(); assert.equal(f.calls.length, 2, "immediate re-check skips during 10-minute cooldown");
  f.advance(10 * 60_000);
  f.setMode("success");
  const retried = await f.run();
  assert.equal(f.calls.length, 4);
  assert.ok(retried.every(r => r.status === "started"));
});

test("no-effect responses cool down for 10 minutes; fixed full deadlines verify start; stale started claims yield to live idle", async t => {
  const f = await fixture(t); f.setMode("no-effect");
  const result = await f.run();
  assert.equal(f.calls.length, 2); assert.ok(result.every(r => r.status === "unconfirmed"));
  await f.run(); assert.equal(f.calls.length, 2);
  f.advance(10 * 60_000);
  f.setMode("success");
  assert.ok((await f.run()).every(r => r.status === "started"));

  const f2 = await fixture(t); f2.setMode("coarse");
  assert.ok((await f2.run(async () => true, { windows: ["5h"] })).every(r => r.status === "started"));

  const f3 = await fixture(t);
  const id = f3.pool.vault.read().accounts[0]!.id;
  await f3.store.update(s => { s.claims[`${id}:gemini`] = { attemptedAt: T - 15 * 60_000, retryAt: T + WEEK, status: "started", modelId: "fake" }; });
  const r3 = await f3.run();
  assert.equal(f3.calls.length, 2);
  assert.ok(r3.every(r => r.status === "started"));
});

test("logout/busy gating sends neither metadata nor generation and is rechecked immediately before dispatch", async t => {
  const f = await fixture(t);
  assert.deepEqual(await f.run(async () => false), []); assert.equal(f.counts().quotaCalls, 0);
  let checks = 0;
  await f.run(async () => ++checks < 4);
  assert.equal(f.calls.length, 0);
  assert.equal(Object.values(f.store.read().claims)[0]?.status, "unconfirmed", "cancelled after reservation stays fail-closed");
});

test("a pending claim survives process-like reentry and prevents duplicate spending", async t => {
  const f = await fixture(t);
  const id = f.pool.vault.read().accounts[0]!.id;
  await f.store.update(s => { s.claims[`${id}:gemini`] = { attemptedAt: T, retryAt: 8.64e15, status: "pending", modelId: "gemini-flash-A", ownerPid: process.pid }; });
  await f.run(); assert.equal(f.calls.filter(c => c.kind === "gemini").length, 0); assert.equal(f.calls.filter(c => c.kind === "3p").length, 1);
});

test("explicit retry recovers only settled errors or old pending attempts whose owner has provably exited", t => {
  const claim = { attemptedAt: T, retryAt: 8.64e15, status: "pending" as const, modelId: "fake", ownerPid: 1234 };
  t.mock.method(process, "kill", () => { throw Object.assign(new Error("not present"), { code: "ESRCH" }); });
  assert.equal(retryableClaim(claim, T + 299_999), false);
  assert.equal(retryableClaim(claim, T + 300_000), true);
  assert.equal(retryableClaim({ ...claim, ownerPid: undefined }, T + WEEK), false);
  t.mock.method(process, "kill", () => true);
  assert.equal(retryableClaim(claim, T + WEEK), false, "a live or suspended owner must keep its reservation");
  t.mock.method(process, "kill", () => { throw Object.assign(new Error("unknown"), { code: "EPERM" }); });
  assert.equal(retryableClaim(claim, T + WEEK), false, "ambiguous PID errors must fail closed");
  assert.equal(retryableClaim({ ...claim, status: "failed" }), true);
  assert.equal(retryableClaim({ ...claim, status: "unconfirmed" }), true);
  assert.equal(retryableClaim({ ...claim, status: "started" }), false);
});

test("weekly cron primes each idle group once including separate Argon, never once per model", async t => {
  const f = await fixture(t, 2, true);
  const before = f.pool.vault.read();
  const results = await f.run(async () => true, { windows: ["weekly"] });
  assert.equal(f.calls.length, 6);
  assert.equal(results.filter(item => item.status === "started").length, 6);
  assert.equal(f.calls.filter(call => call.kind === "argon").length, 2);
  assert.ok(f.calls.every(call => !/opus/i.test(call.model)));
  for (const account of before.accounts) {
    const claims = f.store.read().claims;
    assert.equal(claims[`${account.id}:argon`]!.retryAt, f.calls.find(call => call.name === account.subject && call.kind === "argon")!.at + WEEK + 60_000);
    assert.equal(claims[`${account.id}:gemini`]!.retryAt, f.calls.find(call => call.name === account.subject && call.kind === "gemini")!.at + FIVE_HOURS + 60_000, "starting the weekly clock must not block the next 5h window");
  }
  await f.run(async () => true, { windows: ["weekly"] });
  assert.equal(f.calls.length, 6, "repeated cron checks cannot prime running groups twice");
  assert.equal(f.pool.vault.read().selectedId, before.selectedId);
  assert.deepEqual(f.pool.vault.read().accounts.map(account => account.lastUsedAt), before.accounts.map(account => account.lastUsedAt));
});

test("a weekly-only check skips active weekly clocks even when five-hour clocks are idle", async t => {
  const f = await fixture(t);
  f.setWeeklyRunning(true);
  await f.run(async () => true, { windows: ["weekly"] });
  assert.equal(f.calls.length, 0);
  await f.run();
  assert.equal(f.calls.length, 2, "the interactive check must still start the idle five-hour groups");
});

test("check-only confirms idle windows without generation or claiming a paid attempt", async t => {
  const f = await fixture(t, 1, true);
  const results = await f.run(async () => true, { windows: ["weekly"], dryRun: true });
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.store.read().claims, {});
  assert.equal(results.length, 3);
  assert.ok(results.every(result => result.status === "skipped" && /check only/.test(result.detail)));
});
