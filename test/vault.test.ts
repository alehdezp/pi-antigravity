import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Vault, VaultDomainError, VaultLockedError } from '../src/store.ts';

const childPath = process.env.VAULT_TEST_CHILD;
if (childPath) {
  const vault = new Vault(childPath);
  for (let i = 0; i < 8; i++) await vault.update(async state => {
    const account = state.accounts[0];
    const count = account.lastUsedAt;
    await new Promise(resolve => setTimeout(resolve, 5));
    account.lastUsedAt = count + 1;
  });
} else {
  // macOS /var is a symlink and the store refuses a symlinked ancestor, so every fixture is realpath'd.
  function fixture() {
    const root = mkdtempSync(join(realpathSync(tmpdir()), 'vault-test-'));
    return { root, dir: join(root, 'private'), path: join(root, 'private', 'vault.db'), cleanup: () => rmSync(root, { recursive: true, force: true }) };
  }
  const account = () => ({ id: 'a', subject: 'subject', label: 'test', credential: { access: 'fake-access', refresh: 'fake-refresh', expires: 100 }, disabled: false, cooldowns: {}, lastUsedAt: 0, addedAt: 1 });
  const empty = { version: 1, managed: false, rotation: true, accounts: [] };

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

  test('private atomic state and rejected callback', async () => {
    const f = fixture();
    try {
      const vault = new Vault(f.path);
      assert.deepEqual(vault.read(), empty);
      await vault.update(state => { state.accounts.push(account()); });
      for (const path of [f.path, `${f.path}-wal`, `${f.path}-shm`]) assert.equal(statSync(path).mode & 0o777, 0o600, path);
      assert.equal(statSync(f.dir).mode & 0o777, 0o700);
      for (const path of [f.path, `${f.path}-wal`, `${f.path}-shm`]) chmodSync(path, 0o644);
      vault.read();
      for (const path of [f.path, `${f.path}-wal`, `${f.path}-shm`]) assert.equal(statSync(path).mode & 0o777, 0o600, path);
      chmodSync(f.dir, 0o755);
      vault.read();
      assert.equal(statSync(f.dir).mode & 0o777, 0o700);
      const original = vault.read();
      await assert.rejects(vault.update(state => { state.rotation = false; throw new Error('fake secret'); }), /Antigravity vault operation failed/);
      assert.deepEqual(vault.read(), original);
      await assert.rejects(vault.update(state => { state.rotation = false; throw new VaultDomainError('Account not found'); }), (error: Error) => error instanceof VaultDomainError && error.message === 'Account not found');
      assert.deepEqual(vault.read(), original);
      // The lease protocol is gone: a write leaves only the database and SQLite's own WAL siblings.
      assert.deepEqual(readdirSync(f.dir).sort(), ['vault.db', 'vault.db-shm', 'vault.db-wal']);
    } finally { f.cleanup(); }
  });

  test('an unchanged state is not rewritten', async () => {
    const f = fixture();
    try {
      const vault = new Vault(f.path);
      await vault.update(state => { state.rotation = false; });
      const committed = statSync(`${f.path}-wal`).size;
      await vault.update(() => {});
      assert.equal(statSync(`${f.path}-wal`).size, committed, 'a no-op mutation commits no pages');
      await vault.update(state => { state.managed = true; });
      assert.ok(statSync(`${f.path}-wal`).size > committed, 'a real change is persisted');
    } finally { f.cleanup(); }
  });

  test('abort before the transaction starts is a generic fault and leaves state intact', async () => {
    const f = fixture();
    try {
      const vault = new Vault(f.path);
      await vault.update(state => { state.accounts.push(account()); });
      const original = vault.read();
      const controller = new AbortController();
      controller.abort();
      let called = false;
      await assert.rejects(vault.update(() => { called = true; }, { signal: controller.signal }), (error: Error) => !(error instanceof VaultLockedError) && error.message === 'Antigravity vault operation failed');
      assert.equal(called, false);
      assert.deepEqual(vault.read(), original);
    } finally { f.cleanup(); }
  });

  test('corrupt and unknown versions are never overwritten', async () => {
    const f = fixture();
    try {
      const vault = new Vault(f.path);
      // A real change is what puts a row on disk; a no-op mutation on a fresh store writes nothing.
      await vault.update(state => { state.rotation = false; });
      const base = { version: 1, managed: true, rotation: true, accounts: [account()] };
      for (const raw of [
        '{"version":1,',
        '{"version":2,"managed":false,"rotation":true,"accounts":[]}',
        '{"version":1,"rotation":true,"accounts":[]}',
        JSON.stringify({ ...base, accounts: [account(), { ...account(), id: 'b' }] }),
        JSON.stringify({ ...base, accounts: [account(), { ...account(), id: 'b', subject: 'subject' }] }),
        JSON.stringify({ ...base, selectedId: 'missing' }),
        ...['addedAt', 'lastUsedAt'].map(key => JSON.stringify({ ...base, accounts: [{ ...account(), [key]: 8.64e15 + 1 }] })),
        JSON.stringify({ ...base, accounts: [{ ...account(), credential: { ...account().credential, expires: 8.64e15 + 1 } }] }),
        JSON.stringify({ ...base, accounts: [{ ...account(), cooldowns: { model: 8.64e15 + 1 } }] }),
      ]) {
        replace(f.path, raw);
        assert.throws(() => vault.read(), /Antigravity vault operation failed/);
        await assert.rejects(vault.update(() => {}), /Antigravity vault operation failed/);
        assert.equal(stored(f.path), raw);
      }
    } finally { f.cleanup(); }
  });

  test('a file that is not a database is left untouched', async () => {
    const f = fixture();
    try {
      mkdirSync(f.dir, { recursive: true, mode: 0o700 });
      writeFileSync(f.path, '{"version":1,', { mode: 0o600 });
      const vault = new Vault(f.path);
      assert.throws(() => vault.read(), /Antigravity vault operation failed/);
      await assert.rejects(vault.update(() => {}), /Antigravity vault operation failed/);
      assert.equal(readFileSync(f.path, 'utf8'), '{"version":1,');
    } finally { f.cleanup(); }
  });

  test('symlink vault is refused', async () => {
    const f = fixture();
    try {
      mkdirSync(f.dir, { recursive: true, mode: 0o700 });
      const target = join(f.root, 'target.db');
      writeFileSync(target, 'unchanged', { mode: 0o600 });
      symlinkSync(target, f.path);
      const vault = new Vault(f.path);
      assert.throws(() => vault.read(), /Antigravity vault operation failed/);
      await assert.rejects(vault.update(() => {}), /Antigravity vault operation failed/);
      assert.equal(readFileSync(target, 'utf8'), 'unchanged');
    } finally { f.cleanup(); }
  });

  test('symlink ancestor is refused', async () => {
    const f = fixture();
    try {
      const link = join(f.root, 'link');
      symlinkSync(f.root, link);
      const vault = new Vault(join(link, 'private', 'vault.db'));
      assert.throws(() => vault.read(), /Antigravity vault operation failed/);
      await assert.rejects(vault.update(() => {}), /Antigravity vault operation failed/);
      assert.equal(existsSync(join(f.root, 'private')), false);
    } finally { f.cleanup(); }
  });

  test('abort after lock does not discard mutation', async () => {
    const f = fixture();
    try {
      const vault = new Vault(f.path);
      const controller = new AbortController();
      await vault.update(state => { controller.abort(); state.accounts.push(account()); }, { signal: controller.signal });
      assert.equal(vault.read().accounts.length, 1);
      await assert.rejects(vault.update(() => {}, { signal: controller.signal }));
    } finally { f.cleanup(); }
  });

  test('updates from independent processes serialize', async () => {
    const f = fixture();
    try {
      const vault = new Vault(f.path);
      await vault.update(state => { state.accounts.push(account()); });
      const run = () => new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, ['--experimental-strip-types', import.meta.filename], { env: { ...process.env, VAULT_TEST_CHILD: f.path }, stdio: 'ignore' });
        child.on('error', reject);
        child.on('exit', code => code === 0 ? resolve() : reject(new Error(`child exited ${code}`)));
      });
      await Promise.all([run(), run(), run(), run()]);
      assert.equal(vault.read().accounts[0].lastUsedAt, 32);
    } finally { f.cleanup(); }
  });

  test('a legacy JSON vault is adopted on the first write and retired behind a tombstone', async () => {
    const f = fixture();
    try {
      const legacy = { version: 1, managed: true, rotation: false, selectedId: 'a', accounts: [account()] };
      const json = join(f.dir, 'vault.json');
      mkdirSync(f.dir, { recursive: true, mode: 0o700 });
      writeFileSync(json, JSON.stringify(legacy), { mode: 0o600 });
      const vault = new Vault(f.path);
      // Before the first write the JSON document is still the truth, so a read must report it without converting it.
      assert.deepEqual(vault.read(), legacy);
      assert.equal(JSON.parse(readFileSync(json, 'utf8')).managed, true);
      assert.equal(existsSync(f.path), false);
      await vault.update(() => {});
      assert.deepEqual(vault.read(), legacy);
      assert.deepEqual(new Vault(f.path).read(), legacy);
      const files = readdirSync(f.dir);
      const backup = files.find(name => name.startsWith('vault.json.pre-sqlite-'));
      assert.ok(backup, `expected a backup beside ${files.join(', ')}`);
      assert.deepEqual(JSON.parse(readFileSync(join(f.dir, backup), 'utf8')), legacy);
      const tombstone = JSON.parse(readFileSync(json, 'utf8'));
      assert.equal(tombstone.version, 1);
      assert.equal(tombstone.migratedTo, 'vault.db');
      assert.equal(tombstone.backup, backup);
      assert.match(tombstone.note, /moved to SQLite/);
      assert.equal(Number.isNaN(Date.parse(tombstone.migratedAt)), false);
      // A retired file is never re-imported, even when the database is gone.
      for (const suffix of ['', '-wal', '-shm']) rmSync(`${f.path}${suffix}`, { force: true });
      const reopened = new Vault(f.path);
      assert.deepEqual(reopened.read(), empty);
      await reopened.update(() => {});
      assert.deepEqual(reopened.read(), empty);
    } finally { f.cleanup(); }
  });
}
