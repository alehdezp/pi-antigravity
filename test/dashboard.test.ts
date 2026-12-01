import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import test from "node:test";
import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { QuotaDashboard } from "../src/dashboard.ts";
import { AccountPool } from "../src/pool.ts";
import { cachedQuotaRows } from "../src/quota.ts";
import { formatQuotaRows } from "../src/quota-view.ts";
import type { QuotaSnapshot } from "../src/quota-types.ts";
import type { PrimeResult } from "../src/priming.ts";
import { UsageStore, UsageStoreLockedError, Vault, type Credentials } from "../src/store.ts";

const SLOT = "antigravity-accounts-quota";
const TEST_ENDPOINT = "https://mock-antigravity.example.invalid";
const QUOTA_URL = `${TEST_ENDPOINT}/v1internal:retrieveUserQuotaSummary`;
process.env.ANTIGRAVITY_ENDPOINT = TEST_ENDPOINT;
const HOUR = 3_600_000;

const credential = (name: string): Credentials => ({
  access: JSON.stringify({ token: `fake-token-${name}`, projectId: `fake-project-${name}` }),
  refresh: `fake-refresh-${name}`,
  expires: Date.now() + HOUR,
});

function quotaResponse(): Response {
  const reset = Date.now() + 4 * HOUR;
  return Response.json({
    groups: [
      {
        displayName: "Gemini Models",
        buckets: [
          { bucketId: "gemini-5h", window: "5h", remainingFraction: 0.42, resetTime: new Date(reset).toISOString() },
          { bucketId: "gemini-weekly", window: "weekly", remainingFraction: 0.88, resetTime: new Date(reset + 48 * HOUR).toISOString() },
        ],
      },
      {
        displayName: "Claude and GPT models",
        buckets: [
          { bucketId: "3p-5h", window: "5h", remainingFraction: 0.5, resetTime: new Date(reset).toISOString() },
          { bucketId: "3p-weekly", window: "weekly", remainingFraction: 0.25, resetTime: new Date(reset + 24 * HOUR).toISOString() },
        ],
      },
    ],
  });
}

const cachedSnapshot = (): QuotaSnapshot => ({
  fetchedAt: Date.now(),
  groups: [
    {
      id: '["gemini-5h"]',
      name: "Gemini Models",
      buckets: [{ id: "gemini-5h", window: "5h", remainingFraction: 0.42, resetAt: Date.now() + HOUR, timer: "running" }],
    },
  ],
});

type WidgetCall = { slot: string; widget: unknown };
type ContextOptions = { configured?: boolean; mode?: "tui" | "rpc"; hasUI?: boolean; idle?: boolean; confirm?: boolean };

function makeContext(options: ContextOptions = {}) {
  const state = {
    configured: options.configured ?? true,
    mode: options.mode ?? "tui",
    hasUI: options.hasUI ?? true,
    idle: options.idle ?? true,
    answer: options.confirm ?? true,
  };
  const widgets: WidgetCall[] = [];
  const notifications: string[] = [];
  const confirms: string[] = [];
  const ui = {
    widgets,
    notifications,
    confirms,
    setWidget(slot: string, widget: unknown) { widgets.push({ slot, widget }); },
    notify(message: string) { notifications.push(message); },
    setStatus() {},
    confirm(title: string) { confirms.push(title); return Promise.resolve(state.answer); },
  };
  const ctx = {
    hasUI: state.hasUI,
    mode: state.mode,
    signal: new AbortController().signal,
    isIdle: () => state.idle,
    ui,
    modelRegistry: {
      getProviderAuthStatus(provider: string) {
        assert.equal(provider, "antigravity");
        return { configured: state.configured };
      },
    },
  };
  return { ctx: ctx as unknown as ExtensionContext, ui, state };
}

