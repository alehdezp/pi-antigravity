import type { ExtensionContext, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { AccountPool } from "./pool.ts";
import { UsageStore, UsageStoreLockedError, VaultDomainError } from "./store.ts";
import { fetchQuotaReport } from "./quota.ts";
import { cleanText, formatQuotaRows } from "./quota-view.ts";
import { primeAccounts, retryableClaim, type PrimeResult } from "./priming.ts";

const AUTO_WARNING = "Automatic priming may send one-token requests for confirmed idle Gemini, Claude and Argon pools. This can start both five-hour and weekly clocks and consumes quota. Weekly checks may also run independently of Pi. It cannot reset or increase Google's allowance. Enable it?";
const LOCK_WARNING = "Quota usage store is busy: another writer held it past the wait limit. Nothing needs removing; the next check retries.";

export class QuotaDashboard {
  private context?: ExtensionContext;
  private controller = new AbortController();
  private busy = false;
  private reportBusy = false;
  private pendingReport = false;
  private pendingPrime = false;
  readonly pool: AccountPool;
  readonly store: UsageStore;
  private readonly base: ExtensionFactory;
  constructor(pool: AccountPool, store: UsageStore, base: ExtensionFactory) { this.pool = pool; this.store = store; this.base = base; }

  private configured(ctx: ExtensionContext): boolean { return ctx.modelRegistry.getProviderAuthStatus("antigravity").configured; }
  private requireLogin(ctx: ExtensionContext): void {
    if (!this.configured(ctx)) {
      this.pendingReport = false;
      this.pendingPrime = false;
      throw new VaultDomainError("Use /login antigravity before requesting quota or priming.");
    }
  }
  private signal(): AbortSignal { return this.controller.signal; }
  attach(ctx: ExtensionContext): void {
    this.context = ctx;
    if (this.controller.signal.aborted) this.controller = new AbortController();
    // Attaching a context must not redraw the terminal during an active stream.
  }
  close(): void {
    this.controller.abort();
    this.pendingReport = false;
    this.pendingPrime = false;
    this.context = undefined;
  }
  // Retained for existing callers; quota reports are never mounted.
  paint(): void {}
  hide(_ctx: ExtensionContext): void {}
  pause(): void {
    // Cancel only maintenance. Never invoke ctx.abort() or touch the agent's signal.
    this.controller.abort();
    this.controller = new AbortController();
  }
  async settled(ctx: ExtensionContext): Promise<void> {
    if (!ctx.isIdle()) return;
    try {
      if (this.pendingReport && !this.reportBusy) await this.show(ctx);
      if (this.pendingPrime && !this.busy) await this.prime(ctx);
    } catch (error) { if (ctx.isIdle()) ctx.ui.notify(error instanceof UsageStoreLockedError ? LOCK_WARNING : "Deferred quota check failed; no credentials were printed.", "warning"); }
  }
  private finish(): void {
    this.busy = false;
    const latest = this.context;
    if ((this.pendingReport || this.pendingPrime) && latest?.isIdle()) void this.settled(latest);
  }

  private describe(results: PrimeResult[]): string {
    return results.filter(result => result.status !== "skipped").map(result => `${cleanText(result.label, "Account")} · ${cleanText(result.group, "Pool")}: ${result.status} — ${cleanText(result.detail, "No details")}`).join("\n");
  }
  private async runPrime(ctx: ExtensionContext, signal: AbortSignal, automatic: boolean): Promise<PrimeResult[]> {
    return primeAccounts(this.pool, this.store, this.base, {
      signal, allowed: async () => !signal.aborted && this.configured(ctx) && ctx.isIdle() && (!automatic || this.store.read().autoPrime),
    });
  }
  async start(ctx: ExtensionContext): Promise<void> {
    this.attach(ctx);
    if (this.busy || !this.configured(ctx) || !ctx.isIdle()) return;
    const signal = this.signal();
    this.busy = true;
    try {
      if (!this.store.read().autoPrime) return;
      const results = await this.runPrime(ctx, signal, true);
      if (!signal.aborted && ctx.isIdle() && results.some(result => result.status !== "skipped")) ctx.ui.notify(this.describe(results), "info");
    } catch (error) {
      if (!signal.aborted && ctx.isIdle()) ctx.ui.notify(error instanceof UsageStoreLockedError ? LOCK_WARNING : "Automatic quota check failed; no credentials were printed.", "warning");
    } finally { this.finish(); }
  }
  async show(ctx: ExtensionContext): Promise<void> {
    this.pendingReport = true;
    if (!ctx.isIdle()) return;
    this.requireLogin(ctx);
    this.attach(ctx);
    if (this.reportBusy) return;
    const signal = this.signal();
    this.reportBusy = true;
    try {
      ctx.ui.notify("Checking account quotas…", "info");
      const { rows, cacheSaved } = await fetchQuotaReport(this.pool, this.store, signal);
      if (signal.aborted || !ctx.isIdle()) return;
      const automatic = this.store.read().autoPrime;
      this.pendingReport = false;
      ctx.ui.notify([`AG quota · auto prime ${automatic ? "on" : "off"}`, ...formatQuotaRows(rows),
        ...(!cacheSaved ? ["Local quota cache could not be saved; this report did not start automatic priming."] : []),
        automatic ? "Automatic priming runs separately from this report." : "Automatic priming is off; quota refresh was read-only."
      ].join("\n"), "info");
      // Maintenance may wait for its ledger, but must never hold the report command open.
      if (automatic && !this.busy && cacheSaved) void this.start(ctx);
    } catch (error) {
      if (!signal.aborted && ctx.isIdle()) { this.pendingReport = false; throw error; }
    } finally {
      this.reportBusy = false;
      const latest = this.context;
      if (this.pendingReport && latest?.isIdle()) void this.settled(latest);
    }
  }
  async prime(ctx: ExtensionContext): Promise<void> {
    this.pendingPrime = true;
    if (!ctx.isIdle() || this.busy) return;
    this.requireLogin(ctx);
    this.attach(ctx);
    const signal = this.signal();
    this.busy = true;
    try {
      const results = await this.runPrime(ctx, signal, false);
      if (!signal.aborted && ctx.isIdle()) { this.pendingPrime = false; ctx.ui.notify(this.describe(results) || "No new priming requests sent. Check /ag-accounts for blocked attempts.", "info"); }
    } catch (error) {
      if (!signal.aborted && ctx.isIdle()) {
        this.pendingPrime = false;
        if (error instanceof UsageStoreLockedError) ctx.ui.notify(LOCK_WARNING, "warning");
        else throw error;
      }
    }
    finally { this.finish(); }
  }
  async setAuto(ctx: ExtensionContext, enabled: boolean): Promise<void> {
    this.requireLogin(ctx);
    if (enabled && ctx.hasUI && !await ctx.ui.confirm("Start quota clocks automatically?", AUTO_WARNING)) return;
    this.attach(ctx);
    const signal = this.signal();
    try { await this.store.update(state => { state.autoPrime = enabled; }, { signal }); }
    catch (error) {
      if (!(error instanceof UsageStoreLockedError)) throw error;
      if (!signal.aborted && ctx.isIdle()) ctx.ui.notify(LOCK_WARNING, "warning");
      return;
    }
    if (signal.aborted) return;
    ctx.ui.notify(enabled ? "Automatic idle-window priming enabled, including weekly checks. Uncertain attempts are not automatically replayed." : "Automatic priming disabled. Viewing quotas remains read-only.", "info");
    if (enabled) await this.start(ctx);
  }
  async retry(ctx: ExtensionContext): Promise<void> {
    this.requireLogin(ctx);
    if (ctx.hasUI && !await ctx.ui.confirm("Allow another priming attempt?", "Failed/unconfirmed attempts may already have consumed quota. Check /ag-accounts first. Pending attempts are cleared only after five minutes AND the owning Pi process has exited; live or unknown owners stay blocked.")) return;
    const signal = this.signal();
    let cleared: number;
    try {
      cleared = await this.store.update(state => {
        let count = 0;
        for (const [key, claim] of Object.entries(state.claims)) if (retryableClaim(claim)) { delete state.claims[key]; count++; }
        return count;
      }, { signal });
    } catch (error) {
      if (!(error instanceof UsageStoreLockedError)) throw error;
      if (!signal.aborted && ctx.isIdle()) ctx.ui.notify(LOCK_WARNING, "warning");
      return;
    }
    if (!signal.aborted) ctx.ui.notify(`${cleared} claim(s) cleared. Run /ag-accounts prime when ready; running windows and live/unknown pending owners will still be skipped.`, "info");
  }
}
