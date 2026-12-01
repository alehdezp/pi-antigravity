import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { formatAge, formatPercent, formatQuotaPreview, formatQuotaRows, formatReset, isStale, STALE_AFTER_MS } from "../src/quota-view.ts";
import type { QuotaBucket, QuotaGroup, QuotaRow, QuotaSnapshot } from "../src/quota-types.ts";

const NOW = Date.parse("2026-10-27T22:00:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Bucket ids without a pool token, so the group keeps its server name. */
function bucket(window: string, remainingFraction: number | undefined, resetAt?: number, timer: QuotaBucket["timer"] = "running"): QuotaBucket {
  return { id: `${window}-bucket`, window, remainingFraction, resetAt, timer };
}

/** Bucket with a realistic id such as "gemini-5h", "3p-weekly" or "argon-weekly". */
function pooled(id: string, window: string, remainingFraction: number, resetAt: number, timer: QuotaBucket["timer"] = "running"): QuotaBucket {
  return { id, window, remainingFraction, resetAt, timer };
}

function group(name: string, buckets: QuotaBucket[], id = name.toLowerCase().replace(/\s+/g, "-")): QuotaGroup {
  return { id, name, buckets };
}

function snapshot(groups: QuotaGroup[], fetchedAt = NOW - 30_000, error?: string): QuotaSnapshot {
  return error === undefined ? { fetchedAt, groups } : { fetchedAt, groups, error };
}

function account(label: string, overrides: Partial<QuotaRow> = {}): QuotaRow {
  return { accountId: `id-${label}`, label, selected: false, disabled: false, ...overrides };
}

function assertWidth(lines: readonly string[], width: number): void {
  for (const line of lines) {
    assert.ok(!line.includes("\n"), `line contains a newline: ${JSON.stringify(line)}`);
    assert.ok(visibleWidth(line) <= width, `line exceeds ${width} cells (${visibleWidth(line)}): ${JSON.stringify(line)}`);
  }
}

function sampleRows(): QuotaRow[] {
  return [
    account("alice@example.com", {
      selected: true,
      quota: snapshot([
        group("Gemini Models", [bucket("5h", 0.4217, NOW + 4 * HOUR + 12 * 60_000), bucket("weekly", 0.881, NOW + 2 * DAY + 3 * HOUR)]),
        group("Claude and GPT models", [bucket("5h", 0, NOW - 60_000), bucket("weekly", 0.9999, NOW + 12 * 60_000)]),
      ]),
    }),
    account("bob@example.com", {
      disabled: true,
      quota: snapshot([group("Gemini4Argon", [bucket("weekly", 1, undefined, "idle")])], NOW - 10 * 60_000, "quota request failed"),
    }),
    account("carol@example.com"),
  ];
}

test("wide layout keeps one row per group with 5h and Wk columns", () => {
  const lines = formatQuotaRows(sampleRows(), 120, NOW);
  assertWidth(lines, 120);
  assert.equal(lines[0], "> 1. alice@example.com · snapshot 30s ago");
  const text = lines.join("\n");
  assert.ok(lines.some(line => /Gemini Models +5h 42\.17% 4h12m +Wk 88\.10% 2d3h/.test(line)), text);
  assert.ok(lines.some(line => /Claude and GPT models +5h 0\.00% exhausted due +Wk 99\.99% 12m/.test(line)), text);
  assert.ok(lines.includes(""), "accounts are separated by a blank line");
  assert.ok(lines.some(line => line.includes("disabled · fetch error: quota request failed · snapshot STALE 10m ago")), text);
  assert.ok(lines.some(line => line.includes("Gemini4Argon") && line.includes("5h --") && line.includes("Wk 100.00% idle")), text);
  assert.ok(lines.some(line => line.includes("3. carol@example.com · no snapshot")), text);
  assert.ok(!text.includes("resets in"), "cells no longer spell out the reset verb");
});

test("the 80-column standard case stays one line per group", () => {
  const pair = (prefix: string): QuotaBucket[] => [
    pooled(`${prefix}-5h`, "5h", 0.4217, NOW + 4 * HOUR + 12 * 60_000),
    pooled(`${prefix}-weekly`, "weekly", 0.881, NOW + 2 * DAY + 3 * HOUR),
  ];
  const rows = [
    account("alice@example.com", {
      selected: true,
      quota: snapshot([group("Gemini Models", pair("gemini")), group("Claude and GPT models", pair("3p"))]),
    }),
    account("bob@example.com", {
      quota: snapshot([group("Gemini Models", pair("gemini")), group("Claude and GPT models", pair("3p"))]),
    }),
    account("carol@example.com", {
      quota: snapshot([
        group("Gemini4Argon", [pooled("argon-weekly", "weekly", 1, NOW + 6 * DAY + 23 * HOUR)]),
        group("Gemini Models", [pooled("gemini-5h", "5h", 0, NOW + HOUR), pooled("gemini-weekly", "weekly", 1, NOW + 6 * DAY + 23 * HOUR)]),
      ]),
    }),
  ];
  const lines = formatQuotaRows(rows, 80, NOW);
  const text = lines.join("\n");
  assertWidth(lines, 80);
  assert.equal(lines.length, 3 + 6 + 2, "three headings, six group rows, two blank separators");
  assert.deepEqual([lines[3], lines[7]], ["", ""]);
  const groupRows = lines.filter(line => /^ {2}(Gemini|Claude\/GPT|Argon)\s+5h /.test(line));
  assert.equal(groupRows.length, 6, text);
  assert.ok(groupRows.every(line => line.includes(" Wk ")), "every group row carries both columns");
  assert.ok(!lines.some(line => line.trim() === "Gemini"), "no group degrades to a name-only line");
  assert.ok(lines.some(line => line.includes("5h 0.00% exhausted 1h")), text);
  assert.ok(lines.some(line => line.includes("Wk 100.00% 6d23h")), text);
  assert.ok(!text.includes("Gemini Models") && !text.includes("Claude and GPT models"), "identified pools use canonical names");
});

test("a remaining fraction below 1 is never rounded up to 100.00%", () => {
  const text = formatQuotaRows([
    account("a@b.c", { quota: snapshot([group("Gemini Models", [bucket("5h", 0.9999, NOW + HOUR), bucket("weekly", 0.999999, NOW + HOUR)])]) }),
    account("d@e.f", { quota: snapshot([group("Gemini Models", [bucket("5h", 1, NOW + HOUR)])]) }),
  ], 120, NOW).join("\n");
  assert.ok(text.includes("5h 99.99% 1h"), text);
  assert.ok(text.includes("Wk 99.99% 1h"), text);
  assert.ok(text.includes("5h 100.00% 1h"), text);
});

test("narrow widths stack and wrap without dropping percentages or reset tokens", () => {
  for (const width of [80, 40]) {
    const lines = formatQuotaRows(sampleRows(), width, NOW);
    assertWidth(lines, width);
    const text = lines.join("\n");
    for (const token of ["42.17%", "4h12m", "88.10%", "2d3h", "99.99%", "exhausted due", "STALE", "quota request failed", "5h --", "Wk 100.00%"]) {
      assert.ok(text.includes(token), `width ${width} lost ${JSON.stringify(token)}:\n${text}`);
    }
    assert.ok(!text.includes("…"), "output must never truncate with an ellipsis");
  }
});

test("width 40 uses the stacked layout while 120 keeps group rows on one line", () => {
  const wide = formatQuotaRows(sampleRows(), 120, NOW);
  const narrow = formatQuotaRows(sampleRows(), 40, NOW);
  assert.ok(wide.some(line => /^ {2}Gemini Models {2}/.test(line)), wide.join("\n"));
  assert.ok(narrow.some(line => line === "  Gemini Models"), narrow.join("\n"));
  assert.ok(narrow.some(line => line === "    5h 42.17% 4h12m"), narrow.join("\n"));
});

test("missing buckets are --, unusable fractions are ?, zero is exhausted", () => {
  const rows = [
    account("a@b.c", {
      quota: snapshot([
        group("Gemini Models", [bucket("5h", 0, NOW + HOUR), bucket("weekly", undefined, NOW + HOUR)]),
        group("Claude and GPT models", [bucket("5h", Number.NaN, NOW + HOUR), bucket("weekly", 1.5, NOW + HOUR)]),
        group("Gemini4Argon", [bucket("weekly", 0.5, NOW + HOUR)]),
        group("Bare", []),
      ]),
    }),
  ];
  const text = formatQuotaRows(rows, 120, NOW).join("\n");
  assert.ok(text.includes("5h 0.00% exhausted 1h"), text);
  assert.ok(text.includes("Wk ? 1h"), text);
  assert.ok(text.includes("5h ? 1h"), text);
  assert.ok(text.includes("Wk 50.00% 1h"), text);
  assert.ok(/Bare +5h -- +Wk --/.test(text), "a group without buckets shows both columns as --");
  assert.ok(!/-- \S/.test(text), "an absent bucket never carries a countdown");
});

test("timer states: idle, unknown, due and running countdowns", () => {
  const rows = [
    account("a@b.c", {
      quota: snapshot([group("Gemini4Argon", [bucket("5h", 1, undefined, "idle"), bucket("weekly", 1, NOW + 3 * DAY, "unknown")])]),
    }),
    account("d@e.f", {
      quota: snapshot([group("Gemini Models", [bucket("5h", 0, NOW - 1), bucket("weekly", 0.2, NOW + 12 * 60_000)])]),
    }),
  ];
  const text = formatQuotaRows(rows, 120, NOW).join("\n");
  assert.ok(text.includes("5h 100.00% idle"), text);
  assert.ok(text.includes("Wk 100.00% unknown"), text);
  assert.ok(!text.includes("3d"), "an unknown timer must not produce a fabricated countdown");
  assert.ok(text.includes("0.00% exhausted due"), text);
  assert.ok(!text.includes("-1m") && !text.includes("resets in"), "past resets never render negative");
  assert.ok(text.includes("Wk 20.00% 12m"), text);
});

test("errors, disabled and snapshot-free accounts never read as zero quota", () => {
  const rows = [
    account("err@example.com", { quota: snapshot([], NOW - 1_000, "quota request failed") }),
    account("off@example.com", { disabled: true }),
  ];
  const lines = formatQuotaRows(rows, 100, NOW);
  const text = lines.join("\n");
  assert.ok(text.includes("fetch error: quota request failed"), text);
  assert.ok(text.includes("no quota groups reported"), text);
  assert.ok(text.includes("disabled · no snapshot"), text);
  assert.ok(!text.includes("0.00%"), text);
});

test("freshness is marked with age and flips to STALE after the 2 minute threshold", () => {
  const fresh = formatQuotaRows([account("a@b.c", { quota: snapshot([group("Gemini Models", [bucket("5h", 1, NOW + HOUR)])], NOW - 30_000) })], 100, NOW);
  const stale = formatQuotaRows([account("a@b.c", { quota: snapshot([group("Gemini Models", [bucket("5h", 1, NOW + HOUR)])], NOW - 5 * 60_000) })], 100, NOW);
  assert.ok(fresh[0].includes("snapshot 30s ago"), fresh[0]);
  assert.ok(!fresh[0].includes("STALE"), fresh[0]);
  assert.ok(stale[0].includes("snapshot STALE 5m ago"), stale[0]);
});

test("unicode labels stay within the width bound and survive wrapping intact", () => {
  const rows = [
    account("张伟@例子.com", {
      selected: true,
      quota: snapshot([group("双子座 模型", [bucket("5h", 0.5, NOW + HOUR), bucket("weekly", 0.25, NOW + DAY)])]),
    }),
    account("🔮quota@例え.jp", { quota: snapshot([group("Gemini Models", [bucket("weekly", 0.5, NOW + HOUR)])]) }),
  ];
  for (const width of [120, 60, 40]) {
    const lines = formatQuotaRows(rows, width, NOW);
    assertWidth(lines, width);
    const text = lines.join("\n");
    assert.ok(text.includes("张伟@例子.com"), text);
    assert.ok(text.includes("🔮quota@例え.jp"), text);
    assert.ok(text.includes("双子座 模型"), "unknown group names are preserved as written");
  }
});

test("control characters and ANSI escapes are stripped from labels and errors", () => {
  const rows = [
    account("\x1b[31mred\x1b[0m@example.com\x00\x07", {
      quota: snapshot([], NOW, "bad\x1b]8;;http://evil\x07link\x00"),
    }),
  ];
  const lines = formatQuotaRows(rows, 100, NOW);
  const text = lines.join("\n");
  assert.ok(text.includes("red@example.com"), text);
  assert.ok(text.includes("badlink"), text);
  assert.ok(!lines.some(line => /[\x00-\x1f\x7f-\x9f]/.test(line)), "no control characters may reach the terminal");
  assert.ok(!text.includes("[31m") && !text.includes("]8;;"), text);
});

test("long account labels and group names keep every character at narrow widths", () => {
  const email = "a.very.long.account.address.for.width@example.com";
  const name = "Gemini Models with an unusually long descriptive group name";
  const lines = formatQuotaRows([account(email, { quota: snapshot([group(name, [bucket("5h", 0.5, NOW + HOUR)])]) })], 40, NOW);
  assertWidth(lines, 40);
  const compact = lines.join("").replace(/\s+/g, "");
  assert.ok(compact.includes(email), lines.join("\n"));
  assert.ok(compact.includes(name.replace(/\s+/g, "")), lines.join("\n"));
  assert.ok(compact.includes("50.00%"), lines.join("\n"));
});

test("unknown or absent width falls back to a bounded default and empty input renders nothing", () => {
  const rows = sampleRows();
  for (const width of [undefined, Number.NaN, 0]) {
    assertWidth(formatQuotaRows(rows, width, NOW), 100);
  }
  assert.deepEqual(formatQuotaRows([], 100, NOW), []);
});

test("formatting is deterministic and does not mutate input", () => {
  const rows = sampleRows();
  const before = JSON.stringify(rows);
  const first = formatQuotaRows(rows, 80, NOW);
  const second = formatQuotaRows(rows, 80, NOW);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify(rows), before);
});

