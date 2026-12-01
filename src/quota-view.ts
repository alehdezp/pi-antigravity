/**
 * Compact, width-bounded rendering of quota snapshots for ui.setWidget / ui.notify.
 *
 * Pure formatting only: no network, no vault access, no timers. The caller passes the
 * snapshot age (`now`) so output is deterministic and testable.
 *
 * Layout per account: one heading (selection marker + number + email + status tags),
 * then one line per quota group with a 5h column and a Wk (weekly) column. Cells are
 * terse by design (`5h 42.17% 4h12m`: percent remaining, then the reset countdown); the
 * caller-level legend carries that meaning. When a line does not fit, the account
 * degrades to a stacked layout, and as a last resort every logical line is word-wrapped.
 * Nothing is ever truncated.
 */
import { visibleWidth } from "@earendil-works/pi-tui";
import type { QuotaBucket, QuotaGroup, QuotaRow, QuotaSnapshot } from "./quota-types.ts";

/** Snapshots older than this are marked STALE. Provisional until the refresh cadence is measured. */
export const STALE_AFTER_MS = 2 * 60_000;

const DEFAULT_WIDTH = 100;
/** Below this there is not even room for "5h 0.00%" plus indentation; the wrap pass takes over. */
const MIN_WIDTH = 16;
const GROUP_INDENT = "  ";
const DETAIL_INDENT = "    ";

export type BucketKind = "session" | "weekly" | "other";

const SESSION_WORD = /^(?:5\s*-?\s*h(?:ours?)?|five\s*-?\s*hours?|session)$/;
const WEEKLY_WORD = /^(?:week(?:ly)?|7\s*-?\s*d(?:ays?)?|168\s*-?\s*h(?:ours?)?)$/;