function makeHarness(t: { after: (callback: () => void) => void }) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "ag-dashboard-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const vault = new Vault(join(directory, "antigravity-accounts", "vault.db"));
  const store = new UsageStore(join(directory, "antigravity-accounts", "usage.db"));
  const counts = { base: 0, refresh: 0 };
  const pool = new AccountPool(vault, async current => { counts.refresh += 1; return current; });
  // Any call here would mean a read-only dashboard path started a provider or an inference request.
  const base: ExtensionFactory = () => {
    counts.base += 1;
    throw new Error("provider factory must not run for view-only dashboard actions");
  };
  const dashboard = new QuotaDashboard(pool, store, base);
  t.after(() => dashboard.close());
  const remember = async (name: string) => (await pool.remember(credential(name), { subject: `subject-${name}`, label: `${name}@example.invalid` })).poolAccountId;
  return { directory, vault, store, pool, dashboard, counts, remember };
}

/**
 * Holds a real write transaction on a store from another process, so dashboard paths meet genuine
 * SQLite contention. `test/hold-store.ts` parks inside `update` until the helper is stopped.
 */
function holdStore(path: string, kind: "vault" | "usage", t: { after: (callback: () => void) => void }): Promise<void> {
  const child: ChildProcess = spawn(process.execPath, ["--experimental-strip-types", join(import.meta.dirname, "hold-store.ts"), path, kind], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => child.kill("SIGKILL"));
  return new Promise((resolve, reject) => {
    let out = "";
    child.stdout!.on("data", chunk => { out += chunk; if (out.includes("held")) resolve(); });
    child.on("error", reject);
    child.on("exit", code => reject(new Error(`hold helper exited ${code} before holding`)));
  });
}

test("a busy ledger is reported safely for automatic and explicit dashboard actions", async t => {
  const h = makeHarness(t);
  await h.remember("A");
  await h.store.update(state => { state.autoPrime = true; });
  t.mock.method(globalThis, "fetch", async () => quotaResponse());
  t.mock.method(h.store, "update", async () => { throw new UsageStoreLockedError(); });
  const { ctx, ui } = makeContext();
  await h.dashboard.start(ctx);
  await h.dashboard.prime(ctx);
  await h.dashboard.setAuto(ctx, false);
  await h.dashboard.retry(ctx);
  const warning = "Quota usage store is busy: another writer held it past the wait limit. Nothing needs removing; the next check retries.";
  assert.equal(ui.notifications.filter(message => message === warning).length, 4);
  assert.ok(ui.notifications.every(message => !/fake-token|fake-refresh/.test(message)));
  assert.equal(h.counts.base, 0);
});


test("show renders every account from metadata-only calls and leaves the selection alone", async t => {
  const h = makeHarness(t);
  const ids = [await h.remember("A"), await h.remember("B"), await h.remember("C")];
  await h.pool.use("1");
  const before = h.vault.read();
  const lastUsedBefore = Object.fromEntries(before.accounts.map(account => [account.id, account.lastUsedAt]));

  const urls: string[] = [];
  const fetchMock = t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    urls.push(String(url));
    assert.equal(init?.method, "POST");
    assert.match(String(new Headers(init?.headers).get("Authorization")), /^Bearer fake-token-[ABC]$/);
    return quotaResponse();
  });

  const { ctx, ui } = makeContext();
  await h.dashboard.show(ctx);

  assert.deepEqual(urls, [QUOTA_URL, QUOTA_URL, QUOTA_URL], "one quota metadata call per enabled account");
  assert.equal(fetchMock.mock.callCount(), 3);
  assert.equal(h.counts.base, 0, "no provider factory was invoked");
  assert.equal(h.counts.refresh, 0, "no token refresh was needed or attempted");

  const rows = cachedQuotaRows(h.pool, h.store);
  assert.equal(rows.length, 3);
  for (const id of ids) {
    const snapshot = h.store.read().snapshots[id];
    assert.ok(snapshot, `snapshot stored for ${id}`);
    assert.equal(snapshot.error, undefined);
    assert.equal(snapshot.groups.length, 2);
  }

  const text = ui.notifications.at(-1)!;
  assert.ok(ui.widgets.every(call => call.slot === SLOT && call.widget === undefined));
  for (const label of ["A@example.invalid", "B@example.invalid", "C@example.invalid"]) assert.ok(text.includes(label), text);
  assert.ok(text.includes("> 1. A@example.invalid"));
  assert.ok(text.includes("Gemini"));
  assert.ok(text.includes("Claude/GPT"));
  assert.ok(text.includes("5h 42.00%"));
  assert.ok(text.includes("Wk 88.00%"));
  assert.ok(formatQuotaRows(rows, 80).every(line => visibleWidth(line) <= 80));
  assert.doesNotMatch(text, /\/ag-accounts hide/);

  const after = h.vault.read();
  assert.equal(after.selectedId, before.selectedId, "quota reads never move the selection");
  assert.deepEqual(Object.fromEntries(after.accounts.map(account => [account.id, account.lastUsedAt])), lastUsedBefore, "quota reads never mark accounts as used");
});

