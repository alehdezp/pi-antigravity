import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import type { ExtensionFactory, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { runMaintenance } from "../src/maintenance.ts";
import { UsageStore } from "../src/store.ts";
import type { primeAccounts } from "../src/priming.ts";

const fakeBase: ExtensionFactory = pi => {
  const provider = {
    oauth: { refreshToken: async () => { throw new Error("unexpected refresh"); } },
    refreshModels: async () => [], streamSimple: () => { throw new Error("unexpected generation"); },
  } as unknown as ProviderConfig;
  pi.registerProvider("antigravity", provider);
};

test("maintenance gates on stored OAuth and the auto switch, and rechecks both", async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ag-maintenance-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new UsageStore(join(dir, "antigravity-accounts", "usage.db"));
  let calls = 0;
  const prime: typeof primeAccounts = async (_pool, _store, _base, options) => {
    calls++;
    assert.deepEqual((options as { windows?: string[] }).windows, ["weekly"]);
    assert.equal((options as { dryRun?: boolean }).dryRun, true);
    assert.ok(options.signal && !options.signal.aborted);
    assert.equal(await options.allowed(), true);
    writeFileSync(join(dir, "auth.json"), "{}");
    assert.equal(await options.allowed(), false, "logout is rechecked before work");
    return [];
  };
  assert.equal((await runMaintenance({ agentDir: dir, base: fakeBase, prime })).status, "skipped");
  await store.update(state => { state.autoPrime = true; });
  assert.equal((await runMaintenance({ agentDir: dir, base: fakeBase, prime })).status, "skipped");
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ antigravity: { type: "oauth", access: "fake", refresh: "fake", expires: 1 } }));
  await store.update(state => { state.autoPrime = false; });
  assert.equal((await runMaintenance({ agentDir: dir, base: fakeBase, prime })).status, "skipped");
  await store.update(state => { state.autoPrime = true; });
  assert.equal((await runMaintenance({ agentDir: dir, base: fakeBase, prime, dryRun: true })).status, "completed");
  assert.equal(calls, 1);
});

test("all-window mode is explicit and both modes retain check-only behavior", async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ag-maintenance-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new UsageStore(join(dir, "antigravity-accounts", "usage.db"));
  await store.update(state => { state.autoPrime = true; });
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ antigravity: { type: "oauth", access: "fake", refresh: "fake", expires: 1 } }));
  const seen: { windows?: string[]; dryRun?: boolean }[] = [];
  const prime: typeof primeAccounts = async (_pool, _store, _base, options) => {
    seen.push({ windows: options.windows, dryRun: options.dryRun });
    return [];
  };
  await runMaintenance({ agentDir: dir, base: fakeBase, prime, dryRun: true });
  await runMaintenance({ agentDir: dir, base: fakeBase, prime, dryRun: true, allWindows: true });
  assert.deepEqual(seen, [
    { windows: ["weekly"], dryRun: true },
    { windows: ["5h", "weekly"], dryRun: true },
  ]);
});

test("a legacy usage.json gates the cron run before usage.db exists", async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ag-maintenance-legacy-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // An upgraded install: the switch and the ledger still live in the pre-SQLite document.
  mkdirSync(join(dir, "antigravity-accounts"), { mode: 0o700 });
  writeFileSync(join(dir, "antigravity-accounts", "usage.json"), JSON.stringify({ autoPrime: true, snapshots: {}, claims: {} }), { mode: 0o600 });
  writeFileSync(join(dir, "auth.json"), JSON.stringify({ antigravity: { type: "oauth", access: "fake", refresh: "fake", expires: 1 } }));
  let ran = false;
  const prime: typeof primeAccounts = async () => { ran = true; return []; };
  // The gate reads the store before anything writes, so an empty default here would disable priming forever.
  assert.equal((await runMaintenance({ agentDir: dir, base: fakeBase, prime })).status, "completed");
  assert.equal(ran, true);
});

test("CLI selects and labels modes and rejects conflicting or malformed flags before work", t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ag-maintenance-cli-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (...args: string[]) => spawnSync(process.execPath, ["--experimental-strip-types", "src/maintenance.ts", "--agent-dir", dir, ...args], { cwd: process.cwd(), encoding: "utf8" });
  for (const args of [[], ["--weekly"], ["--weekly", "--check"]]) {
    const result = run(...args);
    assert.equal(result.status, 0);
    assert.match(result.stdout, /^Weekly maintenance skipped/);
  }
  const all = run("--all-windows", "--check");
  assert.equal(all.status, 0);
  assert.match(all.stdout, /^All-window maintenance skipped/);
  for (const args of [["--weekly", "--all-windows"], ["--all-windows", "--weekly"], ["--all-windows", "--all-windows"], ["--check", "--check"], ["--agent-dir"], ["--bad"]]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^(Weekly|All-window) maintenance failed\.\s*$/);
  }
});

test("CLI failures do not echo arguments or raw errors", () => {
  const result = spawnSync(process.execPath, ["--experimental-strip-types", "src/maintenance.ts", "--sensitive-secret"], { cwd: process.cwd(), encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr.trim(), "Weekly maintenance failed.");
});
