import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { AccountPool, type Refresh } from "../src/pool.ts";
import { Vault, type Credentials } from "../src/store.ts";

const credential = (name: string, expires = Date.now() + 3_600_000): Credentials => ({ access: JSON.stringify({ token: `fake-access-${name}`, projectId: `fake-project-${name}` }), refresh: `fake-refresh-${name}`, expires });
const fixture = (t: { after: (fn: () => void) => void }, refresh: Refresh = async c => c) => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "ag-pool-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const vault = new Vault(join(directory, "private", "vault.db"));
  return { vault, pool: new AccountPool(vault, refresh), directory };
};
const enroll = (pool: AccountPool, name: string, expires?: number) => pool.remember(credential(name, expires), { subject: `subject-${name}`, label: `${name}@example.invalid` });

test("login preserves accounts, verified identity deduplicates and survives token rotation", async t => {
  const { pool, vault } = fixture(t);
  const first = await enroll(pool, "A");
  await enroll(pool, "B");
  await pool.exhausted(first.poolAccountId, "gemini", Date.now() + 600_000);
  await pool.remember(credential("A-new"), { subject: "subject-A", label: "A@example.invalid" });
  const state = vault.read();
  assert.equal(state.accounts.length, 2);
  assert.equal(state.selectedId, first.poolAccountId);
  assert.equal(state.accounts[0]!.credential.refresh, "fake-refresh-A-new");
  assert.ok(state.accounts[0]!.cooldowns.gemini! > Date.now());
  assert.doesNotMatch(pool.summary(), /fake-access|fake-refresh|fake-project/);
});

test("selection is sticky, excludes stable identities and quota is scoped to model", async t => {
  const { pool } = fixture(t);
  const a = await enroll(pool, "A"); await enroll(pool, "B"); await pool.use("1");
  assert.equal((await pool.acquire("gemini", new Set())).id, a.poolAccountId);
  await pool.exhausted(a.poolAccountId, "gemini", Date.now() + 60_000);
  assert.notEqual((await pool.acquire("gemini", new Set())).id, a.poolAccountId);
  await pool.use("1");
  assert.equal((await pool.acquire("claude", new Set())).id, a.poolAccountId);
  assert.notEqual((await pool.acquire("claude", new Set([a.poolAccountId]))).id, a.poolAccountId);
});

test("rotation off does not bypass an exhausted selected account and reports quota depletion", async t => {
  const { pool } = fixture(t); const a = await enroll(pool, "A"); await enroll(pool, "B"); await pool.use("1");
  await pool.setRotation(false); await pool.exhausted(a.poolAccountId, "model", Date.now() + 60_000);
  await assert.rejects(pool.acquire("model", new Set()), /No eligible Antigravity account for this request\. Quota depleted/);
  await pool.closed(a.poolAccountId);
  await assert.rejects(pool.acquire("model", new Set()), /Invalid authentication or account is suspended/);
});

test("expired credentials refresh once and concurrent callers retain newest refresh token", async t => {
  let calls = 0;
  const { pool, vault } = fixture(t, async c => { calls++; await new Promise(r => setTimeout(r, 25)); assert.equal(c.refresh, "fake-refresh-A"); return credential("rotated"); });
  await enroll(pool, "A", 0);
  const result = await Promise.all(Array.from({ length: 5 }, () => pool.acquire("model", new Set())));
  assert.equal(calls, 1);
  assert.equal(new Set(result.map(r => r.apiKey)).size, 1);
  assert.equal(vault.read().accounts[0]!.credential.refresh, "fake-refresh-rotated");
});

test("cancelled caller cannot discard remotely rotated refresh token", async t => {
  const abort = new AbortController();
  const { pool, vault } = fixture(t, async () => { abort.abort(); return credential("rotated"); });
  await enroll(pool, "A", 0);
  await assert.rejects(pool.acquire("model", new Set(), abort.signal));
  assert.equal(vault.read().accounts[0]!.credential.refresh, "fake-refresh-rotated");
});