// ANSI/OSC escapes, bidi overrides and zero-width spaces must not reach the terminal.
const ANSI_SEQUENCE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-_])/g;
const HIDDEN_CHARACTERS = /[\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g;
const CONTROL_CHARACTERS = /[\p{Cc}\p{Zl}\p{Zp}]+/gu;

/** Collapse untrusted server/user text to one printable line. Never returns "". */
export function cleanText(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const text = value
    .replace(ANSI_SEQUENCE, "")
    .replace(HIDDEN_CHARACTERS, "")
    .replace(CONTROL_CHARACTERS, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text || fallback;
}

/**
 * Remaining fraction as a percentage, rounded to two decimals and capped at 99.99% whenever
 * the true fraction is below 1, so a bucket that still has quota never reads 100.00%.
 * Rounding is the display contract; the cap is what prevents the 100.00% reading.
 * Missing or out-of-range values are explicit: "?" means the server value is unusable.
 */
export function formatPercent(fraction: number | undefined): string {
  if (typeof fraction !== "number" || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) return "?";
  if (fraction === 0) return "0.00%";
  if (fraction === 1) return "100.00%";
  const percent = Math.round(fraction * 10_000) / 100;
  if (percent >= 100) return "99.99%";
  if (percent < 0.01) return "<0.01%";
  return `${percent.toFixed(2)}%`;
}

/**
 * Compact reset token for one cell: "4h12m", "2d3h", "1h", "12m", "due", "idle", "unknown", "?".
 * An unknown timer wins over the timestamp: the server may send a placeholder reset for a
 * full bucket, so a countdown there would be a fabrication.
 */
export function formatReset(bucket: QuotaBucket, now: number): string {
  if (bucket.timer === "idle") return "idle";
  if (bucket.timer !== "running") return "unknown";
  const resetAt = bucket.resetAt;
  if (typeof resetAt !== "number" || !Number.isFinite(resetAt)) return "?";
  const remaining = resetAt - now;
  if (!Number.isFinite(remaining)) return "?";
  if (remaining <= 0) return "due";
  const minutes = Math.floor(remaining / 60_000);
  if (minutes < 1) return "<1m";
  const days = Math.floor(minutes / 1_440);
  const hours = Math.floor((minutes % 1_440) / 60);
  const rest = minutes % 60;
  if (days > 0) return hours > 0 ? `${days}d${hours}h` : `${days}d`;
  if (hours > 0) return rest > 0 ? `${hours}h${rest}m` : `${hours}h`;
  return `${rest}m`;
}

/** Snapshot age as readable text; "?" for a missing or future timestamp. */
export function formatAge(fetchedAt: number | undefined, now: number): string {
  if (typeof fetchedAt !== "number" || !Number.isFinite(fetchedAt)) return "?";
  const age = now - fetchedAt;
  if (!Number.isFinite(age) || age < 0) return "?";
  if (age < 1_000) return "just now";
  const seconds = Math.floor(age / 1_000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m ago` : `${hours}h ago`;
}

export function isStale(fetchedAt: number | undefined, now: number): boolean {
  return typeof fetchedAt === "number" && Number.isFinite(fetchedAt) && now - fetchedAt > STALE_AFTER_MS;
}

function wordKind(value: string): BucketKind | undefined {
  const text = value.trim().toLowerCase();
  if (!text) return undefined;
  if (SESSION_WORD.test(text)) return "session";
  if (WEEKLY_WORD.test(text)) return "weekly";
  return undefined;
}

/** Classify a bucket by its window, falling back to tokens in its id (e.g. "gemini-5h"). */
export function bucketKind(bucket: QuotaBucket): BucketKind {
  const direct = wordKind(bucket.window) ?? wordKind(bucket.id);
  if (direct) return direct;
  for (const token of `${bucket.window} ${bucket.id}`.toLowerCase().split(/[^a-z0-9]+/)) {
    const kind = wordKind(token);
    if (kind) return kind;
  }
  return "other";
}

function bucketLabel(bucket: QuotaBucket): string {
  return cleanText(bucket.window, cleanText(bucket.id, "bucket"));
}

function bucketCell(bucket: QuotaBucket, kind: BucketKind, now: number): string {
  const label = kind === "session" ? "5h" : kind === "weekly" ? "Wk" : bucketLabel(bucket);
  const percent = formatPercent(bucket.remainingFraction);
  const exhausted = bucket.remainingFraction === 0 ? " exhausted" : "";
  return `${label} ${percent}${exhausted} ${formatReset(bucket, now)}`;
}

type GroupLine = { name: string; session: string; weekly: string; extras: string[] };

const POOL_NAMES = new Map([["argon", "Argon"], ["gemini", "Gemini"], ["3p", "Claude/GPT"]]);

/** Canonical pool label only when every bucket id agrees on one pool; otherwise keep the server name. */
function canonicalPoolName(buckets: readonly QuotaBucket[]): string | undefined {
  const pools = new Set<string>();
  for (const bucket of buckets) {
    for (const token of String(bucket.id).toLowerCase().split(/[^a-z0-9]+/)) {
      if (POOL_NAMES.has(token)) pools.add(token);
    }
  }
  return pools.size === 1 ? POOL_NAMES.get([...pools][0]) : undefined;
}

function groupLines(group: QuotaGroup, now: number): GroupLine {
  const buckets: QuotaBucket[] = Array.isArray(group.buckets) ? group.buckets.filter(bucket => !!bucket && typeof bucket === "object") : [];
  const name = canonicalPoolName(buckets) ?? cleanText(group.name, cleanText(group.id, "Quota group"));
  const primary: Partial<Record<"session" | "weekly", QuotaBucket>> = {};
  const extras: string[] = [];
  for (const bucket of buckets) {
    const kind = bucketKind(bucket);
    if (kind === "other") {
      extras.push(bucketCell(bucket, kind, now));
      continue;
    }
    if (primary[kind]) {
      // A second bucket for the same window is rare; keep it visible rather than overwriting.
      extras.push(bucketCell(bucket, kind, now));
      continue;
    }
    primary[kind] = bucket;
  }
  return {
    name,
    session: primary.session ? bucketCell(primary.session, "session", now) : "5h --",
    weekly: primary.weekly ? bucketCell(primary.weekly, "weekly", now) : "Wk --",
    extras,
  };
}

function snapshotTag(snapshot: QuotaSnapshot, now: number): string {
  const age = formatAge(snapshot.fetchedAt, now);
  if (age === "?") return "snapshot age ?";
  return isStale(snapshot.fetchedAt, now) ? `snapshot STALE ${age}` : `snapshot ${age}`;
}

/** Local autocomplete preview: Argon's separate pool first, then the shared Claude/Opus balance. */
export function formatQuotaPreview(snapshot: QuotaSnapshot | undefined, now = Date.now()): string {
  if (!snapshot) return "quota unknown · run /ag-accounts";
  const cell = (bucket: QuotaBucket) => `${bucketKind(bucket) === "weekly" ? "Wk" : "5h"} ${formatPercent(bucket.remainingFraction).replace(/\.00%$/, "%")} ${formatReset(bucket, now)}`;
  const group = (value: QuotaGroup | undefined, label: string) => {
    const buckets = value?.buckets.filter(bucket => bucketKind(bucket) !== "other") ?? [];
    return `${label} ${buckets.length ? [...buckets].sort((a, b) => Number(bucketKind(a) === "weekly") - Number(bucketKind(b) === "weekly")).map(cell).join(" ") : "?"}`;
  };
  const argon = snapshot.groups.find(item => item.buckets.some(bucket => /argon/i.test(bucket.id)));
  const claude = snapshot.groups.find(item => item.buckets.some(bucket => /^(?:3p|claude|gpt)[-_:]/i.test(bucket.id)));
  const freshness = snapshot.error ? "cached/error" : formatAge(snapshot.fetchedAt, now) === "?" ? "cache age ?" : isStale(snapshot.fetchedAt, now) ? `stale ${formatAge(snapshot.fetchedAt, now)}` : "";
  return [freshness, argon ? group(argon, "Argon") : "", group(claude, "Claude/Opus")].filter(Boolean).join(" · ");
}

function headingFor(row: QuotaRow, index: number, digits: number, now: number): string {
  const marker = row.selected ? ">" : " ";
  const number = String(index + 1).padStart(digits, " ");
  const label = cleanText(row.label, "Unnamed account");
  const tags: string[] = [];
  if (row.disabled) tags.push(row.closedByGoogle ? "closed by Google (ToS)" : "disabled");
  const snapshot = row.quota;
  if (snapshot?.error !== undefined) tags.push(`fetch error: ${cleanText(snapshot.error, "unknown error")}`);
  if (!snapshot) tags.push("no snapshot");
  else tags.push(snapshotTag(snapshot, now));
  if (row.primeStatus !== undefined) tags.push(`prime ${cleanText(row.primeStatus, "?")}`);
  return `${marker} ${number}. ${label} · ${tags.join(" · ")}`;
}

function pad(text: string, width: number): string {
  const gap = width - visibleWidth(text);
  return gap > 0 ? text + " ".repeat(gap) : text;
}

function accountLines(row: QuotaRow, index: number, digits: number, width: number, now: number): string[] {
  const heading = headingFor(row, index, digits, now);
  const snapshot = row.quota;
  if (!snapshot) return [heading];
  const groups = (Array.isArray(snapshot.groups) ? snapshot.groups : []).filter(group => !!group && typeof group === "object");
  if (!groups.length) return [heading, `${GROUP_INDENT}no quota groups reported`];

  const lines = groups.map(group => groupLines(group, now));
  const nameWidth = Math.max(...lines.map(line => visibleWidth(line.name)));
  const sessionWidth = Math.max(...lines.map(line => visibleWidth(line.session)));
  const weekWidth = Math.max(...lines.map(line => visibleWidth(line.weekly)));
  const wide = visibleWidth(GROUP_INDENT) + nameWidth + 2 + sessionWidth + 2 + weekWidth <= width;
  const combined = visibleWidth(DETAIL_INDENT) + sessionWidth + 2 + weekWidth <= width;

  const out = [heading];
  for (const line of lines) {
    if (wide) {
      out.push(`${GROUP_INDENT}${pad(line.name, nameWidth)}  ${pad(line.session, sessionWidth)}  ${line.weekly}`);
    } else if (combined) {
      out.push(`${GROUP_INDENT}${line.name}`);
      out.push(`${DETAIL_INDENT}${pad(line.session, sessionWidth)}  ${line.weekly}`);
    } else {
      out.push(`${GROUP_INDENT}${line.name}`);
      out.push(`${DETAIL_INDENT}${line.session}`);
      out.push(`${DETAIL_INDENT}${line.weekly}`);
    }
    for (const extra of line.extras) out.push(`${DETAIL_INDENT}${extra}`);
  }
  return out;
}

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function takeWidth(text: string, limit: number): string {
  let taken = "";
  let used = 0;
  for (const { segment } of GRAPHEMES.segment(text)) {
    const segmentWidth = visibleWidth(segment);
    if (used + segmentWidth > limit) break;
    taken += segment;
    used += segmentWidth;
  }
  return taken;
}

/** Word-wrap, preserving indentation and long tokens. Never drops characters or adds ellipses. */
function wrapLine(line: string, width: number): string[] {
  if (line === "" || visibleWidth(line) <= width) return [line];
  const indent = /^ */.exec(line)?.[0] ?? "";
  const indentWidth = visibleWidth(indent);
  const limit = Math.max(1, width - indentWidth);
  const out: string[] = [];
  let current = indent;
  for (const word of line.slice(indent.length).split(/ +/).filter(Boolean)) {
    const candidate = current === indent ? current + word : `${current} ${word}`;
    if (visibleWidth(candidate) <= width) {
      current = candidate;
      continue;
    }
    if (current !== indent) {
      out.push(current);
      current = indent;
    }
    let rest = word;
    while (visibleWidth(rest) > limit) {
      // A single grapheme wider than the line is impossible at MIN_WIDTH, but never loop on it.
      const chunk = takeWidth(rest, limit) || [...GRAPHEMES.segment(rest)][0]?.segment || "";
      if (!chunk) break;
      out.push(indent + chunk);
      rest = rest.slice(chunk.length);
    }
    current = indent + rest;
  }
  if (current !== indent) out.push(current);
  return out.length ? out : [""];
}

function normalizeWidth(width: number | undefined): number {
  if (typeof width !== "number" || !Number.isFinite(width)) return DEFAULT_WIDTH;
  return Math.max(MIN_WIDTH, Math.floor(width));
}

/**
 * Render every account: heading, one row per model group, 5h and Wk columns.
 * Cells are terse on purpose (`5h 42.17% 4h12m`); callers own the legend explaining that
 * the trailing token is the reset countdown. Every returned line fits within `width`.
 */
export function formatQuotaRows(rows: readonly QuotaRow[], width = DEFAULT_WIDTH, now = Date.now()): string[] {
  const limit = normalizeWidth(width);
  const digits = String(Math.max(rows.length, 1)).length;
  const lines: string[] = [];
  rows.forEach((row, index) => {
    if (index > 0) lines.push("");
    lines.push(...accountLines(row, index, digits, limit, now));
  });
  return lines.flatMap(line => wrapLine(line, limit));
}
