import { DatabaseSync } from 'node:sqlite';
import { chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, parse, resolve } from 'node:path';
import type { PrimeClaim, QuotaBucket, QuotaGroup, QuotaMaintenance, QuotaSnapshot } from './quota-types.ts';

export type Credentials = { access: string; refresh: string; expires: number };
export type Account = { id: string; subject: string; label: string; credential: Credentials; disabled: boolean; closedByGoogle?: boolean; refusedAt?: number; cooldowns: Record<string, number>; lastUsedAt: number; addedAt: number };
export type VaultState = { version: 1; managed: boolean; rotation: boolean; selectedId?: string; accounts: Account[] };
export class VaultDomainError extends Error {}
export class VaultLockedError extends VaultDomainError {
  constructor() { super('Antigravity vault is busy: another writer held the store past the wait limit.'); this.name = 'VaultLockedError'; }
}
/** Contention only. A SQLite writer cannot outlive its process, so no owner needs diagnosing. */
export class UsageStoreLockedError extends Error {
  constructor() { super('Antigravity usage store is busy: another writer held the store past the wait limit.'); this.name = 'UsageStoreLockedError'; }
}

const WAIT_MS = 30_000;
const POLL_MS = 50;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;
const SCHEMA = 'CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL)';

const vaultEmpty = (): VaultState => ({ version: 1, managed: false, rotation: true, accounts: [] });
const usageEmpty = (): QuotaMaintenance => ({ autoPrime: false, snapshots: {}, claims: {} });
const object = (x: unknown): x is Record<string, unknown> => x !== null && typeof x === 'object' && !Array.isArray(x);
const plain = (x: unknown): x is Record<string, unknown> => object(x) && (Object.getPrototypeOf(x) === Object.prototype || Object.getPrototypeOf(x) === null);
const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 8.64e15;
const fraction = (x: unknown): x is number => finite(x) && x <= 1;
const text = (x: unknown): x is string => typeof x === 'string';
const id = (x: unknown): x is string => typeof x === 'string' && x.length > 0;
const pid = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0 && x <= 2_147_483_647;
const TIMERS = new Set(['idle', 'running', 'unknown']);
const STATUSES = new Set(['pending', 'started', 'failed', 'unconfirmed']);
const REASONS = new Set(['request-failed', 'start-not-verified', 'interrupted']);

/** Busy is the only contention signal SQLite gives us; every other failure is a real fault. */
function busy(error: unknown): boolean {
  const code = (error as { errcode?: unknown } | null)?.errcode;
  return code === SQLITE_BUSY || code === SQLITE_LOCKED || /database (?:table )?is locked/i.test(String((error as { message?: unknown } | null)?.message ?? ''));
}

function checkBucket(x: unknown, fail: () => Error): asserts x is QuotaBucket {
  if (!object(x) || !id(x.id) || !text(x.window) || typeof x.timer !== 'string' || !TIMERS.has(x.timer)) throw fail();
  if (x.remainingFraction !== undefined && !fraction(x.remainingFraction)) throw fail();
  if (x.resetAt !== undefined && !finite(x.resetAt)) throw fail();
}
function checkGroup(x: unknown, fail: () => Error): asserts x is QuotaGroup {
  if (!object(x) || !id(x.id) || !text(x.name) || !Array.isArray(x.buckets)) throw fail();
  for (const bucket of x.buckets) checkBucket(bucket, fail);
}
function checkSnapshot(x: unknown, fail: () => Error): asserts x is QuotaSnapshot {
  if (!object(x) || !finite(x.fetchedAt) || !Array.isArray(x.groups) || (x.error !== undefined && !text(x.error))) throw fail();
  for (const group of x.groups) checkGroup(group, fail);
}
function checkClaim(x: unknown, fail: () => Error): asserts x is PrimeClaim {
  if (!object(x) || !finite(x.attemptedAt) || !finite(x.retryAt) || !text(x.modelId) || typeof x.status !== 'string' || !STATUSES.has(x.status)) throw fail();
  if (x.ownerPid !== undefined && !pid(x.ownerPid)) throw fail();
  if (x.reason !== undefined && (typeof x.reason !== 'string' || !REASONS.has(x.reason))) throw fail();
}
const cleanBucket = (b: QuotaBucket): QuotaBucket => ({
  id: b.id, window: b.window, timer: b.timer,
  ...(b.remainingFraction === undefined ? {} : { remainingFraction: b.remainingFraction }),
  ...(b.resetAt === undefined ? {} : { resetAt: b.resetAt }),
});
const cleanSnapshot = (s: QuotaSnapshot): QuotaSnapshot => ({
  fetchedAt: s.fetchedAt,
  groups: s.groups.map(g => ({ id: g.id, name: g.name, buckets: g.buckets.map(cleanBucket) })),
  ...(s.error === undefined ? {} : { error: s.error }),
});
const cleanClaim = (c: PrimeClaim): PrimeClaim => ({
  attemptedAt: c.attemptedAt, retryAt: c.retryAt, status: c.status, modelId: c.modelId,
  ...(c.ownerPid === undefined ? {} : { ownerPid: c.ownerPid }),
  ...(c.reason === undefined ? {} : { reason: c.reason }),
});

