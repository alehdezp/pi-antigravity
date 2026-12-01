import { randomUUID } from "node:crypto";
import { Vault, VaultDomainError, type Account, type Credentials } from "./store.ts";

export type Identity = { subject: string; label: string };
export type Refresh = (credential: Credentials, signal: AbortSignal) => Promise<Credentials>;
const MIN_VALIDITY = 5 * 60_000;
// A refused refresh (invalid_grant) is retried after this long: on Nov 14 Google refused two tokens on the Mini that
// it accepted on the laptop three hours later, and a permanent latch cost the pipeline two of its three accounts.
// An account Google closed for its terms stays off until a new login.
const REFUSAL_RETRY_MS = 30 * 60_000;
const retryable = (account: Account) => !account.disabled
  || (!account.closedByGoogle && Date.now() - (account.refusedAt ?? 0) >= REFUSAL_RETRY_MS);

export function bearer(credential: Credentials): string {
  try {
    const parsed = JSON.parse(credential.access);
    if (typeof parsed.token === "string" && parsed.token && typeof parsed.projectId === "string" && parsed.projectId) return parsed.token;
  } catch { /* Refuse credentials from an incompatible provider rather than misroute them. */ }
  throw new Error("Incompatible Antigravity credentials; log in with the current provider.");
}

export async function identify(credential: Credentials, signal?: AbortSignal): Promise<Identity> {
  const response = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
    headers: { Authorization: `Bearer ${bearer(credential)}` },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    redirect: "error",
  });
  if (!response.ok) throw new Error("Could not verify Google account identity; account was not saved.");
  const data = await response.json() as Record<string, unknown>;
  if (typeof data.sub !== "string" || !data.sub || data.sub.length > 256) throw new Error("Google did not return a valid account identity; account was not saved.");
  const email = typeof data.email === "string" && data.email_verified === true ? data.email : undefined;
  const label = (email || `Google account ${data.sub.slice(-6)}`).replace(/[\x00-\x1f\x7f-\x9f]/g, "").slice(0, 160);
  return { subject: data.sub, label };
}

export class AccountPool {
  readonly vault: Vault;
  readonly refresh: Refresh;
  onChange: () => void = () => {};

  constructor(vault: Vault, refresh: Refresh) { this.vault = vault; this.refresh = refresh; }
  rotationEnabled(): boolean { return this.vault.read().rotation; }

  async remember(credential: Credentials, identity: Identity): Promise<Credentials & { poolAccountId: string }> {
    bearer(credential);
    if (!credential.refresh || !Number.isFinite(credential.expires)) throw new Error("Google did not issue reusable credentials; account was not saved.");
    const id = await this.vault.update(state => {
      const existing = state.accounts.find(account => account.subject === identity.subject);
      const now = Date.now();
      const account: Account = {
        id: existing?.id ?? randomUUID(), subject: identity.subject, label: identity.label,
        credential: { access: credential.access, refresh: credential.refresh, expires: credential.expires },
        disabled: false, cooldowns: existing?.cooldowns ?? {}, addedAt: existing?.addedAt ?? now, lastUsedAt: now,
      };
      if (existing) state.accounts[state.accounts.indexOf(existing)] = account;
      else state.accounts.push(account);
      state.managed = true;
      state.selectedId = account.id;
      return account.id;
    });
    this.onChange();
    return { ...credential, poolAccountId: id };
  }

  /** The login slot is an initial, read-only seed; it is never an independent refresh owner. */
  async importCurrent(readCredential: () => Credentials | undefined, signal?: AbortSignal): Promise<void> {
    await this.vault.update(async state => {
      signal?.throwIfAborted();
      if (state.managed || state.accounts.length) throw new VaultDomainError("Import is only for the initial Pi login. Use /login antigravity to add another account.");
      const credential = readCredential();
      if (!credential) throw new VaultDomainError("No existing OAuth login. Run /login antigravity.");
      bearer(credential);
      // Never rotate a seed token before its verified identity can be durably saved.
      if (!credential.refresh || !Number.isFinite(credential.expires) || credential.expires <= Date.now() + MIN_VALIDITY) throw new VaultDomainError("Use /login antigravity: the existing Pi token is expired or nearly expired and cannot be imported safely.");
      const identity = await identify(credential, signal);
      const now = Date.now();
      const account: Account = { id: randomUUID(), subject: identity.subject, label: identity.label, credential: { access: credential.access, refresh: credential.refresh, expires: credential.expires }, disabled: false, cooldowns: {}, addedAt: now, lastUsedAt: now };
      state.accounts.push(account);
      state.selectedId = account.id;
      state.managed = true;
    }, { signal });
    this.onChange();
  }
  /** Refresh only this account: quota reads and priming must never change the user's selection. */
  async credentialFor(id: string, signal?: AbortSignal): Promise<Credentials> {
    signal?.throwIfAborted();
    const snapshot = this.vault.read();
    const current = snapshot.accounts.find(candidate => candidate.id === id);
    if (!current || current.disabled) throw new VaultDomainError("That account needs a new login before it can be used.");
    if (current.credential.expires > Date.now() + MIN_VALIDITY) return { ...current.credential };
    const result = await this.vault.update(async state => {
      signal?.throwIfAborted();
      const account = state.accounts.find(candidate => candidate.id === id);
      if (!account || account.disabled) return { error: "That account needs a new login before it can be used." };
      const status = await this.refreshAccount(account);
      if (status !== "ready") return { error: status === "disabled" ? "That account needs a new login before it can be used." : "Antigravity token refresh failed. Check connectivity or sign in again; credentials were not printed." };
      return { credential: { ...account.credential } };
    }, { signal });
    this.onChange();
    signal?.throwIfAborted();
    if (result.error) throw new VaultDomainError(result.error);
    return result.credential!;
  }