test("attach is read-only: auto prime defaults off and nothing is fetched or generated", async t => {
  const h = makeHarness(t);
  await h.remember("A");
  const fetchMock = t.mock.method(globalThis, "fetch", async () => { throw new Error("attach must not fetch"); });
  const { ctx, ui } = makeContext();

  assert.equal(h.store.read().autoPrime, false, "automatic priming is off by default");
  h.dashboard.attach(ctx);

  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(h.counts.base, 0);
  assert.equal(h.counts.refresh, 0);
  assert.deepEqual(ui.widgets, [], "attaching must not touch the terminal");
});

test("repeated shows report refreshed data without mounting a widget or scheduling an interval", async t => {
  const h = makeHarness(t);
  await h.remember("A");
  const fetchMock = t.mock.method(globalThis, "fetch", async () => quotaResponse());
  const interval = t.mock.method(globalThis, "setInterval", () => { throw new Error("dashboard must not schedule an interval"); });
  const { ctx, ui } = makeContext();
  await h.dashboard.show(ctx);
  await h.dashboard.show(ctx);
  assert.equal(fetchMock.mock.callCount(), 2);
  assert.equal(interval.mock.callCount(), 0);
  assert.equal(ui.notifications.filter(message => message.startsWith("AG quota")).length, 2);
  assert.equal(ui.notifications.filter(message => message === "Checking account quotas…").length, 2);
  assert.ok(ui.notifications.filter(message => message.startsWith("AG quota")).every(message => message.includes("5h 42.00%")));
  assert.ok(ui.widgets.every(call => call.widget === undefined));
});

test("close aborts pending work and prevents stale notifications", async t => {
  const h = makeHarness(t);
  await h.remember("A");
  let release!: () => void;
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { started = resolve; });
  t.mock.method(globalThis, "fetch", async () => { started(); await waiting; return quotaResponse(); });
  const { ctx, ui } = makeContext();
  const showing = h.dashboard.show(ctx);
  await entered;
  assert.deepEqual(ui.notifications, ["Checking account quotas…"], "acknowledge the command before metadata completes");
  h.dashboard.close();
  release();
  await showing;
  assert.deepEqual(ui.notifications, ["Checking account quotas…"], "closing prevents a late quota report");
  assert.ok(ui.widgets.every(call => call.widget === undefined));
});