/** Rules the stores have always enforced: private directory, no symlinks, owner-owned files. */
function checkDirectory(path: string, create: boolean, fail: () => Error): boolean {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  for (const part of absolute.slice(current.length).split('/').filter(Boolean)) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw fail();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (!create) return false;
      try { mkdirSync(current, { mode: 0o700 }); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e; }
      const stat = lstatSync(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) throw fail();
    }
  }
  // Restrict only this store's own directory, never its ancestors.
  const fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = fstatSync(fd);
    if (!stat.isDirectory() || (typeof process.getuid === 'function' && stat.uid !== process.getuid())) throw fail();
    if ((stat.mode & 0o077) !== 0) fchmodSync(fd, 0o700);
  } finally { closeSync(fd); }
  return true;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolveWait, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(new Error('aborted')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolveWait(); }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

/**
 * One JSON state document per database file, guarded by a SQLite write transaction.
 *
 * Why SQLite replaced the hand-rolled lease (store-lock.ts): the store is mutated under
 * a cross-process mutex because Google rotates refresh tokens, and a lost rotation
 * permanently kills an account. A filesystem lease could not tell a crashed writer from
 * a suspended one, so one SIGKILL left an unreclaimable lock that blocked every writer
 * forever. `BEGIN IMMEDIATE` gives the same single-writer guarantee, and the kernel
 * drops the lock when the process dies, so the orphan state cannot exist. WAL with
 * synchronous=FULL means a committed refresh rotation or paid priming claim survives
 * a crash, and the claim is durable BEFORE dispatch rather than after the network call.
 *
 * Reads use a second, read-only connection: they see the last committed snapshot and
 * never observe, or wait on, a writer that is still talking to Google.
 */
abstract class SqliteState<T> {
  readonly #file: string;
  readonly #legacy?: string;
  #writer?: DatabaseSync;
  #reader?: DatabaseSync;
  #queue: Promise<unknown> = Promise.resolve();
  #importedFrom?: string;

  constructor(file: string, legacy?: string) {
    this.#file = resolve(file);
    this.#legacy = legacy === undefined ? undefined : resolve(legacy);
  }

  protected abstract empty(): T;
  protected abstract validate(x: unknown): asserts x is T;
  protected abstract normalize(state: T): T;
  protected abstract lockedError(): Error;
  protected abstract failure(): Error;
  /** A mutation's own domain errors keep their message; anything else becomes the store's generic fault. */
  protected abstract domain(error: unknown): boolean;