  /** The same refresh owner serves foreground streams, quota reads and isolated priming. */
  private async refreshAccount(account: Account): Promise<"ready" | "disabled" | "failed"> {
    if (account.credential.expires > Date.now() + MIN_VALIDITY) return "ready";
    try {
      // Caller cancellation cannot discard a refresh token after Google has rotated it.
      const fresh = await this.refresh(account.credential, AbortSignal.timeout(15_000));
      bearer(fresh);
      if (!fresh.refresh || !Number.isFinite(fresh.expires) || fresh.expires <= Date.now()) return "failed";
      account.credential = { access: fresh.access, refresh: fresh.refresh, expires: fresh.expires };
      if (account.disabled && !account.closedByGoogle) { account.disabled = false; delete account.refusedAt; }
      return "ready";
    } catch (error) {
      if (error instanceof Error && /\binvalid_grant\b|\bTOKEN_REVOKED\b/.test(error.message)) {
        account.disabled = true;
        account.refusedAt = Date.now();
        return "disabled";
      }
      return "failed";
    }
  }

  async acquire(modelId: string, tried: ReadonlySet<string>, signal?: AbortSignal, activate = true): Promise<{ id: string; apiKey: string; credential: Credentials; selectionAtAcquire?: string }> {
    signal?.throwIfAborted();
    const snapshot = this.vault.read();
    const now = Date.now();
    const fastSelected = snapshot.accounts.find(account => account.id === snapshot.selectedId);
    const fastCandidates = snapshot.rotation
      ? [...(fastSelected ? [fastSelected] : []), ...snapshot.accounts.filter(account => account !== fastSelected)]
      : fastSelected ? [fastSelected] : [];
    // The fast path never retries a refused account; the locked path below does, through a real refresh.
    const firstEligible = fastCandidates.find(account => !account.disabled && !tried.has(account.id) && !(modelId && (account.cooldowns[modelId] ?? 0) > now));
    if (firstEligible && firstEligible.credential.expires > now + MIN_VALIDITY
      && (!activate || (snapshot.selectedId === firstEligible.id && Object.values(firstEligible.cooldowns).every(until => until > now)))) {
      return { id: firstEligible.id, apiKey: firstEligible.credential.access, credential: { ...firstEligible.credential }, selectionAtAcquire: snapshot.selectedId };
    }
    const result = await this.vault.update(async state => {
      signal?.throwIfAborted();
      const selected = state.accounts.find(account => account.id === state.selectedId);
      const candidates = state.rotation
        ? [...(selected ? [selected] : []), ...state.accounts.filter(account => account !== selected)]
        : selected ? [selected] : [];
      let hadRefreshFailure = false;
      for (const account of candidates) {
        if (!retryable(account) || tried.has(account.id) || (modelId && (account.cooldowns[modelId] ?? 0) > Date.now())) continue;
        if (account.disabled) account.credential = { ...account.credential, expires: 0 }; // force the refresh that proves it
        const status = await this.refreshAccount(account);
        if (status === "disabled") continue;
        if (status === "failed") {
          hadRefreshFailure = true;
          if (state.rotation) continue;
          return { error: "Antigravity token refresh failed. Check connectivity or sign in again; credentials were not printed." };
        }
        if (activate) {
          state.selectedId = account.id;
          account.lastUsedAt = Date.now();
        }
        for (const key of Object.keys(account.cooldowns)) if (account.cooldowns[key]! <= Date.now()) delete account.cooldowns[key];
        return { account: { id: account.id, apiKey: account.credential.access, credential: { ...account.credential }, selectionAtAcquire: state.selectedId } };
      }
      if (hadRefreshFailure) return { error: "Antigravity token refresh failed. Check connectivity or sign in again; credentials were not printed." };
      const resets = candidates.filter(account => !account.disabled && modelId && account.cooldowns[modelId]! > Date.now()).map(account => account.cooldowns[modelId]!);
      if (resets.length) {
        return { error: `No eligible Antigravity account for this request. Quota depleted; earliest recorded retry: ${new Date(Math.min(...resets)).toISOString()}. Use /ag-accounts to inspect accounts or /login antigravity to add one.` };
      }
      if (candidates.every(account => account.disabled)) {
        return { error: "No eligible Antigravity account for this request. Invalid authentication or account is suspended. Use /ag-accounts to inspect accounts or /login antigravity to add one." };
      }
      return { error: "No eligible Antigravity account for this request. Use /ag-accounts to inspect accounts or /login antigravity to add one." };
    }, { signal });
    this.onChange();
    signal?.throwIfAborted();
    if (result.error) throw new VaultDomainError(result.error);
    return result.account!;
  }