test("logged-out context blocks show, prime and setAuto while the pool and cache survive", async t => {
  const h = makeHarness(t);
  const ids = [await h.remember("A"), await h.remember("B")];
  await h.store.update(state => { for (const id of ids) state.snapshots[id] = cachedSnapshot(); });
  const cached = h.store.read().snapshots;
  const fetchMock = t.mock.method(globalThis, "fetch", async () => { throw new Error("logged-out dashboards must not fetch"); });
  const { ctx, ui } = makeContext({ configured: false });

  assert.equal(h.vault.read().accounts.length, 2, "the pool itself is populated");
  await assert.rejects(h.dashboard.show(ctx), /Use \/login antigravity/);
  await assert.rejects(h.dashboard.prime(ctx), /Use \/login antigravity/);
  await assert.rejects(h.dashboard.setAuto(ctx, true), /Use \/login antigravity/);
  await assert.rejects(h.dashboard.setAuto(ctx, false), /Use \/login antigravity/);

  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(ui.confirms.length, 0, "logout is refused before any confirmation prompt");
  assert.deepEqual(ui.widgets, [], "no panel is registered while logged out");
  assert.equal(h.store.read().autoPrime, false);
  assert.deepEqual(h.store.read().snapshots, cached, "cached quota is retained, not zeroed");
  assert.equal(h.counts.base, 0);
  assert.equal(h.counts.refresh, 0);
});

test("declining the auto-prime confirmation persists nothing and sends nothing", async t => {
  const h = makeHarness(t);
  await h.remember("A");
  const fetchMock = t.mock.method(globalThis, "fetch", async () => { throw new Error("declined auto prime must not fetch"); });
  const { ctx, ui } = makeContext({ confirm: false });

  await h.dashboard.setAuto(ctx, true);

  assert.equal(ui.confirms.length, 1);
  assert.match(ui.confirms[0], /Start quota clocks automatically/);
  assert.equal(h.store.read().autoPrime, false);
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(h.counts.base, 0);
  assert.deepEqual(ui.notifications, []);
});

test("turning auto prime off is recorded and sends nothing", async t => {
  const h = makeHarness(t);
  await h.remember("A");
  await h.store.update(state => { state.autoPrime = true; });
  const fetchMock = t.mock.method(globalThis, "fetch", async () => { throw new Error("disabling auto prime must not fetch"); });
  const { ctx, ui } = makeContext();

  await h.dashboard.setAuto(ctx, false);

  assert.equal(h.store.read().autoPrime, false);
  assert.match(ui.notifications.at(-1)!, /Automatic priming disabled/);
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(h.counts.base, 0);
  assert.deepEqual(ui.widgets, [], "setting auto must not mount or clear widgets");
});

test("non-TUI contexts receive the formatted rows instead of a widget", async t => {
  const h = makeHarness(t);
  await h.remember("A");
  t.mock.method(globalThis, "fetch", async () => quotaResponse());
  const { ctx, ui } = makeContext({ mode: "rpc", hasUI: false });

  await h.dashboard.show(ctx);

  assert.equal(ui.widgets.length, 0, "no widget in a non-TUI session");
  const message = ui.notifications.at(-1)!;
  assert.ok(message.includes("A@example.invalid"), message);
  assert.ok(message.includes("5h 42.00%"), message);
  assert.ok(message.includes("Wk 88.00%"), message);
  assert.ok(message.includes("\n"), "rows are returned as text, one per line");
});