  /**
   * Committed state only. Repairs file permissions on every read, as the JSON store did.
   * Before the first write the database has no row, so the un-migrated JSON document is
   * still the truth: a status line or a cron gate that reads first must see real state,
   * not an empty default, or it would silently disable itself.
   */
  read(): T {
    try {
      if (!existsSync(this.#file)) return this.#legacyDocument() ?? this.empty();
      checkDirectory(dirname(this.#file), false, () => this.failure());
      this.#restrict(this.#file);
      const row = this.#select(this.#openReader());
      return row === undefined ? this.#legacyDocument() ?? this.empty() : this.#decode(row, () => this.empty());
    } catch (error) { throw this.#translate(error); }
  }

  async update<U>(mutate: (state: T) => U | Promise<U>, options?: { signal?: AbortSignal; waitForLock?: boolean }): Promise<U> {
    // One in-process queue stops a single connection's transactions from interleaving;
    // SQLite's write lock covers every other process.
    const run = () => this.#transaction(mutate, options);
    const result = this.#queue.then(run, run);
    this.#queue = result.then(() => undefined, () => undefined);
    return result;
  }

  async #transaction<U>(mutate: (state: T) => U | Promise<U>, options?: { signal?: AbortSignal; waitForLock?: boolean }): Promise<U> {
    const signal = options?.signal;
    if (signal?.aborted) throw this.failure();
    const db = this.#openWriter();
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      try { db.exec('BEGIN IMMEDIATE'); db.exec(SCHEMA); break; }
      catch (error) {
        if (!busy(error)) throw this.failure();
        const locked = this.lockedError();
        if (options?.waitForLock === false || Date.now() >= deadline) throw locked;
        // Never block the event loop: a synchronous wait would freeze Pi's UI.
        try { await sleep(Math.min(POLL_MS, Math.max(1, deadline - Date.now())), signal); }
        catch { throw locked; }
      }
    }
    let result: U;
    try {
      const current = this.#select(db);
      const state = current === undefined ? this.#adopt() : this.#decode(current, () => this.empty());
      // Adoption must always persist, even when the mutation changes nothing.
      const before = this.#importedFrom === undefined ? JSON.stringify(this.normalize(state)) : undefined;
      result = await mutate(state);
      this.validate(state);
      const body = JSON.stringify(this.normalize(state));
      if (before === undefined || body !== before) this.#write(db, body);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw this.#translate(error);
    }
    this.#restrict(this.#file);
    // Only after the row is committed: retire the legacy file so an old writer fails closed.
    const source = this.#importedFrom;
    if (source !== undefined) { this.#importedFrom = undefined; this.#retire(source); }
    return result;
  }

  /** Seed the first write from the un-migrated JSON store, if one is still there. */
  #adopt(): T {
    const state = this.#legacyDocument();
    if (state === undefined) return this.empty();
    this.#importedFrom = this.#legacy;
    return state;
  }

  /** The legacy document, when it still holds real state. A retired tombstone yields undefined. */
  #legacyDocument(): T | undefined {
    const source = this.#legacy;
    if (source === undefined || !checkDirectory(dirname(source), false, () => this.failure())) return undefined;
    let fd: number;
    try { fd = openSync(source, constants.O_RDONLY | constants.O_NOFOLLOW); }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw e; }
    try {
      this.#restrict(source);
      const value: unknown = JSON.parse(readFileSync(fd, 'utf8'));
      // A retired file keeps its name so a stale reader cannot rebuild credentials from nothing.
      if (object(value) && text(value.migratedTo)) return undefined;
      this.validate(value);
      return this.normalize(value);
    } finally { closeSync(fd); }
  }

  /** Leave a self-describing tombstone: old code fails closed instead of rewriting retired credentials. */
  #retire(source: string): void {
    const backup = `${source}.pre-sqlite-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try {
      if (existsSync(source)) renameSync(source, backup);
      writeFileSync(source, JSON.stringify({
        version: 1,
        migratedTo: basename(this.#file),
        migratedAt: new Date().toISOString(),
        backup: basename(backup),
        note: 'This store moved to SQLite. Restart any Pi session still running the previous store code.',
      }, null, 2), { mode: 0o600, flag: 'wx' });
    } catch { /* a legacy writer already recreated the file; the database stays authoritative */ }
  }

  #openReader(): DatabaseSync {
    if (this.#reader) return this.#reader;
    const db = new DatabaseSync(this.#file, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 0');
    this.#reader = db;
    return db;
  }

  #openWriter(): DatabaseSync {
    if (this.#writer) return this.#writer;
    checkDirectory(dirname(this.#file), true, () => this.failure());
    try {
      const stat = lstatSync(this.#file);
      if (stat.isSymbolicLink() || !stat.isFile()) throw this.failure();
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    const db = new DatabaseSync(this.#file);
    try {
      db.exec('PRAGMA journal_mode = WAL');
      // Credentials and paid claims must survive power loss, not only process death.
      db.exec('PRAGMA synchronous = FULL');
    } catch { /* a concurrent first opener won the mode switch; the transaction retries */ }
    // Waiting happens in the async retry loop, so no synchronous busy wait here.
    db.exec('PRAGMA busy_timeout = 0');
    this.#writer = db;
    this.#restrict(this.#file);
    return db;
  }

  /** SQLite creates the database, WAL and shared-memory files with the process umask. */
  #restrict(path: string): void {
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink() || !stat.isFile()) throw this.failure();
      if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw this.failure();
      if ((stat.mode & 0o077) !== 0) chmodSync(path, 0o600);
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    for (const sibling of [`${path}-wal`, `${path}-shm`]) {
      try { if ((lstatSync(sibling).mode & 0o077) !== 0) chmodSync(sibling, 0o600); }
      catch { /* not created yet */ }
    }
  }

  #select(db: DatabaseSync): string | undefined {
    try {
      const row = db.prepare('SELECT body FROM state WHERE id = 1').get() as { body?: unknown } | undefined;
      return row === undefined || typeof row.body !== 'string' ? undefined : row.body;
    } catch (error) {
      if (/no such table/i.test(String((error as Error | null)?.message ?? ''))) return undefined;
      throw error;
    }
  }

  #decode(body: string | undefined, empty: () => T): T {
    if (body === undefined) return empty();
    const value: unknown = JSON.parse(body);
    this.validate(value);
    return this.normalize(value);
  }

  #write(db: DatabaseSync, body: string): void {
    db.prepare('INSERT INTO state (id, body) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET body = excluded.body').run(body);
  }

  #translate(error: unknown): Error {
    return error instanceof Error && this.domain(error) ? error : this.failure();
  }
}

export class Vault extends SqliteState<VaultState> {
  constructor(path: string, legacy?: string) {
    super(path, legacy ?? (path.endsWith('.db') ? `${path.slice(0, -3)}.json` : undefined));
  }
  protected empty(): VaultState { return vaultEmpty(); }
  protected normalize(state: VaultState): VaultState { return state; }
  protected lockedError(): Error { return new VaultLockedError(); }
  protected failure(): Error { return new Error('Antigravity vault operation failed'); }
  protected domain(error: unknown): boolean { return error instanceof VaultDomainError; }
  protected validate(x: unknown): asserts x is VaultState {
    if (!object(x) || x.version !== 1 || typeof x.managed !== 'boolean' || typeof x.rotation !== 'boolean' || !Array.isArray(x.accounts) || (x.selectedId !== undefined && typeof x.selectedId !== 'string')) throw this.failure();
    const ids = new Set<string>();
    const subjects = new Set<string>();
    for (const a of x.accounts) {
      if (!object(a) || typeof a.id !== 'string' || !a.id || ids.has(a.id) || typeof a.subject !== 'string' || !a.subject || subjects.has(a.subject) || typeof a.label !== 'string' || typeof a.disabled !== 'boolean' || !finite(a.addedAt) || !finite(a.lastUsedAt) || !object(a.credential) || typeof a.credential.access !== 'string' || !a.credential.access || typeof a.credential.refresh !== 'string' || !a.credential.refresh || !finite(a.credential.expires) || !object(a.cooldowns) || !Object.values(a.cooldowns).every(finite)) throw this.failure();
      ids.add(a.id);
      subjects.add(a.subject);
    }
    if (x.selectedId !== undefined && !ids.has(x.selectedId as string)) throw this.failure();
  }
}

export class UsageStore extends SqliteState<QuotaMaintenance> {
  constructor(path: string, legacy?: string) {
    super(path, legacy ?? (path.endsWith('.db') ? `${path.slice(0, -3)}.json` : undefined));
  }
  protected empty(): QuotaMaintenance { return usageEmpty(); }
  protected lockedError(): Error { return new UsageStoreLockedError(); }
  protected failure(): Error { return new Error('Antigravity usage store operation failed'); }
  protected domain(error: unknown): boolean { return error instanceof UsageStoreLockedError; }
  /** Rebuild only schema fields, so credentials attached to state can never reach disk. */
  protected normalize(state: QuotaMaintenance): QuotaMaintenance {
    return {
      autoPrime: state.autoPrime,
      snapshots: Object.fromEntries(Object.entries(state.snapshots).map(([k, v]) => [k, cleanSnapshot(v)])),
      claims: Object.fromEntries(Object.entries(state.claims).map(([k, v]) => [k, cleanClaim(v)])),
    };
  }
  protected validate(x: unknown): asserts x is QuotaMaintenance {
    if (!object(x) || typeof x.autoPrime !== 'boolean' || !plain(x.snapshots) || !plain(x.claims)) throw this.failure();
    for (const [key, snapshot] of Object.entries(x.snapshots)) { if (!id(key)) throw this.failure(); checkSnapshot(snapshot, () => this.failure()); }
    for (const [key, claim] of Object.entries(x.claims)) { if (!id(key)) throw this.failure(); checkClaim(claim, () => this.failure()); }
  }
}