test("percentage, reset and age helpers keep their edge cases", () => {
  assert.equal(formatPercent(0.4217), "42.17%");
  assert.equal(formatPercent(0.425), "42.50%");
  assert.equal(formatPercent(0.9999), "99.99%");
  assert.equal(formatPercent(1), "100.00%");
  assert.equal(formatPercent(0), "0.00%");
  assert.equal(formatPercent(0.0001), "0.01%");
  assert.equal(formatPercent(0.00001), "<0.01%");
  for (const invalid of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -0.01, 1.01]) {
    assert.equal(formatPercent(invalid), "?", `fraction ${String(invalid)}`);
  }

  assert.equal(formatReset({ id: "5h", window: "5h", timer: "idle" }, NOW), "idle");
  assert.equal(formatReset({ id: "5h", window: "5h", timer: "unknown", resetAt: NOW + HOUR }, NOW), "unknown");
  assert.equal(formatReset({ id: "5h", window: "5h", timer: "running", resetAt: NOW }, NOW), "due");
  assert.equal(formatReset({ id: "5h", window: "5h", timer: "running", resetAt: NOW - 1 }, NOW), "due");
  assert.equal(formatReset({ id: "5h", window: "5h", timer: "running", resetAt: NOW + 30_000 }, NOW), "<1m");
  assert.equal(formatReset({ id: "5h", window: "5h", timer: "running", resetAt: NOW + 12 * 60_000 }, NOW), "12m");
  assert.equal(formatReset({ id: "5h", window: "5h", timer: "running", resetAt: NOW + HOUR }, NOW), "1h");
  assert.equal(formatReset({ id: "5h", window: "5h", timer: "running", resetAt: NOW + 4 * HOUR + 12 * 60_000 }, NOW), "4h12m");
  assert.equal(formatReset({ id: "5h", window: "5h", timer: "running", resetAt: NOW + 2 * DAY + 3 * HOUR }, NOW), "2d3h");
  assert.equal(formatReset({ id: "5h", window: "5h", timer: "running", resetAt: NOW + 2 * DAY }, NOW), "2d");
  assert.equal(formatReset({ id: "5h", window: "5h", timer: "running" }, NOW), "?");
  assert.equal(formatReset({ id: "5h", window: "5h", timer: "running", resetAt: Number.NaN }, NOW), "?");

  assert.equal(formatAge(NOW, NOW), "just now");
  assert.equal(formatAge(NOW - 30_000, NOW), "30s ago");
  assert.equal(formatAge(NOW - 10 * 60_000, NOW), "10m ago");
  assert.equal(formatAge(NOW - (2 * HOUR + 5 * 60_000), NOW), "2h 5m ago");
  assert.equal(formatAge(NOW + 1_000, NOW), "?");
  assert.equal(formatAge(undefined, NOW), "?");

  assert.equal(isStale(NOW - STALE_AFTER_MS, NOW), false);
  assert.equal(isStale(NOW - STALE_AFTER_MS - 1, NOW), true);
  assert.equal(isStale(NOW + 60_000, NOW), false);
  assert.equal(isStale(undefined, NOW), false);
});

