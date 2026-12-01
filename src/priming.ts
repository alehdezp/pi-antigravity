import { normalizeContext, type Api, type Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionFactory, ProviderConfig } from "@earendil-works/pi-coding-agent";
import { AccountPool } from "./pool.ts";
import { refreshAccountQuota, refreshQuotaRows } from "./quota.ts";
import type { PrimeClaim, QuotaGroup, QuotaSnapshot } from "./quota-types.ts";
import { UsageStoreLockedError, type UsageStore } from "./store.ts";

const FIVE_HOURS = 5 * 60 * 60_000;
const WEEK = 7 * 24 * 60 * 60_000;
const RETRY_COOLDOWN_MS = 10 * 60_000;
export type PrimeWindow = "5h" | "weekly";
export type PrimeResult = { accountId: string; label: string; group: string; status: "started" | "skipped" | "failed" | "unconfirmed"; detail: string };
type PrimeOptions = { signal?: AbortSignal; allowed: () => Promise<boolean>; pause?: (ms: number, signal?: AbortSignal) => Promise<void>; windows?: PrimeWindow[]; dryRun?: boolean };

export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const abort = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); reject(new Error("Priming cancelled.")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve(); }, ms);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

/** A fresh factory owns a fresh catalog; another account cannot replace the user's live model enums. */
export function isolatedProvider(base: ExtensionFactory): ProviderConfig {
  let captured: ProviderConfig | undefined;
  const api = {
    registerProvider(name: string, config: ProviderConfig) { if (name === "antigravity") captured = config; },
    registerCommand() {}, registerTool() {}, on() { return () => {}; },
  } as unknown as ExtensionAPI;
  if (base(api) !== undefined || !captured?.refreshModels || !captured.streamSimple) throw new Error("Unsupported isolated Antigravity provider contract.");
  return captured;
}

/** Bucket identity, not display names, distinguishes Argon's independent weekly allowance. */
export function primingPool(group: QuotaGroup): "gemini" | "claude" | "argon" | undefined {
  const ids = group.buckets.map(bucket => bucket.id);
  if (ids.some(id => /argon/i.test(id))) return "argon";
  if (ids.some(id => /gemini/i.test(id))) return "gemini";
  if (ids.some(id => /^(?:3p|claude|gpt)[-_:]/i.test(id))) return "claude";
}

export function idleWindow(group: QuotaGroup, now = Date.now(), window: PrimeWindow = "5h"): boolean {
  const target = group.buckets.find(bucket => bucket.window === window);
  const duration = window === "5h" ? FIVE_HOURS : WEEK;
  if (!target || target.remainingFraction !== 1 || target.timer !== "idle" || target.resetAt === undefined
    || target.resetAt <= now || Math.abs(target.resetAt - now - duration) > 2 * 60_000) return false;
  // Never spend against a depleted/unknown companion allowance. Weekly-only Argon has no 5h bucket.
  const other = group.buckets.find(bucket => bucket.window === (window === "5h" ? "weekly" : "5h"));
  return other ? other.remainingFraction !== undefined && other.remainingFraction > 0 : window === "weekly" && primingPool(group) === "argon";
}

export function observedStart(first: QuotaSnapshot, second: QuotaSnapshot, groupId: string, attemptedAt: number, window: PrimeWindow = "5h"): number | undefined {
  if (first.error || second.error || second.fetchedAt - first.fetchedAt < 5_000) return;
  const before = first.groups.find(group => group.id === groupId)?.buckets.find(bucket => bucket.window === window);
  const after = second.groups.find(group => group.id === groupId)?.buckets.find(bucket => bucket.window === window);
  if (!before || !after || before.resetAt === undefined || after.resetAt === undefined || after.timer !== "running") return;
  const duration = window === "5h" ? FIVE_HOURS : WEEK;
  if (Math.abs(after.resetAt - before.resetAt) > 1_000 || Math.abs(after.resetAt - attemptedAt - duration) > 2 * 60_000 || after.resetAt <= second.fetchedAt) return;
  return after.resetAt;
}