test("auto enable, show and startup check running groups without scheduling or generation", async t => {
  const h = makeHarness(t);
  await h.remember("A");
  const fetchMock = t.mock.method(globalThis, "fetch", async () => quotaResponse());
  const interval = t.mock.method(globalThis, "setInterval", () => { throw new Error("unexpected interval"); });
  const { ctx, ui, state } = makeContext();
  const background: Promise<void>[] = [];
  const start = h.dashboard.start.bind(h.dashboard);
  t.mock.method(h.dashboard, "start", (context: ExtensionContext) => {
    const work = start(context);
    background.push(work);
    return work;
  });
  await h.dashboard.setAuto(ctx, true);
  assert.equal(h.store.read().autoPrime, true);
  assert.ok(fetchMock.mock.callCount() > 0, "enabling performs an initial check");
  const beforeShow = fetchMock.mock.callCount();
  await h.dashboard.show(ctx);
  await Promise.all(background);
  assert.ok(fetchMock.mock.callCount() >= beforeShow + 2, "show refreshes and runs the automatic check");
  assert.match(ui.notifications.at(-1)!, /5h 42\.00%/);
  assert.doesNotMatch(ui.notifications.at(-1)!, /skipped|Requested windows|No eligible account pools/);
  const noticesBeforeStart = ui.notifications.length;
  const beforeStart = fetchMock.mock.callCount();
  await h.dashboard.start(ctx);
  assert.ok(fetchMock.mock.callCount() > beforeStart, "startup runs the automatic check");
  assert.equal(ui.notifications.length, noticesBeforeStart, "routine skipped startup checks are silent");
  assert.equal(interval.mock.callCount(), 0);
  assert.equal(h.counts.base, 0);
  assert.deepEqual(h.store.read().claims, {});
  state.idle = false;
  const beforeBusy = fetchMock.mock.callCount();
  await h.dashboard.start(ctx);
  assert.equal(fetchMock.mock.callCount(), beforeBusy);
  state.configured = false;
  await h.dashboard.start(ctx);
  assert.equal(fetchMock.mock.callCount(), beforeBusy);
});

test("startup with auto disabled is read-only and sends no requests", async t => {
  const h = makeHarness(t);
  await h.remember("A");
  const fetchMock = t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected fetch"); });
  await h.dashboard.start(makeContext().ctx);
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(h.counts.base, 0);
});

test("a busy quota command is silent and does no metadata, refresh, generation or UI work until settlement", async t => {
  const h = makeHarness(t);
  await h.remember("A");
  await h.store.update(state => { state.autoPrime = true; });
  const before = h.vault.read();
  const fetchMock = t.mock.method(globalThis, "fetch", async () => quotaResponse());
  const { ctx, ui, state } = makeContext({ idle: false });
  await h.dashboard.show(ctx);
  await h.dashboard.show(ctx);
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.equal(ui.notifications.length, 0);
  assert.deepEqual(ui.widgets, []);
  assert.equal(h.counts.refresh, 0);
  assert.equal(h.counts.base, 0);
  assert.deepEqual(h.vault.read(), before);
  await h.dashboard.settled(ctx);
  assert.equal(fetchMock.mock.callCount(), 0);
  state.idle = true;
  await h.dashboard.settled(ctx);
  assert.ok(fetchMock.mock.callCount() > 0);
  assert.equal(ui.notifications.filter(message => message.startsWith("AG quota")).length, 1, "duplicate busy commands coalesce into one report");
  assert.match(ui.notifications.at(-1)!, /5h 42\.00%/);
  const noticeCount = ui.notifications.length;
  await h.dashboard.settled(ctx);
  assert.equal(ui.notifications.length, noticeCount);
});

test("a new foreground run cancels only maintenance, never its signal, and defers the report", async t => {
  const h = makeHarness(t);
  await h.remember("A");
  let release!: () => void;
  let entered!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  let maintenanceSignal: AbortSignal | undefined;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    calls++;
    if (calls === 1) { maintenanceSignal = init?.signal ?? undefined; entered(); await waiting; }
    return quotaResponse();
  });
  const { ctx, ui, state } = makeContext();
  const foreground = ctx.signal!;
  const showing = h.dashboard.show(ctx);
  await started;
  state.idle = false;
  h.dashboard.pause();
  assert.equal(maintenanceSignal?.aborted, true);
  assert.equal(foreground.aborted, false);
  release();
  await showing;
  assert.deepEqual(ui.notifications, ["Checking account quotas…"], "no notification is added during foreground streaming");
  assert.deepEqual(ui.widgets, []);
  state.idle = true;
  await h.dashboard.settled(ctx);
  assert.equal(ui.notifications.filter(message => message.startsWith("AG quota")).length, 1);
  assert.equal(foreground.aborted, false);
});