test("windows are classified by window name or id tokens", () => {
  const rows = [
    account("a@b.c", {
      quota: snapshot([
        group("Gemini Models", [
          { id: "gemini-5h", window: "", remainingFraction: 0.5, resetAt: NOW + HOUR, timer: "running" },
          { id: "w", window: "Weekly", remainingFraction: 0.25, resetAt: NOW + HOUR, timer: "running" },
        ]),
        group("Gemini4Argon", [{ id: "daily", window: "daily", remainingFraction: 0.75, resetAt: NOW + HOUR, timer: "running" }]),
      ]),
    }),
  ];
  const lines = formatQuotaRows(rows, 120, NOW);
  const text = lines.join("\n");
  assert.ok(text.includes("5h 50.00% 1h"), text);
  assert.ok(text.includes("Wk 25.00% 1h"), text);
  assert.ok(lines.some(line => line.includes("daily 75.00% 1h")), "an unknown window keeps its own line");
  const gemini = lines.find(line => line.includes("Gemini"));
  assert.ok(gemini && gemini.includes("5h 50.00%") && !gemini.includes("--"), "classified buckets fill their columns");
});

test("group names compact only when bucket ids identify the pool", () => {
  const rows = [
    account("a@b.c", {
      quota: snapshot([
        group("Gemini Models", [pooled("gemini-5h", "5h", 0.42, NOW + HOUR), pooled("gemini-weekly", "weekly", 0.42, NOW + HOUR)]),
        group("Claude and GPT models", [pooled("3p-5h", "5h", 0.42, NOW + HOUR), pooled("3p-weekly", "weekly", 0.42, NOW + HOUR)]),
        group("Gemini4Argon Plan", [pooled("argon-weekly", "weekly", 1, NOW + HOUR)]),
        group("Gemini 3 Pro (preview)", [pooled("daily", "daily", 0.75, NOW + HOUR), pooled("quota-1", "5h", 0.5, NOW + HOUR)]),
        group("Ambiguous Pool", [pooled("gemini-3p-5h", "5h", 0.1, NOW + HOUR), pooled("gemini-3p-weekly", "weekly", 0.1, NOW + HOUR)]),
      ]),
    }),
  ];
  const lines = formatQuotaRows(rows, 200, NOW);
  const text = lines.join("\n");
  assertWidth(lines, 200);
  assert.ok(lines.some(line => /^ {2}Gemini\s+5h 42\.00% 1h/.test(line)), text);
  assert.ok(lines.some(line => /^ {2}Claude\/GPT\s+5h 42\.00% 1h/.test(line)), text);
  assert.ok(lines.some(line => /^ {2}Argon\s+5h --\s+Wk 100\.00% 1h/.test(line)), text);
  assert.ok(lines.some(line => /^ {2}Gemini 3 Pro \(preview\)\s+5h 50\.00% 1h/.test(line)), "a name containing a pool word is not enough");
  assert.ok(lines.some(line => /^ {2}Ambiguous Pool\s+5h 10\.00% 1h/.test(line)), "mixed pool ids keep the server name");
  assert.ok(!text.includes("Gemini Models") && !text.includes("Claude and GPT models") && !text.includes("Gemini4Argon Plan"), text);
});