test("revoked login is disabled and skipped, transient refresh error is not disabled or leaked", async t => {
  const { pool, vault } = fixture(t, async () => { throw new Error("invalid_grant fake-refresh-A"); });
  await enroll(pool, "A", 0); const b = await enroll(pool, "B"); await pool.use("1");
  assert.equal((await pool.acquire("model", new Set())).id, b.poolAccountId);
  assert.equal(vault.read().accounts[0]!.disabled, true);
  const second = fixture(t, async () => { throw new Error("network failed fake-refresh-A"); });
  await enroll(second.pool, "A", 0);
  await assert.rejects(second.pool.acquire("model", new Set()), e => { assert.doesNotMatch(String(e), /fake-refresh/); return true; });
  assert.equal(second.vault.read().accounts[0]!.disabled, false);
});

test("a refused account is tried again after 30 minutes and comes back; one Google closed stays off (Nov 14)", async t => {
  let refuse = true;
  const { pool, vault } = fixture(t, async c => { if (refuse && c.refresh === "fake-refresh-A") throw new Error("invalid_grant fake-refresh-A"); return credential("A-fresh"); });
  const a = await enroll(pool, "A", 0); const b = await enroll(pool, "B"); await pool.use("1");
  assert.equal((await pool.acquire("model", new Set())).id, b.poolAccountId);
  assert.equal(vault.read().accounts[0]!.disabled, true);
  await pool.use("2");
  assert.equal((await pool.acquire("model", new Set([b.poolAccountId])).catch(() => null)), null, "inside the window A is still off");
  await vault.update(state => { state.accounts[0]!.refusedAt = Date.now() - 31 * 60_000; });
  refuse = false;
  assert.equal((await pool.acquire("model", new Set([b.poolAccountId]))).id, a.poolAccountId);
  assert.equal(vault.read().accounts[0]!.disabled, false);
  assert.equal(vault.read().accounts[0]!.refusedAt, undefined);
  await pool.closed(a.poolAccountId);
  await vault.update(state => { state.accounts[0]!.refusedAt = 0; });
  await assert.rejects(pool.acquire("model", new Set([b.poolAccountId])), /No eligible|needs a new login|no longer available/);
  assert.equal(vault.read().accounts[0]!.disabled, true);
});

test("removal during a refresh does not resurrect the deleted account", async t => {
  let started!: () => void, finish!: () => void;
  const refreshing = new Promise<void>(resolve => { started = resolve; });
  const releaseRefresh = new Promise<void>(resolve => { finish = resolve; });
  const { pool, vault } = fixture(t, async () => { started(); await releaseRefresh; return credential("rotated"); });
  await enroll(pool, "A", 0);
  const request = pool.acquire("model", new Set());
  await refreshing;
  const removal = pool.remove("1");
  finish();
  await Promise.all([request, removal]);
  assert.equal(vault.read().accounts.length, 0);
});

test("two real processes refresh only once under the shared vault lock", async t => {
  const { pool, vault, directory } = fixture(t); await enroll(pool, "A", 0);
  const marker = join(directory, "calls.txt");
  const helper = join(directory, "worker.mts");
  writeFileSync(helper, `import { appendFileSync } from 'node:fs';\nimport { AccountPool } from ${JSON.stringify(new URL("../src/pool.ts", import.meta.url).href)};\nimport { Vault } from ${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)};\nconst pool = new AccountPool(new Vault(${JSON.stringify(join(directory, "private", "vault.db"))}), async () => { appendFileSync(${JSON.stringify(marker)}, 'refresh\\n'); await new Promise(r => setTimeout(r,100)); return ${JSON.stringify(credential("rotated"))}; });\nawait pool.acquire('model',new Set());`);
  const run = () => new Promise<void>((resolve, reject) => { const child = spawn(process.execPath, ["--experimental-strip-types", helper], { stdio: ["ignore", "ignore", "pipe"] }); let error = ""; child.stderr.on("data", b => { error += String(b); }); child.on("error", reject); child.on("exit", code => code === 0 ? resolve() : reject(new Error(error))); });
  await Promise.all([run(), run()]);
  const { readFileSync } = await import("node:fs");
  assert.equal(readFileSync(marker, "utf8"), "refresh\n");
  assert.equal(vault.read().accounts[0]!.credential.refresh, "fake-refresh-rotated");
});