test("explicit priming while busy defers without enabling automatic priming", async t => {
  const h = makeHarness(t);
  await h.remember("A");
  const fetchMock = t.mock.method(globalThis, "fetch", async () => quotaResponse());
  const { ctx, ui, state } = makeContext({ idle: false });
  await h.dashboard.prime(ctx);
  assert.equal(fetchMock.mock.callCount(), 0);
  assert.deepEqual(ui.notifications, []);
  assert.deepEqual(ui.widgets, []);
  state.idle = true;
  await h.dashboard.settled(ctx);
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.equal(ui.notifications.length, 1);
  assert.equal(h.store.read().autoPrime, false);
});

test("an already aborted agent signal does not poison an idle maintenance check", async t => {
  const h = makeHarness(t);
  await h.remember("A");
  const fetchMock = t.mock.method(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    assert.equal(init?.signal?.aborted, false);
    return quotaResponse();
  });
  const { ctx, ui } = makeContext();
  const previousAgentSignal = AbortSignal.abort();
  await h.dashboard.show({ ...ctx, signal: previousAgentSignal });
  assert.equal(fetchMock.mock.callCount(), 1);
  assert.equal(ui.notifications.filter(message => message.startsWith("AG quota")).length, 1);
  assert.equal(previousAgentSignal.aborted, true, "maintenance never resets the agent's signal");
});

test("quota reports omit skipped groups but preserve starts, failures, uncertain attempts and ledger warnings", async t => {
  const h = makeHarness(t);
  const id = await h.remember("A");
  const { ctx, ui } = makeContext();
  t.mock.method(globalThis, "fetch", async () => quotaResponse());
  await h.store.update(state => {
    state.autoPrime = true;
    state.claims[`${id}:gemini`] = { attemptedAt: Date.now(), retryAt: 8.64e15, status: "unconfirmed", modelId: "fake-flash", reason: "start-not-verified" };
  });
  const results: PrimeResult[] = [
    { accountId: id, label: "A@example.invalid", group: "Routine group", status: "skipped", detail: "Requested windows are running, unavailable, exhausted or not confirmed idle." },
    { accountId: id, label: "A@example.invalid", group: "Started group", status: "started", detail: "Verified clock." },
    { accountId: id, label: "A@example.invalid", group: "Failed group", status: "failed", detail: "Request failed." },
    { accountId: id, label: "A@example.invalid", group: "Uncertain group", status: "unconfirmed", detail: "Automatic retries blocked." },
  ];
  t.mock.method(h.dashboard as unknown as { runPrime(): Promise<typeof results> }, "runPrime", async () => results);
  await h.dashboard.show(ctx);
  const report = ui.notifications.join("\n");
  assert.doesNotMatch(report, /Routine group|skipped|Requested windows/);
  assert.match(report, /Started group: started/);
  assert.match(report, /Failed group: failed/);
  assert.match(report, /Uncertain group: unconfirmed/);
  assert.match(report, /prime unconfirmed \(start-not-verified\)/);
  assert.equal(results.length, 4, "presentation filtering does not remove maintenance results");
});

test("explicit priming reports one short summary when every group is skipped", async t => {
  const h = makeHarness(t);
  await h.remember("A");
  const { ctx, ui } = makeContext();
  t.mock.method(globalThis, "fetch", async () => quotaResponse());
  await h.dashboard.prime(ctx);
  assert.deepEqual(ui.notifications, ["No new priming requests sent. Check /ag-accounts for blocked attempts."]);
  assert.equal(h.counts.base, 0);
});