test("every supported width bounds every line, including pathological content", () => {
  const nasty = [
    account(`${"x".repeat(70)}@example.com`, {
      quota: snapshot(
        [
          group("G".repeat(50), [
            bucket("5h", 0.123456, NOW + HOUR),
            { id: "daily", window: "daily allowance with a long window name", remainingFraction: 0.5, resetAt: NOW + HOUR, timer: "running" },
            { id: "weekly", window: "weekly", remainingFraction: 0, resetAt: NOW + DAY, timer: "running" },
          ]),
        ],
        NOW - 3 * 60_000,
      ),
    }),
  ];
  for (let width = 16; width <= 130; width += 1) {
    assertWidth(formatQuotaRows(sampleRows(), width, NOW), width);
    assertWidth(formatQuotaRows(nasty, width, NOW), width);
  }
  // Widths below the supported minimum clamp to 16 rather than emitting unusable output.
  for (const width of [1, 8, 15]) {
    assertWidth(formatQuotaRows(sampleRows(), width, NOW), 16);
    assertWidth(formatQuotaRows(nasty, width, NOW), 16);
  }
});

test("account previews put Argon before the shared Claude/Opus pool and five-hour before weekly", () => {
  const quota = snapshot([
    group("Claude and GPT models", [pooled("3p-weekly", "weekly", 0.88, NOW + 6 * DAY), pooled("3p-5h", "5h", 0.42, NOW + 4 * HOUR)]),
    group("Gemini Models", [pooled("gemini-5h", "5h", 0.9, NOW + HOUR)]),
    group("Gemini 4 Argon", [pooled("argon-weekly", "weekly", 0.25, NOW + 2 * DAY + 3 * HOUR)]),
  ]);
  const before = structuredClone(quota);
  assert.equal(formatQuotaPreview(quota, NOW), "Argon Wk 25% 2d3h · Claude/Opus 5h 42% 4h Wk 88% 6d");
  assert.deepEqual(quota, before, "preview formatting never reorders or mutates the snapshot");
});

