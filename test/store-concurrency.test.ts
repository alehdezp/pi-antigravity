import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { UsageStore, UsageStoreLockedError, Vault, VaultDomainError, VaultLockedError } from '../src/store.ts';

const LOCKED_VAULT = 'Antigravity vault is busy: another writer held the store past the wait limit.';
const LOCKED_USAGE = 'Antigravity usage store is busy: another writer held the store past the wait limit.';

const kind = process.env.CONCURRENCY_KIND;
if (kind) {
  const path = process.env.CONCURRENCY_PATH!;
  const mode = process.env.CONCURRENCY_MODE;
  const rounds = Number(process.env.CONCURRENCY_ROUNDS ?? 1);
  const delay = Number(process.env.CONCURRENCY_DELAY ?? 20);
  const holdMs = Number(process.env.CONCURRENCY_HOLD_MS ?? 60_000);
  if (kind === 'vault') {
    const vault = new Vault(path);
    // `hold` announces the open write transaction and then parks until the parent kills it.
    if (mode === 'hold') await vault.update(async state => {
      process.stdout.write('held\n');
      state.managed = true;
      await new Promise(resolve => setTimeout(resolve, holdMs));
    });
    else for (let i = 0; i < rounds; i++) await vault.update(async state => {
      const count = state.accounts[0].lastUsedAt;
      await new Promise(resolve => setTimeout(resolve, delay));
      state.accounts[0].lastUsedAt = count + 1;
    });
  } else {
    const store = new UsageStore(path);
    if (mode === 'hold') await store.update(async state => {
      process.stdout.write('held\n');
      state.autoPrime = true;
      await new Promise(resolve => setTimeout(resolve, holdMs));
    });
    else for (let i = 0; i < rounds; i++) await store.update(async state => {
      const current = state.claims['a:m'];
      await new Promise(resolve => setTimeout(resolve, delay));
      state.claims['a:m'] = { attemptedAt: (current?.attemptedAt ?? 0) + 1, retryAt: 0, status: 'pending', modelId: 'm' };
    });
  }
} else {
  const account = () => ({ id: 'a', subject: 'subject', label: 'test', credential: { access: 'fake-access', refresh: 'fake-refresh', expires: 100 }, disabled: false, cooldowns: {}, lastUsedAt: 0, addedAt: 1 });
  // macOS /var is a symlink and the store refuses a symlinked ancestor, so every fixture is realpath'd.
  function fixture() {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'concurrency-test-'));
    return { root, dir: join(root, 'private'), cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }
  function launch(path: string, kind: 'vault' | 'usage', mode: 'hold' | 'increment', env: Record<string, string> = {}): ChildProcess {
    return spawn(process.execPath, ['--experimental-strip-types', import.meta.filename], {
      env: { ...process.env, CONCURRENCY_PATH: path, CONCURRENCY_KIND: kind, CONCURRENCY_MODE: mode, ...env },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
  }
  /** Resolves once the child reports that its write transaction is open and holding the database. */
  const holding = (child: ChildProcess) => new Promise<void>((resolve, reject) => {
    let out = '';
    child.stdout!.on('data', chunk => {
      out += chunk;
      if (out.includes('held')) resolve();
    });
    child.on('error', reject);
    child.on('exit', code => reject(new Error(`child exited ${code} before holding`)));
  });
  const exited = (child: ChildProcess) => new Promise<void>(resolve => child.on('exit', () => resolve()));
  // A second store instance is a second SQLite connection, so it contends exactly like another process does.
  function holdVault(vault: Vault) {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = vault.update(async state => { entered(); await gate; state.managed = true; });
    return { pending, started, release: () => { release(); return pending; } };
  }
  function holdUsage(store: UsageStore) {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const pending = store.update(async state => { entered(); await gate; state.autoPrime = true; });
    return { pending, started, release: () => { release(); return pending; } };
  }

  test('cross-process updates serialize without losing a write', async () => {
    const f = fixture();
    try {
      const path = join(f.dir, 'vault.db');
      const vault = new Vault(path);
      await vault.update(state => { state.accounts.push(account()); });
      const children = [0, 1, 2].map(() => launch(path, 'vault', 'increment', { CONCURRENCY_ROUNDS: '3' }));
      await Promise.all(children.map(child => exited(child)));
      // Each increment sampled the counter inside its own transaction, so no update overwrote another.
      assert.equal(vault.read().accounts[0].lastUsedAt, 9);
      assert.deepEqual(readdirSync(f.dir).sort(), ['vault.db', 'vault.db-shm', 'vault.db-wal']);
    } finally { f.cleanup(); }
  });

  test('a writer killed mid-transaction leaves nothing behind and the next writer proceeds immediately', async () => {
    const f = fixture();
    try {
      const path = join(f.dir, 'vault.db');
      const vault = new Vault(path);
      await vault.update(state => { state.accounts.push(account()); });
      const victim = launch(path, 'vault', 'hold');
      await holding(victim);
      // The transaction is genuinely open across processes, not merely a same-process queue.
      await assert.rejects(vault.update(() => {}, { waitForLock: false }), VaultLockedError);
      victim.kill('SIGKILL');
      await exited(victim);
      const start = Date.now();
      await vault.update(state => { state.rotation = false; });
      const elapsed = Date.now() - start;
      assert.ok(elapsed < 1000, `next writer waited ${elapsed}ms for a dead one`);
      const state = vault.read();
      assert.equal(state.rotation, false);
      assert.equal(state.managed, false, 'the killed mutation never committed');
      // The kernel released the lock: no lock file, no owner stamp, nothing to reclaim.
      assert.deepEqual(readdirSync(f.dir).sort(), ['vault.db', 'vault.db-shm', 'vault.db-wal']);
    } finally { f.cleanup(); }
  });

  test('a suspended writer keeps its lock and its pending work', async () => {
    const f = fixture();
    try {
      const path = join(f.dir, 'vault.db');
      const vault = new Vault(path);
      await vault.update(state => { state.accounts.push(account()); });
      const victim = launch(path, 'vault', 'hold', { CONCURRENCY_HOLD_MS: '400' });
      await holding(victim);
      victim.kill('SIGSTOP');
      // A stopped writer renews nothing. Any liveness heuristic would now call it dead and reclaim the
      // lock; SQLite waits for the kernel instead, so this must stay refused however long it is stopped.
      await assert.rejects(vault.update(() => {}, { waitForLock: false }), VaultLockedError);
      await new Promise(resolve => setTimeout(resolve, 600));
      await assert.rejects(vault.update(() => {}, { waitForLock: false }), VaultLockedError);
      victim.kill('SIGCONT');
      await exited(victim);
      const state = vault.read();
      assert.equal(state.managed, true, 'the suspended writer committed exactly what it held');
      assert.equal(state.rotation, true, 'nobody else had written in the meantime');
      assert.equal(state.accounts.length, 1);
    } finally { f.cleanup(); }
  });

  test('the wait deadline reports locked vault and usage stores', async t => {
    const f = fixture();
    try {
      mkdirSync(f.dir, { recursive: true, mode: 0o700 });
      const vaultPath = join(f.dir, 'vault.db');
      const usagePath = join(f.dir, 'usage.db');
      const vault = new Vault(vaultPath);
      await vault.update(state => { state.accounts.push(account()); });
      const usage = new UsageStore(usagePath);
      await usage.update(state => { state.autoPrime = false; });
      // A clock we advance by hand: the deadline is fixed while the wait runs, then jumps past it.
      let clock = 1_000_000;
      t.mock.method(Date, 'now', () => clock);
      const vaultHold = holdVault(new Vault(vaultPath));
      const usageHold = holdUsage(new UsageStore(usagePath));
      await Promise.all([vaultHold.started, usageHold.started]);

      let vaultCalled = false;
      let usageCalled = false;
      const vaultWait = vault.update(() => { vaultCalled = true; });
      const usageWait = usage.update(() => { usageCalled = true; });
      vaultWait.catch(() => {});
      usageWait.catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 120));
      clock += 31_000;
      await assert.rejects(vaultWait, (error: Error) => error instanceof VaultLockedError && error instanceof VaultDomainError && error.message === LOCKED_VAULT);
      await assert.rejects(usageWait, (error: Error) => error instanceof UsageStoreLockedError && error.message === LOCKED_USAGE);
      assert.equal(vaultCalled, false);
      assert.equal(usageCalled, false);

      await Promise.all([vaultHold.release(), usageHold.release()]);
      assert.equal(vault.read().managed, true);
      assert.equal(usage.read().autoPrime, true);
    } finally { f.cleanup(); }
  });

  test('waitForLock: false fails fast instead of waiting', async () => {
    const f = fixture();
    try {
      mkdirSync(f.dir, { recursive: true, mode: 0o700 });
      const usagePath = join(f.dir, 'usage.db');
      const usage = new UsageStore(usagePath);
      await usage.update(state => { state.autoPrime = false; });
      const heldUsage = holdUsage(new UsageStore(usagePath));
      await heldUsage.started;
      let called = false;
      const start = Date.now();
      await assert.rejects(usage.update(() => { called = true; }, { waitForLock: false }), (error: Error) => error instanceof UsageStoreLockedError && error.message === LOCKED_USAGE);
      assert.ok(Date.now() - start < 1000, 'a fast failure does not sit out the 30s wait');
      assert.equal(called, false);
      // The vault shares the same switch; only its error class differs.
      const vaultPath = join(f.dir, 'vault.db');
      const vault = new Vault(vaultPath);
      await vault.update(state => { state.accounts.push(account()); });
      const heldVault = holdVault(new Vault(vaultPath));
      await heldVault.started;
      await assert.rejects(vault.update(() => {}, { waitForLock: false }), VaultLockedError);
      await Promise.all([heldUsage.release(), heldVault.release()]);
      assert.equal(usage.read().autoPrime, true);
      assert.equal(vault.read().managed, true);
    } finally { f.cleanup(); }
  });

  test('abort during the wait throws the locked error and the mutation never runs', async () => {
    const f = fixture();
    try {
      mkdirSync(f.dir, { recursive: true, mode: 0o700 });
      const path = join(f.dir, 'vault.db');
      const vault = new Vault(path);
      await vault.update(state => { state.accounts.push(account()); });
      const held = holdVault(new Vault(path));
      await held.started;
      const controller = new AbortController();
      let called = false;
      const waiting = vault.update(() => { called = true; }, { signal: controller.signal });
      setTimeout(() => controller.abort(), 20);
      await assert.rejects(waiting, (error: Error) => error instanceof VaultLockedError && error.message === LOCKED_VAULT);
      assert.equal(called, false);
      await held.release();
      assert.equal(vault.read().managed, true);
      // The abort was consumed by the wait; the store is still usable afterwards.
      await vault.update(state => { state.rotation = false; });
      assert.equal(vault.read().rotation, false);
    } finally { f.cleanup(); }
  });

  test('the bounded wait does not block the event loop while it polls', async () => {
    const f = fixture();
    try {
      mkdirSync(f.dir, { recursive: true, mode: 0o700 });
      const path = join(f.dir, 'usage.db');
      const usage = new UsageStore(path);
      await usage.update(state => { state.autoPrime = false; });
      const held = holdUsage(new UsageStore(path));
      await held.started;
      let ticks = 0;
      const ticker = setInterval(() => { ticks++; }, 10);
      const waiting = usage.update(() => {});
      await new Promise(resolve => setTimeout(resolve, 120));
      clearInterval(ticker);
      assert.ok(ticks >= 4, `the event loop advanced only ${ticks} times while a writer waited`);
      await held.release();
      await waiting;
      assert.equal(usage.read().autoPrime, true);
    } finally { f.cleanup(); }
  });

  test('a legacy JSON store is adopted once even under concurrent processes', async () => {
    const f = fixture();
    try {
      mkdirSync(f.dir, { recursive: true, mode: 0o700 });
      const path = join(f.dir, 'usage.db');
      const json = join(f.dir, 'usage.json');
      writeFileSync(json, JSON.stringify({ autoPrime: true, snapshots: {}, claims: { 'a:m': { attemptedAt: 5, retryAt: 0, status: 'pending', modelId: 'm' } } }), { mode: 0o600 });
      const children = [0, 1].map(() => launch(path, 'usage', 'increment', { CONCURRENCY_ROUNDS: '2' }));
      await Promise.all(children.map(child => exited(child)));
      // Both writers counted from the same JSON baseline: 5 + 2 + 2, not a second import of 5.
      assert.equal(new UsageStore(path).read().claims['a:m'].attemptedAt, 9);
      const files = readdirSync(f.dir);
      assert.equal(files.filter(name => name.startsWith('usage.json.pre-sqlite-')).length, 1, `backups: ${files.join(', ')}`);
      assert.equal(JSON.parse(readFileSync(json, 'utf8')).migratedTo, 'usage.db');
    } finally { f.cleanup(); }
  });
}