  /** Commit a compatible attempt before dispatch, retaining a different current selection (not an ABA-safe revision check). */
  async activate(id: string, selectionAtAcquire: string | undefined, signal?: AbortSignal): Promise<void> {
    await this.vault.update(state => {
      signal?.throwIfAborted();
      const account = state.accounts.find(candidate => candidate.id === id);
      if (!account || account.disabled) throw new VaultDomainError("That account is no longer available for this request.");
      if (!state.rotation && state.selectedId !== id) throw new VaultDomainError("Account rotation was disabled before dispatch.");
      if (state.selectedId === selectionAtAcquire) state.selectedId = id;
      account.lastUsedAt = Date.now();
    }, { signal });
    this.onChange();
  }

  async exhausted(id: string, modelId: string, until: number): Promise<void> {
    await this.vault.update(state => {
      const account = state.accounts.find(account => account.id === id);
      if (account) account.cooldowns[modelId] = Math.max(account.cooldowns[modelId] ?? 0, until);
    });
    this.onChange();
  }

  /** Google closed the account. It stays out of the pool until a new login succeeds (after an appeal). */
  async closed(id: string): Promise<void> {
    await this.vault.update(state => {
      const account = state.accounts.find(account => account.id === id);
      if (account) { account.disabled = true; account.closedByGoogle = true; }
    });
    this.onChange();
  }

  async use(selector: string): Promise<void> {
    await this.vault.update(state => {
      const account = select(state.accounts, selector);
      if (account.disabled) throw new VaultDomainError("That account needs a new login before it can be used.");
      state.selectedId = account.id;
    });
    this.onChange();
  }

  async remove(selector: string): Promise<void> {
    await this.vault.update(state => {
      const account = select(state.accounts, selector);
      state.accounts = state.accounts.filter(other => other.id !== account.id);
      if (state.selectedId === account.id) state.selectedId = state.accounts.find(other => !other.disabled)?.id;
    });
    this.onChange();
  }

  async setRotation(enabled: boolean): Promise<void> {
    await this.vault.update(state => { state.rotation = enabled; });
    this.onChange();
  }

  summary(): string {
    const state = this.vault.read();
    const lines = [`Automatic quota failover: ${state.rotation ? "on (sticky)" : "off"}. ${state.accounts.length} saved account(s).`];
    state.accounts.forEach((account, index) => {
      const cooldowns = Object.entries(account.cooldowns).filter(([, until]) => until > Date.now()).map(([model, until]) => `${model}: retry ${new Date(until).toISOString()}`);
      lines.push(`${account.id === state.selectedId ? "*" : " "} ${index + 1}. ${account.label}${account.closedByGoogle ? " [closed by Google for Terms of Service: appeal, then /login antigravity]" : account.disabled ? " [login required]" : ""}${cooldowns.length ? ` [${cooldowns.join("; ")}]` : ""}`);
    });
    lines.push("/login antigravity — add another Google account\n/ag-accounts use <number> | remove <number> | rotation on|off | import | usage\nRemoval forgets the local pool entry; it does not revoke Google access. An empty initialized pool blocks requests rather than reviving Pi's separate login.");
    return lines.join("\n");
  }
}

function select(accounts: Account[], selector: string): Account {
  const account = /^\d+$/.test(selector) ? accounts[Number(selector) - 1] : accounts.find(candidate => candidate.id === selector || candidate.label.toLowerCase() === selector.toLowerCase());
  if (!account) throw new VaultDomainError("Account not found. Run /ag-accounts and use its number.");
  return account;
}