test("account previews omit absent Argon, distinguish unknown/empty quota and retain reset semantics", () => {
  const quota = snapshot([group("Claude and GPT models", [
    pooled("3p-5h", "5h", 0, NOW - HOUR),
    pooled("3p-weekly", "weekly", 1, NOW + 7 * DAY, "idle"),
  ])]);
  assert.equal(formatQuotaPreview(quota, NOW), "Claude/Opus 5h 0% due Wk 100% idle");
  quota.groups[0]!.buckets[0]!.remainingFraction = undefined;
  quota.groups[0]!.buckets[1]!.timer = "unknown";
  assert.equal(formatQuotaPreview(quota, NOW), "Claude/Opus 5h ? due Wk 100% unknown");
  assert.equal(formatQuotaPreview(undefined, NOW), "quota unknown · run /ag-accounts");
  assert.equal(formatQuotaPreview(snapshot([]), NOW), "Claude/Opus ?");
});

test("account previews flag stale, failed and future caches and preserve tiny fractions", () => {
  const groups = [group("Claude and GPT models", [pooled("3p-5h", "5h", 0.999999, NOW + HOUR), pooled("3p-weekly", "weekly", 0.000001, NOW + DAY)])];
  assert.equal(formatQuotaPreview(snapshot(groups, NOW - 10 * 60_000), NOW), "stale 10m ago · Claude/Opus 5h 99.99% 1h Wk <0.01% 1d");
  assert.match(formatQuotaPreview(snapshot(groups, NOW, "fetch failed"), NOW), /^cached\/error ·/);
  assert.match(formatQuotaPreview(snapshot(groups, NOW + HOUR), NOW), /^cache age \? ·/);
});

test("formatQuotaRows distinguishes Google ToS-closed accounts from ordinary disabled accounts", () => {
  const rows: QuotaRow[] = [
    { accountId: "1", label: "a@example.invalid", selected: false, disabled: true },
    { accountId: "2", label: "b@example.invalid", selected: false, disabled: true, closedByGoogle: true },
  ];
  const out = formatQuotaRows(rows, 120, NOW).join("\n");
  assert.match(out, /1\. a@example\.invalid · disabled ·/);
  assert.match(out, /2\. b@example\.invalid · closed by Google \(ToS\) ·/);
});