test("fresh quotas are visible before automatic priming completes", { timeout: 5_000 }, async t => {
  const h = makeHarness(t);
  await h.remember("A");
  await h.store.update(state => { state.autoPrime = true; });
  t.mock.method(globalThis, "fetch", async () => quotaResponse());
  const { ctx, ui } = makeContext();
  let completed!: () => void;
  const completion = new Promise<void>(resolve => { completed = resolve; });
  const notify = ui.notify.bind(ui);
  t.mock.method(ui, "notify", (message: string) => { notify(message); if (message.includes("Verified clock.")) completed(); });
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(h.dashboard as unknown as { runPrime(): Promise<PrimeResult[]> }, "runPrime", async () => {
    entered();
    await waiting;
    return [{ accountId: "fake", label: "A", group: "Gemini", status: "started", detail: "Verified clock." }];
  });
  const showing = h.dashboard.show(ctx);
  await started;
  try {
    await showing;
    assert.equal(ui.notifications[0], "Checking account quotas…");
    assert.match(ui.notifications[1]!, /AG quota[\s\S]*5h 42\.00%/);
    assert.doesNotMatch(ui.notifications.join("\n"), /Verified clock/);
  } finally { release(); await completion; }
  assert.match(ui.notifications.at(-1)!, /Gemini: started.*Verified clock/);
  assert.equal(ui.notifications.filter(message => message.startsWith("AG quota")).length, 1);
});

test("quota reports finish while startup maintenance is still blocked", { timeout: 5_000 }, async t => {
  const h = makeHarness(t);
  await h.remember("A");
  await h.store.update(state => { state.autoPrime = true; });
  t.mock.method(globalThis, "fetch", async () => quotaResponse());
  const { ctx, ui } = makeContext();
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const waiting = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(h.dashboard as unknown as { runPrime(): Promise<PrimeResult[]> }, "runPrime", async () => {
    entered();
    await waiting;
    return [];
  });
  const starting = h.dashboard.start(ctx);
  await started;
  try {
    await h.dashboard.show(ctx);
    assert.match(ui.notifications.at(-1)!, /5h 42\.00%/);
    assert.equal(ui.notifications.filter(message => message.startsWith("AG quota")).length, 1);
    assert.doesNotMatch(ui.notifications.join("\n"), /queued|already running/);
    assert.equal(h.counts.base, 0);
  } finally { release(); await starting; }
});

test("a real held transaction does not block live quotas or disturb paid claims", { timeout: 10_000 }, async t => {
  const h = makeHarness(t);
  const id = await h.remember("A");
  await h.store.update(state => {
    state.autoPrime = true;
    state.claims[`${id}:gemini`] = { attemptedAt: Date.now(), retryAt: 8.64e15, status: "pending", ownerPid: process.pid, modelId: "fake-flash" };
  });
  // A second process holds usage.db, so the dashboard's fast-failing save path is the real one.
  const before = h.store.read();
  await holdStore(join(h.directory, "antigravity-accounts", "usage.db"), "usage", t);
  t.mock.method(globalThis, "fetch", async () => quotaResponse());
  const { ctx, ui } = makeContext();
  await h.dashboard.show(ctx);
  assert.match(ui.notifications.at(-1)!, /5h 42\.00%/);
  assert.match(ui.notifications.at(-1)!, /cache could not be saved/);
  assert.equal(h.counts.base, 0, "a blocked cache cannot trigger automatic generation");
  assert.deepEqual(h.store.read(), before, "the claim ledger is untouched");
});

test("report metadata calls run concurrently across accounts", { timeout: 5_000 }, async t => {
  const h = makeHarness(t);
  for (const name of ["A", "B", "C"]) await h.remember(name);
  let entered = 0, release!: () => void;
  const allStarted = new Promise<void>(resolve => { release = resolve; });
  t.mock.method(globalThis, "fetch", async () => {
    if (++entered === 3) release();
    await allStarted;
    return quotaResponse();
  });
  const { ctx, ui } = makeContext();
  await h.dashboard.show(ctx);
  assert.equal(entered, 3);
  assert.match(ui.notifications.at(-1)!, /5h 42\.00%/);
});