test("targeted maintenance refreshes once without changing foreground selection or recency", async t => {
  let calls = 0;
  const { pool, vault } = fixture(t, async () => { calls++; return credential("rotated"); });
  const a = await enroll(pool, "A", 0); await enroll(pool, "B");
  const before = vault.read();
  const results = await Promise.all(Array.from({ length: 4 }, () => pool.credentialFor(a.poolAccountId)));
  assert.equal(calls, 1); assert.equal(new Set(results.map(c => c.access)).size, 1);
  assert.equal(vault.read().selectedId, before.selectedId);
  assert.deepEqual(vault.read().accounts.map(a => a.lastUsedAt), before.accounts.map(a => a.lastUsedAt));
  assert.equal(vault.read().accounts[0]!.credential.refresh, "fake-refresh-rotated");
});

test("cancelled targeted refresh still durably saves Google's rotated token", async t => {
  const abort = new AbortController();
  const { pool, vault } = fixture(t, async () => { abort.abort(); return credential("rotated"); });
  const a = await enroll(pool, "A", 0); const b = await enroll(pool, "B");
  await assert.rejects(pool.credentialFor(a.poolAccountId, abort.signal));
  assert.equal(vault.read().accounts[0]!.credential.refresh, "fake-refresh-rotated");
  assert.equal(vault.read().selectedId, b.poolAccountId);
});

test("candidate scans leave selection and recency unchanged until compatible dispatch", async t => {
  let now = Date.now(); t.mock.method(Date, "now", () => now);
  const { pool, vault } = fixture(t);
  await enroll(pool, "A"); const b = await enroll(pool, "B"); await pool.use("1");
  const before = vault.read(); now += 1000;
  const candidate = await pool.acquire("model", new Set([before.selectedId!]), undefined, false);
  assert.equal(candidate.id, b.poolAccountId);
  assert.equal(vault.read().selectedId, before.selectedId);
  assert.deepEqual(vault.read().accounts.map(account => account.lastUsedAt), before.accounts.map(account => account.lastUsedAt));
  await pool.activate(candidate.id, candidate.selectionAtAcquire);
  assert.equal(vault.read().selectedId, b.poolAccountId);
  assert.equal(vault.read().accounts.find(account => account.id === b.poolAccountId)!.lastUsedAt, now);
});

test("dispatch retains a different explicitly selected account", async t => {
  const { pool, vault } = fixture(t);
  await enroll(pool, "A"); await enroll(pool, "B"); const c = await enroll(pool, "C"); await pool.use("1");
  const candidate = await pool.acquire("model", new Set([vault.read().selectedId!]), undefined, false);
  await pool.use("3");
  await pool.activate(candidate.id, candidate.selectionAtAcquire);
  assert.equal(vault.read().selectedId, c.poolAccountId);
});

test("removed, cancelled or newly rotation-disabled candidates cannot dispatch", async t => {
  for (const mode of ["removed", "cancelled", "rotation-off"]) {
    const { pool, vault } = fixture(t);
    const a = await enroll(pool, "A"); await enroll(pool, "B"); await pool.use("1");
    const candidate = await pool.acquire("model", new Set([a.poolAccountId]), undefined, false);
    const controller = new AbortController();
    if (mode === "removed") await pool.remove("2");
    if (mode === "cancelled") controller.abort();
    if (mode === "rotation-off") await pool.setRotation(false);
    await assert.rejects(pool.activate(candidate.id, candidate.selectionAtAcquire, controller.signal));
    assert.equal(vault.read().selectedId, a.poolAccountId);
    assert.equal(vault.read().accounts.length, mode === "removed" ? 1 : 2);
  }
});

test("fresh tokens never acquire a SQLite write lock in credentialFor or acquire", async t => {
  const { pool, vault } = fixture(t);
  const a = await enroll(pool, "A");
  let release!: () => void;
  const hold = vault.update(() => new Promise<void>(resolve => { release = resolve; }));
  await new Promise(resolve => setTimeout(resolve, 20));
  try {
    const cred = await pool.credentialFor(a.poolAccountId);
    assert.equal(cred.refresh, "fake-refresh-A");
    const acquired = await pool.acquire("model", new Set());
    assert.equal(acquired.id, a.poolAccountId);
  } finally {
    release();
    await hold;
  }
});
