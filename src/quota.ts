import { resolveEndpointAndUserAgent } from "./discover-client.ts";
import { AccountPool, bearer } from "./pool.ts";
import type { Credentials } from "./store.ts";
import type { QuotaBucket, QuotaGroup, QuotaRow, QuotaSnapshot } from "./quota-types.ts";
import { UsageStoreLockedError, type UsageStore } from "./store.ts";

export const QUOTA_FRESHNESS = 5 * 60_000;
const text = (value: unknown, fallback: string) =>
  typeof value === "string"
    ? value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x1f\x7f-\x9f]/g, "").slice(0, 160) || fallback
    : fallback;
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

/** A full bucket's advertised deadline can be a moving placeholder, not a running timer. */
export function timerState(
  bucket: Omit<QuotaBucket, "timer">,
  now: number,
  groupId: string,
  previous?: QuotaSnapshot,
): QuotaBucket["timer"] {
  if (bucket.remainingFraction === undefined || bucket.resetAt === undefined) return "unknown";
  if (bucket.remainingFraction < 1) return "running";
  if (bucket.resetAt <= now) return "unknown";
  const matches = previous?.groups.find((group) => group.id === groupId)?.buckets.filter((item) => item.id === bucket.id);
  const old = matches?.length === 1 ? matches[0] : undefined;
  if (!old || old.remainingFraction !== 1 || old.resetAt === undefined || !previous || previous.error) return "unknown";
  const elapsed = now - previous.fetchedAt;
  const shift = bucket.resetAt - old.resetAt;
  if (elapsed < 0 || elapsed > 2 * QUOTA_FRESHNESS) return "unknown";
  if (elapsed < 5_000) {
    if (old.timer === "idle" && Math.abs(shift - elapsed) <= 1_500) return "idle";
    if (old.timer === "running" && Math.abs(shift) <= 1_000) return "running";
    return "unknown";
  }
  if (shift > 0 && Math.abs(shift - elapsed) <= 3_000) return "idle";
  if (Math.abs(shift) <= 1_000) return "running";
  return "unknown";
}

export function parseQuotaSummary(
  data: unknown,
  fetchedAt = Date.now(),
  previous?: QuotaSnapshot,
): QuotaSnapshot {
  if (!object(data) || !Array.isArray(data.groups)) throw new Error("Quota response schema changed.");
  const groups: QuotaGroup[] = data.groups.map((raw, groupIndex) => {
    if (!object(raw) || !Array.isArray(raw.buckets)) throw new Error("Quota response schema changed.");
    const buckets = raw.buckets.map((entry, bucketIndex) => {
      if (!object(entry)) throw new Error("Quota response schema changed.");
      const fraction = entry.remainingFraction;
      const reset = typeof entry.resetTime === "string" ? Date.parse(entry.resetTime) : NaN;
      return {
        id: text(entry.bucketId, `group-${groupIndex}-bucket-${bucketIndex}`),
        window: text(entry.window, "other"),
        remainingFraction:
          typeof fraction === "number" && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1
            ? fraction
            : undefined,
        resetAt: Number.isFinite(reset) && reset >= 0 ? reset : undefined,
      };
    });
    const name = text(raw.displayName, "Quota group");
    const id = JSON.stringify([name, buckets.map((bucket) => bucket.id).sort()]);
    return {
      id,
      name,
      buckets: buckets.map((bucket) => ({
        ...bucket,
        timer:
          buckets.filter((item) => item.id === bucket.id).length === 1
            ? timerState(bucket, fetchedAt, id, previous)
            : ("unknown" as const),
      })),
    };
  });
  return { fetchedAt, groups };
}

