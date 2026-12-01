import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { UsageStore } from '../src/store.ts';
import type { PrimeClaim, QuotaSnapshot } from '../src/quota-types.ts';

const childPath = process.env.USAGE_TEST_CHILD;
if (childPath) {
  const store = new UsageStore(childPath);
  if (process.env.USAGE_TEST_MODE === 'claim') {
    const won = await store.update(state => {
      if (state.claims['fake-account:fake-model']) return false;
      state.claims['fake-account:fake-model'] = { attemptedAt: 1, retryAt: 0, status: 'pending', modelId: 'fake-model' };
      return true;
    });
    process.stdout.write(won ? 'won' : 'lost');
  } else {
    for (let i = 0; i < 6; i++) await store.update(async state => {
      const current = state.claims['fake-account:fake-model'];
      await new Promise(resolve => setTimeout(resolve, 3));
      state.claims['fake-account:fake-model'] = { attemptedAt: (current?.attemptedAt ?? 0) + 1, retryAt: 0, status: 'pending', modelId: 'fake-model' };
    });
  }
} else {
  const snapshot = (): QuotaSnapshot => ({
    fetchedAt: 1_700_000_000_000,
    groups: [{ id: 'fake-group', name: 'Fake group', buckets: [{ id: 'fake-bucket', window: '5h', remainingFraction: 0.5, resetAt: 1_700_000_100_000, timer: 'running' }] }],
  });
  const claim = (): PrimeClaim => ({ attemptedAt: 1_700_000_000_000, retryAt: 1_700_000_060_000, status: 'pending', modelId: 'fake-model' });
  const empty = () => ({ autoPrime: false, snapshots: {}, claims: {} });
  // macOS /var is a symlink and the store refuses a symlinked ancestor, so every fixture is realpath'd.
  function fixture() {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'usage-test-'));
    return { root, dir: join(root, 'private'), path: join(root, 'private', 'usage.db'), cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }
  /** The committed document, read straight from SQLite: `read()` normalizes, so only the row proves what was stored. */
  function stored(path: string): string {
    const db = new DatabaseSync(path, { readOnly: true });
    try { return (db.prepare('SELECT body FROM state WHERE id = 1').get() as { body: string }).body; } finally { db.close(); }
  }
  /** Simulate a store that holds a document this build must not accept. */
  function replace(path: string, body: string): void {
    const db = new DatabaseSync(path);
    try { db.prepare('UPDATE state SET body = ? WHERE id = 1').run(body); } finally { db.close(); }
  }

  test('missing file returns defaults without creating anything', () => {
    const f = fixture();
    try {
      const store = new UsageStore(f.path);
      assert.deepEqual(store.read(), empty());
      assert.equal(existsSync(f.dir), false);
    } finally { f.cleanup(); }
  });

  test('atomic roundtrip stores only schema fields at 0600 in a 0700 directory', async () => {
    const f = fixture();
    try {
      const store = new UsageStore(f.path);
      await store.update(state => {
        state.autoPrime = true;
        state.snapshots['fake-account'] = snapshot();
        state.claims['fake-account:fake-model'] = claim();
        (state as unknown as { access?: string }).access = 'fake-access-token';
        (state.snapshots['fake-account'] as unknown as { token?: string }).token = 'fake-token';
      });
      const expected = { autoPrime: true, snapshots: { 'fake-account': snapshot() }, claims: { 'fake-account:fake-model': claim() } };
      assert.deepEqual(store.read(), expected);
      // Credentials attached to the in-memory state must never reach the row, and only schema keys are kept.
      const raw = stored(f.path);
      assert.equal(raw.includes('fake-access-token'), false);
      assert.equal(raw.includes('fake-token'), false);
      assert.deepEqual(JSON.parse(raw), expected);
      assert.equal(statSync(f.path).mode & 0o777, 0o600);
      assert.equal(statSync(f.dir).mode & 0o777, 0o700);
      assert.equal(statSync(`${f.path}-wal`).mode & 0o777, 0o600);

      // State lives on disk: a second instance sees the same document, and this instance sees a second instance's write.
      assert.deepEqual(new UsageStore(f.path).read(), expected);
      await new UsageStore(f.path).update(state => { state.autoPrime = false; });
      assert.equal(store.read().autoPrime, false);

      const original = store.read();
      await assert.rejects(store.update(state => { state.autoPrime = true; throw new Error('fake secret'); }), (error: Error) => error.message === 'Antigravity usage store operation failed');
      assert.deepEqual(store.read(), original);
      await assert.rejects(store.update(state => {
        (state.claims as unknown as Record<string, unknown>).bad = { attemptedAt: -1, retryAt: 0, status: 'pending', modelId: 'fake-model' };
      }), /Antigravity usage store operation failed/);
      assert.deepEqual(store.read(), original);
      await assert.rejects(store.update(state => {
        (state as unknown as { snapshots: unknown }).snapshots = new Map();
      }), /Antigravity usage store operation failed/);
      assert.deepEqual(store.read(), original);
    } finally { f.cleanup(); }
  });

  test('optional claim owner and reason roundtrip while legacy claims stay valid', async () => {
    const f = fixture();
    try {
      const store = new UsageStore(f.path);
      await store.update(state => {
        state.claims['fake-account:legacy'] = claim();
        state.claims['fake-account:request-failed'] = { ...claim(), modelId: 'fake-model-a', ownerPid: 1234, reason: 'request-failed' };
        state.claims['fake-account:start-not-verified'] = { ...claim(), modelId: 'fake-model-b', ownerPid: 2_147_483_647, reason: 'start-not-verified' };
        state.claims['fake-account:interrupted'] = { ...claim(), modelId: 'fake-model-c', ownerPid: 99, reason: 'interrupted' };
      });
      const read = store.read();
      assert.deepEqual(read.claims['fake-account:legacy'], claim());
      assert.deepEqual(read.claims['fake-account:request-failed'], { ...claim(), modelId: 'fake-model-a', ownerPid: 1234, reason: 'request-failed' });
      assert.deepEqual(read.claims['fake-account:start-not-verified'], { ...claim(), modelId: 'fake-model-b', ownerPid: 2_147_483_647, reason: 'start-not-verified' });
      assert.deepEqual(read.claims['fake-account:interrupted'], { ...claim(), modelId: 'fake-model-c', ownerPid: 99, reason: 'interrupted' });
      const disk = JSON.parse(stored(f.path)).claims;
      assert.equal(disk['fake-account:request-failed'].ownerPid, 1234);
      assert.equal(disk['fake-account:request-failed'].reason, 'request-failed');
      assert.equal('ownerPid' in disk['fake-account:legacy'], false);
      assert.equal('reason' in disk['fake-account:legacy'], false);
      // A document whose claims predate the optional fields still validates.
      replace(f.path, JSON.stringify({ autoPrime: false, snapshots: {}, claims: { 'fake-account:request-failed': { ...claim(), ownerPid: 1234, reason: 'request-failed' } } }));
      assert.deepEqual(store.read().claims['fake-account:request-failed'], { ...claim(), ownerPid: 1234, reason: 'request-failed' });
    } finally { f.cleanup(); }
  });

  test('loose file and directory permissions are repaired', async () => {
    const f = fixture();
    try {
      const store = new UsageStore(f.path);
      await store.update(state => { state.autoPrime = true; });
      for (const path of [f.path, `${f.path}-wal`, `${f.path}-shm`]) chmodSync(path, 0o644);
      assert.equal(store.read().autoPrime, true);
      for (const path of [f.path, `${f.path}-wal`, `${f.path}-shm`]) assert.equal(statSync(path).mode & 0o777, 0o600);
      chmodSync(f.dir, 0o755);
      assert.equal(store.read().autoPrime, true);
      assert.equal(statSync(f.dir).mode & 0o777, 0o700);
    } finally { f.cleanup(); }
  });

  test('symlinked file and symlinked ancestor are refused without following', async () => {
    const f = fixture();
    try {
      mkdirSync(f.dir, { recursive: true, mode: 0o700 });
      const target = join(f.root, 'target.db');
      writeFileSync(target, 'unchanged', { mode: 0o600 });
      symlinkSync(target, f.path);
      const store = new UsageStore(f.path);
      assert.throws(() => store.read(), /Antigravity usage store operation failed/);
      await assert.rejects(store.update(() => {}), /Antigravity usage store operation failed/);
      assert.equal(readFileSync(target, 'utf8'), 'unchanged');

      const link = join(f.root, 'link');
      symlinkSync(f.root, link);
      const linked = new UsageStore(join(link, 'other', 'usage.db'));
      assert.throws(() => linked.read(), /Antigravity usage store operation failed/);
      await assert.rejects(linked.update(() => {}), /Antigravity usage store operation failed/);
      assert.equal(existsSync(join(f.root, 'other')), false);
    } finally { f.cleanup(); }
  });

  test('corrupt snapshots and claims fail closed and are never reset', async () => {
    const f = fixture();
    try {
      const store = new UsageStore(f.path);
      // A real change is what puts a row on disk; a no-op mutation on a fresh store writes nothing.
      await store.update(state => { state.autoPrime = true; });
      const valid = () => ({ autoPrime: false, snapshots: { 'fake-account': snapshot() }, claims: { 'fake-account:fake-model': claim() } });
      const bad = [
        '{"autoPrime":false,',
        JSON.stringify({ ...valid(), autoPrime: 'yes' }),
        JSON.stringify({ ...valid(), snapshots: [] }),
        JSON.stringify({ ...valid(), snapshots: { 'fake-account': { ...snapshot(), groups: 'no' } } }),
        JSON.stringify({ ...valid(), snapshots: { 'fake-account': { ...snapshot(), fetchedAt: 8.64e15 + 1 } } }),
        JSON.stringify({ ...valid(), snapshots: { 'fake-account': { ...snapshot(), error: 7 } } }),
        JSON.stringify({ ...valid(), snapshots: { 'fake-account': { ...snapshot(), groups: [{ id: 9, name: 'Fake group', buckets: [] }] } } }),
        JSON.stringify({ ...valid(), snapshots: { 'fake-account': { ...snapshot(), groups: [{ id: 'g', name: 'Fake group', buckets: [{ id: 'b', window: '5h', timer: 'paused' }] }] } } }),
        JSON.stringify({ ...valid(), snapshots: { 'fake-account': { ...snapshot(), groups: [{ id: 'g', name: 'Fake group', buckets: [{ id: 'b', window: '5h', timer: 'idle', remainingFraction: 1.01 }] }] } } }),
        JSON.stringify({ ...valid(), snapshots: { 'fake-account': { ...snapshot(), groups: [{ id: 'g', name: 'Fake group', buckets: [{ id: 'b', window: '5h', timer: 'idle', remainingFraction: -0.01 }] }] } } }),
        JSON.stringify({ ...valid(), snapshots: { 'fake-account': { ...snapshot(), groups: [{ id: 'g', name: 'Fake group', buckets: [{ id: 'b', window: '5h', timer: 'idle', resetAt: 9e15 }] }] } } }),
        JSON.stringify({ ...valid(), claims: { 'fake-account': { ...claim(), attemptedAt: 8.64e15 + 1 } } }),
        JSON.stringify({ ...valid(), claims: { 'fake-account': { ...claim(), retryAt: -1 } } }),
        JSON.stringify({ ...valid(), claims: { 'fake-account': { ...claim(), status: 'done' } } }),
        JSON.stringify({ ...valid(), claims: { 'fake-account': { ...claim(), modelId: 5 } } }),
        JSON.stringify({ ...valid(), claims: { 'fake-account': { ...claim(), ownerPid: 0 } } }),
        JSON.stringify({ ...valid(), claims: { 'fake-account': { ...claim(), ownerPid: -1 } } }),
        JSON.stringify({ ...valid(), claims: { 'fake-account': { ...claim(), ownerPid: 1.5 } } }),
        JSON.stringify({ ...valid(), claims: { 'fake-account': { ...claim(), ownerPid: 2_147_483_648 } } }),
        JSON.stringify({ ...valid(), claims: { 'fake-account': { ...claim(), ownerPid: '123' } } }),
        JSON.stringify({ ...valid(), claims: { 'fake-account': { ...claim(), ownerPid: null } } }),
        JSON.stringify({ ...valid(), claims: { 'fake-account': { ...claim(), reason: 'timeout' } } }),
        JSON.stringify({ ...valid(), claims: { 'fake-account': { ...claim(), reason: 5 } } }),
      ];
      for (const raw of bad) {
        replace(f.path, raw);
        assert.throws(() => store.read(), /Antigravity usage store operation failed/);
        await assert.rejects(store.update(state => { state.claims = {}; }), /Antigravity usage store operation failed/);
        assert.equal(stored(f.path), raw);
      }
    } finally { f.cleanup(); }
  });

  test('concurrent processes serialize updates and give one claim winner', async () => {
    const f = fixture();
    try {
      const store = new UsageStore(f.path);
      await store.update(() => {});
      const run = (mode: 'increment' | 'claim') => new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, ['--experimental-strip-types', import.meta.filename], {
          env: { ...process.env, USAGE_TEST_CHILD: f.path, USAGE_TEST_MODE: mode }, stdio: ['ignore', 'pipe', 'ignore'],
        });
        let out = '';
        child.stdout.on('data', chunk => { out += chunk; });
        child.on('error', reject);
        child.on('exit', code => code === 0 ? resolve(out) : reject(new Error(`child exited ${code}`)));
      });
      await Promise.all([run('increment'), run('increment'), run('increment'), run('increment')]);
      assert.equal(store.read().claims['fake-account:fake-model'].attemptedAt, 24);
      await store.update(state => { delete state.claims['fake-account:fake-model']; });
      const results = await Promise.all([run('claim'), run('claim'), run('claim'), run('claim')]);
      assert.equal(results.filter(result => result === 'won').length, 1);
      assert.equal(Object.keys(store.read().claims).length, 1);
    } finally { f.cleanup(); }
  });

  test('an aborted update never runs and abort after lock keeps the claim', async () => {
    const f = fixture();
    let releaseFirst = () => {};
    try {
      const store = new UsageStore(f.path);
      await store.update(() => {});
      let entered!: () => void;
      const enteredPromise = new Promise<void>(resolve => { entered = resolve; });
      let gate!: () => void;
      const gatePromise = new Promise<void>(resolve => { gate = resolve; });
      releaseFirst = gate;
      const first = store.update(async state => {
        entered();
        await gatePromise;
        state.autoPrime = true;
      });
      await enteredPromise;

      // A queued writer behind this process's own transaction only observes its signal at the head of the queue.
      const controller = new AbortController();
      let secondCalled = false;
      const second = store.update(() => { secondCalled = true; }, { signal: controller.signal });
      second.catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 25));
      controller.abort();

      gate();
      await first;
      await assert.rejects(second, /Antigravity usage store operation failed/);
      assert.equal(secondCalled, false);
      assert.equal(store.read().autoPrime, true);

      const after = new AbortController();
      await store.update(state => { after.abort(); state.autoPrime = false; }, { signal: after.signal });
      assert.equal(store.read().autoPrime, false);

      const before = new AbortController();
      before.abort();
      let beforeCalled = false;
      await assert.rejects(store.update(() => { beforeCalled = true; }, { signal: before.signal }), /Antigravity usage store operation failed/);
      assert.equal(beforeCalled, false);
    } finally {
      releaseFirst();
      f.cleanup();
    }
  });

  test('a legacy JSON usage store is reported before the first write and adopted once', async () => {
    const f = fixture();
    try {
      const legacy = { autoPrime: true, snapshots: { 'fake-account': snapshot() }, claims: { 'fake-account:fake-model': claim() } };
      const json = join(f.dir, 'usage.json');
      mkdirSync(f.dir, { recursive: true, mode: 0o700 });
      writeFileSync(json, JSON.stringify(legacy), { mode: 0o600 });
      const store = new UsageStore(f.path);
      // The maintenance cron gate reads before any write; an empty default there would disable priming forever.
      assert.deepEqual(store.read(), legacy);
      assert.equal(existsSync(f.path), false, 'reading never creates the database');
      // Adoption persists even when the mutation itself changes nothing.
      await store.update(() => {});
      assert.deepEqual(store.read(), legacy);
      assert.deepEqual(new UsageStore(f.path).read(), legacy);
      const backup = readdirSync(f.dir).find(name => name.startsWith('usage.json.pre-sqlite-'));
      assert.ok(backup, `expected a backup beside ${readdirSync(f.dir).join(', ')}`);
      assert.deepEqual(JSON.parse(readFileSync(join(f.dir, backup), 'utf8')), legacy);
      const tombstone = JSON.parse(readFileSync(json, 'utf8'));
      assert.equal(tombstone.migratedTo, 'usage.db');
      assert.equal(tombstone.backup, backup);
    } finally { f.cleanup(); }
  });

  test('a retired tombstone is never re-imported', async () => {
    const f = fixture();
    try {
      const json = join(f.dir, 'usage.json');
      mkdirSync(f.dir, { recursive: true, mode: 0o700 });
      writeFileSync(json, JSON.stringify({ version: 1, migratedTo: 'usage.db', migratedAt: new Date().toISOString(), backup: 'usage.json.pre-sqlite-old', note: 'This store moved to SQLite.' }), { mode: 0o600 });
      const store = new UsageStore(f.path);
      assert.deepEqual(store.read(), empty());
      await store.update(state => { state.autoPrime = true; });
      assert.deepEqual(store.read(), { autoPrime: true, snapshots: {}, claims: {} });
      assert.equal(existsSync(json), true, 'the tombstone is left in place for an old writer to fail closed on');
    } finally { f.cleanup(); }
  });
}