/** Explicit recovery only: a live/suspended process must never lose its pending reservation. */
export function retryableClaim(claim: PrimeClaim, now = Date.now()): boolean {
  if (claim.status === "failed" || claim.status === "unconfirmed") return true;
  if (claim.status !== "pending" || !claim.ownerPid || now - claim.attemptedAt < 5 * 60_000) return false;
  try { process.kill(claim.ownerPid, 0); return false; }
  catch (error) { return (error as NodeJS.ErrnoException)?.code === "ESRCH"; }
}

/** Only a live attempt or a 10-minute post-attempt cooldown blocks; live idle checks decide after that. */
export function claimBlocks(claim: PrimeClaim, now = Date.now()): boolean {
  if (claim.status === "pending") return !retryableClaim(claim, now);
  return now - claim.attemptedAt < RETRY_COOLDOWN_MS;
}

/** At most one claimed, bounded request per account/pool; an uncertain outcome never blocks a later window. */
export async function primeAccounts(pool: AccountPool, store: UsageStore, base: ExtensionFactory, options: PrimeOptions): Promise<PrimeResult[]> {
  const results: PrimeResult[] = [];
  const wait = options.pause ?? pause;
  if (!await options.allowed()) return results;
  const windows = options.windows ?? ["weekly", "5h"];
  // Two observations distinguish a moving idle placeholder from a fixed but full window.
  await refreshQuotaRows(pool, store, options.signal, true);
  if (pool.vault.read().accounts.some(account => !account.disabled && store.read().snapshots[account.id]?.groups.some(group => primingPool(group) && group.buckets.some(bucket => windows.includes(bucket.window as PrimeWindow) && bucket.remainingFraction === 1 && bucket.timer === "unknown")))) {
    await wait(6_000, options.signal);
    await refreshQuotaRows(pool, store, options.signal, true);
  }
  for (const account of pool.vault.read().accounts) {
    if (account.disabled) continue;
    const snapshot = store.read().snapshots[account.id];
    if (!snapshot || snapshot.error) continue;
    // Catalog construction and its network fetch happen only for an account with an eligible pool.
    let provider: ProviderConfig | undefined;
    let models: Model<Api>[] | undefined;
    for (const group of snapshot.groups) {
      const kind = primingPool(group);
      if (!kind) continue;
      const report = (status: PrimeResult["status"], detail: string) => results.push({ accountId: account.id, label: account.label, group: group.name, status, detail });
      const window = windows.find(candidate => idleWindow(group, Date.now(), candidate));
      if (!window) { report("skipped", "Requested windows are running, unavailable, exhausted or not confirmed idle."); continue; }
      if (!await options.allowed()) return results;
      const key = `${account.id}:${kind}`;
      const old = store.read().claims[key];
      if (old && claimBlocks(old)) { report("skipped", old.status === "pending" ? "Another session holds this attempt." : "Recently attempted; waiting before retrying."); continue; }
      try {
        const credential = await pool.credentialFor(account.id, options.signal);
        if (!provider) {
          provider = isolatedProvider(base);
          const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
          models = await provider.refreshModels!({ allowNetwork: true, credential: { type: "oauth", ...credential }, stored: undefined, signal, publish: async () => true }) as Model<Api>[];
        }
        if (!Array.isArray(models) || models.length === 0) throw new Error("Isolated Antigravity refresh returned no models.");
        const model = kind === "gemini"
          ? models?.find(item => /^gemini-.*flash/i.test(item.id) && !/lite|argon/i.test(item.id))
          : kind === "argon" ? models?.find(item => /^gemini-.*argon/i.test(item.id))
          : models?.find(item => /^claude-.*haiku/i.test(item.id)) ?? models?.find(item => /^claude-.*sonnet/i.test(item.id));
        if (!model) { report("skipped", "No supported budget model is available for this group; Opus is never used for priming."); continue; }
        // A user request may have started the pool while catalog discovery was in flight.
        const fresh = await refreshAccountQuota(pool, store, account.id, options.signal);
        const currentGroup = fresh.groups.find(item => item.id === group.id);
        if (!currentGroup || !idleWindow(currentGroup, Date.now(), window) || !await options.allowed()) { report("skipped", "Window changed or priming is paused."); continue; }
        if (options.dryRun) { report("skipped", `Confirmed idle ${window}; would prime ${model.id} (check only).`); continue; }
        const attemptedAt = Date.now();
        const claimed = await store.update(state => {
          const existing = state.claims[key];
          if (existing && claimBlocks(existing, attemptedAt)) return false;
          // Durable BEFORE dispatch. A crash/timeout cannot turn into automatic repeat spending.
          state.claims[key] = { attemptedAt, retryAt: attemptedAt + RETRY_COOLDOWN_MS, status: "pending", modelId: model.id, ownerPid: process.pid };
          return true;
        }, { signal: options.signal });
        if (!claimed) { report("skipped", "Another Pi session already claimed this pool."); continue; }
        let status: "started" | "failed" | "unconfirmed" = "unconfirmed";
        let resetAt: number | undefined;
        let reason: PrimeClaim["reason"] = "start-not-verified";
        try {
          if (!await options.allowed()) throw new Error("Priming paused before dispatch.");
          const signal = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000);
          const dispatchedAt = Date.now();
          // Live Flash usage for "OK" rounded back to 100%; this earlier probe produced a measurable decrement.
          // Keep the same one-output-token cap; never increase budgets or replay an uncertain call automatically.
          const prompt = kind === "claude" ? "OK" : "Reply OK.";
          const message = await provider.streamSimple!(model, normalizeContext({ messages: [{ role: "user", content: prompt, timestamp: dispatchedAt }] }), {
            apiKey: credential.access, maxTokens: 1, signal,
            // Pinned provider clamps Claude's reasoning off to a 1024-token budget. This isolated
            // maintenance request explicitly disables thinking; normal chat/callers are unchanged.
            onPayload(payload) {
              if (!payload || typeof payload !== "object" || !("request" in payload)) throw new Error("Unsupported priming payload.");
              const request = payload.request as { generationConfig?: Record<string, unknown> };
              if (!request?.generationConfig) throw new Error("Unsupported priming payload.");
              request.generationConfig.thinkingConfig = { includeThoughts: false, thinkingBudget: 0 };
              request.generationConfig.maxOutputTokens = 1;
            },
          }).result();
          status = message.stopReason === "error" || message.stopReason === "aborted" ? "failed" : "unconfirmed";
          if (status === "failed") reason = "request-failed";
          if (status !== "failed") {
            const first = await refreshAccountQuota(pool, store, account.id, options.signal);
            await wait(6_000, options.signal);
            const second = await refreshAccountQuota(pool, store, account.id, options.signal);
            resetAt = observedStart(first, second, group.id, dispatchedAt, window);
            if (resetAt !== undefined) {
              status = "started"; reason = undefined;
              // A weekly start must not block the next 5h window for the rest of the week.
              const short = second.groups.find(item => item.id === group.id)?.buckets.find(bucket => bucket.window === "5h");
              if (short?.timer === "running" && short.resetAt !== undefined && short.resetAt > second.fetchedAt) resetAt = Math.min(resetAt, short.resetAt);
            }
          }
        } catch (error) {
          if (error instanceof UsageStoreLockedError) throw error;
          reason = options.signal?.aborted ? "interrupted" : "request-failed";
        }
        await store.update(state => {
          if (state.claims[key]?.attemptedAt !== attemptedAt) return;
          state.claims[key] = { attemptedAt, retryAt: resetAt === undefined ? attemptedAt + RETRY_COOLDOWN_MS : resetAt + 60_000, status, modelId: model.id, ownerPid: process.pid, ...(reason ? { reason } : {}) };
        });
        report(status, status === "started" ? `One-token request; a stable ${window} deadline was verified.` : "No verified start. Automatic retries are blocked; inspect quota before explicit retry.");
      } catch (error) {
        if (error instanceof UsageStoreLockedError) throw error;
        options.signal?.throwIfAborted();
        report("failed", "Priming preparation failed; no credential or server details were printed.");
      }
    }
  }
  return results;
}
