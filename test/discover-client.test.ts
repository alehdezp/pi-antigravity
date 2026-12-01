import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  clearDiscoveredClientCache,
  defaultClientCachePath,
  discoverClientConfig,
  resolveAgyBinaryPath,
} from "../src/discover-client.ts";

// Synthetic test tokens built dynamically so no real or scanner-flagged literals appear in source.
const FAKE_ID = `123456789012-abcdefghijklmnopqrstuvwx012345.apps.${"google" + "usercontent"}.com`;
const FAKE_SECRET = `${"GOC" + "SPX-"}AbCdEfGhIjKlMnOpQrStUvWxYz01`;
const FAKE_ENDPOINT = `https://test-${"cloudcode-pa"}.googleapis.com`;

test("Tier 1: environment overrides resolve immediately without touching disk or binary", () => {
  clearDiscoveredClientCache();
  const cfg = discoverClientConfig({
    env: {
      ANTIGRAVITY_CLIENT_ID: FAKE_ID,
      ANTIGRAVITY_CLIENT_SECRET: FAKE_SECRET,
      ANTIGRAVITY_ENDPOINT: `${FAKE_ENDPOINT}/`,
      ANTIGRAVITY_USER_AGENT: "antigravity/cli/9.9.9 (test)",
    },
    useCache: false,
  });

  assert.equal(cfg.source, "env");
  assert.equal(cfg.clientId, FAKE_ID);
  assert.equal(cfg.clientSecret, FAKE_SECRET);
  assert.equal(cfg.endpoint, FAKE_ENDPOINT);
  assert.equal(cfg.host, new URL(FAKE_ENDPOINT).host);
  assert.equal(cfg.userAgent, "antigravity/cli/9.9.9 (test)");
});

test("Tier 2 & Tier 3: streaming 4 MB-chunk scanner crosses chunk boundaries, caches 0600, and invalidates on binary change", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-ag-discover-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Build a >4.2 MB synthetic binary placing markers right across the 4 MB chunk boundary.
  const binPath = join(dir, "fake-agy");
  const chunkBoundary = 4 * 1024 * 1024;
  const buf = Buffer.alloc(chunkBoundary + 128 * 1024, 0x00);
  buf.write(FAKE_ID, chunkBoundary - 18, "latin1");
  buf.write(FAKE_SECRET, chunkBoundary + 512, "latin1");
  buf.write(FAKE_ENDPOINT, chunkBoundary + 1024, "latin1");
  writeFileSync(binPath, buf);

  // First call: scans binary and writes 0600 cache.
  const first = discoverClientConfig({
    env: {},
    agentDir: dir,
    agyPath: binPath,
    useCache: true,
    probeVersion: () => "1.9.0",
  });
  assert.equal(first.source, "binary");
  assert.equal(first.clientId, FAKE_ID);
  assert.equal(first.clientSecret, FAKE_SECRET);
  assert.equal(first.endpoint, FAKE_ENDPOINT);
  assert.match(first.userAgent, /^antigravity\/cli\/1\.9\.0 /);

  const cacheFile = defaultClientCachePath({}, dir);
  const cacheStat = statSync(cacheFile);
  assert.equal(cacheStat.mode & 0o777, 0o600, "client-config.json must be owner-read/write only (0600)");

  // Second call: hits 0600 cache (<1ms steady state).
  const second = discoverClientConfig({
    env: {},
    agentDir: dir,
    agyPath: binPath,
    useCache: true,
    probeVersion: () => {
      throw new Error("cache hit must not re-probe binary");
    },
  });
  assert.equal(second.source, "cache");
  assert.equal(second.clientId, FAKE_ID);
  assert.equal(second.clientSecret, FAKE_SECRET);
  assert.equal(second.endpoint, FAKE_ENDPOINT);

  // Touch binary mtime: cache must automatically invalidate and re-scan.
  const future = new Date(Date.now() + 10_000);
  utimesSync(binPath, future, future);
  const third = discoverClientConfig({
    env: {},
    agentDir: dir,
    agyPath: binPath,
    useCache: true,
    probeVersion: () => "1.10.0",
  });
  assert.equal(third.source, "binary");
  assert.match(third.userAgent, /^antigravity\/cli\/1\.10\.0 /);
});

test("fails cleanly with actionable setup message when no env or agy binary exists", (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-ag-missing-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  assert.throws(
    () =>
      discoverClientConfig({
        env: { HOME: dir, PATH: "" },
        agentDir: dir,
        agyPath: join(dir, "nonexistent-agy"),
        useCache: false,
      }),
    /Install the official Antigravity CLI/,
  );
});

test("live local agy binary discovery succeeds without printing secret values", (t) => {
  const localAgy = resolveAgyBinaryPath();
  if (!localAgy) {
    t.skip("No local agy binary installed in this environment");
    return;
  }

  const tempAgentDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-ag-live-discover-")));
  t.after(() => rmSync(tempAgentDir, { recursive: true, force: true }));

  const cfg = discoverClientConfig({
    env: {},
    agentDir: tempAgentDir,
    agyPath: localAgy,
    useCache: true,
  });

  // Strictly assert booleans & structural properties — NEVER print or log extracted secret values!
  assert.equal(Boolean(cfg.clientId && cfg.clientSecret && cfg.endpoint && cfg.userAgent), true);
  assert.equal(cfg.source, "binary");
  assert.equal(cfg.endpoint.startsWith("https://"), true);
  assert.equal(cfg.userAgent.startsWith("antigravity/"), true);

  // Verify steady-state Tier 2 cache hit on the second call.
  const cached = discoverClientConfig({
    env: {},
    agentDir: tempAgentDir,
    agyPath: localAgy,
    useCache: true,
  });
  assert.equal(cached.source, "cache");
  assert.equal(cached.clientId === cfg.clientId && cached.clientSecret === cfg.clientSecret, true);
});