/** Fetch only metadata, pinned to this credential; no selection, catalog mutation or inference request. */
export async function usageFor(
  credential: Credentials,
  signal?: AbortSignal,
  previous?: QuotaSnapshot,
): Promise<QuotaSnapshot> {
  const parsed = JSON.parse(credential.access) as { projectId: string };
  const { endpoint, userAgent } = resolveEndpointAndUserAgent();
  const response = await fetch(`${endpoint}/v1internal:retrieveUserQuotaSummary`, {
    method: "POST",
    redirect: "error",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": userAgent,
      Authorization: `Bearer ${bearer(credential)}`,
    },
    body: JSON.stringify({ project: parsed.projectId }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error(`Quota metadata request failed (${response.status}).`);
  return parseQuotaSummary(await response.json(), Date.now(), previous);
}

export function cachedQuotaRows(pool: AccountPool, store: UsageStore): QuotaRow[] {
  const state = pool.vault.read();
  const usage = store.read();
  return state.accounts.map((account) => ({
    accountId: account.id,
    label: account.label,
    selected: account.id === state.selectedId,
    disabled: account.disabled,
    ...(account.closedByGoogle ? { closedByGoogle: true } : {}),
    quota: usage.snapshots[account.id],
    primeStatus:
      Object.entries(usage.claims)
        .filter(([key]) => key.startsWith(`${account.id}:`))
        .map(([, claim]) => (claim.reason ? `${claim.status} (${claim.reason})` : claim.status))
        .filter((status, index, all) => all.indexOf(status) === index)
        .join(", ") || undefined,
  }));
}

export async function refreshAccountQuota(
  pool: AccountPool,
  store: UsageStore,
  id: string,
  signal?: AbortSignal,
): Promise<QuotaSnapshot> {
  const previous = store.read().snapshots[id];
  const credential = await pool.credentialFor(id, signal);
  const snapshot = await usageFor(credential, signal, previous);
  await store.update(
    (state) => {
      if (!state.snapshots[id] || state.snapshots[id]!.fetchedAt <= snapshot.fetchedAt) {
        state.snapshots[id] = snapshot;
      }
    },
    { signal },
  );
  return snapshot;
}

export async function refreshQuotaRows(
  pool: AccountPool,
  store: UsageStore,
  signal?: AbortSignal,
  force = false,
): Promise<QuotaRow[]> {
  for (const account of pool.vault.read().accounts) {
    signal?.throwIfAborted();
    if (account.disabled) continue;
    const previous = store.read().snapshots[account.id];
    if (
      !force &&
      previous &&
      Date.now() - previous.fetchedAt >= 0 &&
      Date.now() - previous.fetchedAt < QUOTA_FRESHNESS
    ) {
      continue;
    }
    const attemptedAt = Date.now();
    try {
      await refreshAccountQuota(pool, store, account.id, signal);
    } catch (error) {
      if (error instanceof UsageStoreLockedError) throw error;
      signal?.throwIfAborted();
      await store.update(
        (state) => {
          const latest = state.snapshots[account.id];
          if (latest && latest.fetchedAt > attemptedAt) return;
          state.snapshots[account.id] = {
            fetchedAt: latest?.fetchedAt ?? Date.now(),
            groups: latest?.groups ?? [],
            error: "Quota unavailable; showing the last successful snapshot.",
          };
        },
        { signal },
      );
    }
  }
  return cachedQuotaRows(pool, store);
}

/** Viewing quota never waits for the maintenance ledger; fresh responses remain usable if caching is blocked. */
export async function fetchQuotaReport(
  pool: AccountPool,
  store: UsageStore,
  signal?: AbortSignal,
): Promise<{ rows: QuotaRow[]; cacheSaved: boolean }> {
  const rows = await Promise.all(
    cachedQuotaRows(pool, store).map(async (row) => {
      if (row.disabled) return row;
      try {
        const credential = await pool.credentialFor(row.accountId, signal);
        return { ...row, quota: await usageFor(credential, signal, row.quota) };
      } catch {
        signal?.throwIfAborted();
        return {
          ...row,
          quota: {
            fetchedAt: row.quota?.fetchedAt ?? Date.now(),
            groups: row.quota?.groups ?? [],
            error: "Quota unavailable; showing the last successful snapshot.",
          },
        };
      }
    }),
  );
  try {
    await store.update(
      (state) => {
        for (const row of rows) {
          if (row.disabled || !row.quota || row.quota.error) continue;
          if (!state.snapshots[row.accountId] || state.snapshots[row.accountId]!.fetchedAt <= row.quota.fetchedAt) {
            state.snapshots[row.accountId] = row.quota;
          }
        }
      },
      { signal, waitForLock: false },
    );
    return { rows, cacheSaved: true };
  } catch {
    signal?.throwIfAborted();
    return { rows, cacheSaved: false };
  }
}

/** Retained selected-account command, also pinned while another session changes selection. */
export async function accountUsage(pool: AccountPool, signal?: AbortSignal): Promise<string> {
  try {
    const state = pool.vault.read();
    const account = state.accounts.find((item) => item.id === state.selectedId);
    if (!account) throw new Error("No selected account.");
    const snapshot = await usageFor(await pool.credentialFor(account.id, signal), signal);
    const lines = [`${account.label} — quota fetched ${new Date(snapshot.fetchedAt).toISOString()}`];
    for (const group of snapshot.groups) {
      lines.push(group.name);
      for (const bucket of group.buckets) {
        const remaining =
          bucket.remainingFraction === undefined
            ? "remaining unknown"
            : `${Math.min(bucket.remainingFraction < 1 ? 99.99 : 100, Math.round(bucket.remainingFraction * 10000) / 100)}% left`;
        lines.push(
          `  ${bucket.window}: ${remaining}${bucket.resetAt === undefined ? "" : `; resets ${new Date(bucket.resetAt).toISOString()}`}`,
        );
      }
    }
    if (!snapshot.groups.length) lines.push("Google returned no quota groups.");
    return lines.join("\n");
  } catch {
    throw new Error("Could not retrieve account-specific Antigravity quota. No credentials were printed.");
  }
}
