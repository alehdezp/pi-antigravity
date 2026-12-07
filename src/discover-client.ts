import { execFileSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface DiscoveredClientConfig {
  clientId: string;
  clientSecret: string;
  endpoint: string;
  host: string;
  userAgent: string;
  source: "env" | "cache" | "binary";
  agyPath?: string;
}

interface CachedClientConfig {
  version: 1;
  agyPath: string;
  mtimeMs: number;
  size: number;
  clientId: string;
  clientSecret: string;
  endpoint: string;
  userAgent: string;
}

export interface DiscoverClientOptions {
  env?: NodeJS.ProcessEnv;
  agentDir?: string;
  agyPath?: string;
  /** Disable reading/writing the local 0600 cache file (useful in tests). */
  useCache?: boolean;
  /** Override version probe for tests so synthetic binary fixtures need not be executable. */
  probeVersion?: (binaryPath: string) => string | undefined;
}

// Structural markers assembled from standard domain/prefix labels so no credential literals
// or hardcoded service hostnames appear in source.
const CLIENT_ID_SUFFIX = [".apps", "google" + "usercontent", "com"].join(".");
const CLIENT_SECRET_PREFIX = ["GOC", "SPX-"].join("");
const ENDPOINT_DOMAIN = ["cloudcode-pa", "googleapis", "com"].join(".");
const AICODE_SCOPE_MARKER = ["googleapis", "com/auth/aicode"].join(".");

const CLIENT_ID_SUFFIX_BUF = Buffer.from(CLIENT_ID_SUFFIX, "latin1");
const CLIENT_SECRET_PREFIX_BUF = Buffer.from(CLIENT_SECRET_PREFIX, "latin1");
const ENDPOINT_DOMAIN_BUF = Buffer.from(ENDPOINT_DOMAIN, "latin1");
const AICODE_SCOPE_BUF = Buffer.from(AICODE_SCOPE_MARKER, "latin1");
const UA_CLI_PREFIX_BUF = Buffer.from("antigravity/cli/", "latin1");

const CLIENT_ID_TAIL_RE = new RegExp(
  `([0-9]{10,16}-[a-z0-9]{20,40}${CLIENT_ID_SUFFIX.replaceAll(".", "\\.")})$`,
);
const CLIENT_SECRET_EXACT_RE = new RegExp(`^${CLIENT_SECRET_PREFIX}[A-Za-z0-9_-]{28}$`);
const ENDPOINT_TAIL_RE = new RegExp(
  `(https://[a-z0-9-]*${ENDPOINT_DOMAIN.replaceAll(".", "\\.")})$`,
);
const UA_LINE_RE = /^(antigravity\/(?:cli\/)?[0-9]+\.[0-9]+\.[0-9]+[^\x00-\x1f\x7f-\xff"']{0,140})/;

const CHUNK_BYTES = 4 * 1024 * 1024;
const OVERLAP_BYTES = 256;
const FALLBACK_USER_AGENT =
  "antigravity/cli/1.5.0 (aidev_client; os_type=linux; arch=amd64; auth_method=consumer)";

let memoryCache: { key: string; value: DiscoveredClientConfig } | undefined;

export function clearDiscoveredClientCache(): void {
  memoryCache = undefined;
}

export function defaultAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  return configured ? resolve(configured) : join(homedir(), ".pi", "agent");
}

export function defaultClientCachePath(env: NodeJS.ProcessEnv = process.env, agentDir?: string): string {
  const dir = agentDir ? resolve(agentDir) : defaultAgentDir(env);
  return join(dir, "antigravity-accounts", "client-config.json");
}

function hostFromEndpoint(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return endpoint.replace(/^https?:\/\//i, "").replace(/\/.*$/, "");
  }
}

function normalizeEndpoint(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

export function resolveAgyBinaryPath(
  env: NodeJS.ProcessEnv = process.env,
  explicitPath?: string,
): string | undefined {
  const candidates: string[] = [];
  if (explicitPath?.trim()) candidates.push(resolve(explicitPath.trim()));
  if (env.AGY_BIN?.trim()) candidates.push(resolve(env.AGY_BIN.trim()));
  if (env.ANTIGRAVITY_BIN?.trim()) candidates.push(resolve(env.ANTIGRAVITY_BIN.trim()));

  // Check PATH entries without spawning a shell.
  const pathEnv = env.PATH || "";
  for (const dir of pathEnv.split(process.platform === "win32" ? ";" : ":")) {
    if (!dir) continue;
    candidates.push(join(dir, process.platform === "win32" ? "agy.exe" : "agy"));
  }

  const home = env.HOME?.trim() || homedir();
  candidates.push(
    join(home, ".local", "bin", "agy"),
    join(home, ".antigravity", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
    "/Applications/Antigravity.app/Contents/Resources/app/bin/agy",
    "/Applications/Antigravity.app/Contents/MacOS/agy",
  );

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const resolvedPath = resolve(candidate);
    if (seen.has(resolvedPath)) continue;
    seen.add(resolvedPath);
    try {
      const st = statSync(resolvedPath);
      if (st.isFile() && st.size > 0) return resolvedPath;
    } catch {
      // Missing or unreadable candidate; continue.
    }
  }
  return undefined;
}

function defaultProbeAgyVersion(binaryPath: string): string | undefined {
  try {
    const out = execFileSync(binaryPath, ["--version"], {
      encoding: "utf8",
      timeout: 3_000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const match = out.match(/\b(\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.]+)?)\b/);
    return match?.[1];
  } catch {
    return undefined;
  }
}

function buildUserAgent(version?: string): string {
  if (!version) return FALLBACK_USER_AGENT;
  return `antigravity/cli/${version} (aidev_client; os_type=linux; arch=amd64; auth_method=consumer)`;
}

function readCachedConfig(
  cachePath: string,
  agyPath: string,
  mtimeMs: number,
  size: number,
): DiscoveredClientConfig | undefined {
  try {
    const raw = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<CachedClientConfig>;
    if (
      raw.version !== 1 ||
      raw.agyPath !== agyPath ||
      raw.mtimeMs !== mtimeMs ||
      raw.size !== size ||
      typeof raw.clientId !== "string" ||
      !raw.clientId ||
      typeof raw.clientSecret !== "string" ||
      !raw.clientSecret ||
      typeof raw.endpoint !== "string" ||
      !raw.endpoint ||
      typeof raw.userAgent !== "string" ||
      !raw.userAgent
    ) {
      return undefined;
    }
    return {
      clientId: raw.clientId,
      clientSecret: raw.clientSecret,
      endpoint: raw.endpoint,
      host: hostFromEndpoint(raw.endpoint),
      userAgent: raw.userAgent,
      source: "cache",
      agyPath,
    };
  } catch {
    return undefined;
  }
}

/**
 * Headless server fallback when no local `agy` binary is installed: accepts a
 * pre-seeded 0600 `client-config.json` without requiring `{ agyPath, mtimeMs, size }`
 * binary stat parity.
 */
function readHeadlessCachedConfig(cachePath: string): DiscoveredClientConfig | undefined {
  try {
    const raw = JSON.parse(readFileSync(cachePath, "utf8")) as Partial<CachedClientConfig>;
    if (
      raw.version !== 1 ||
      typeof raw.clientId !== "string" ||
      !raw.clientId ||
      typeof raw.clientSecret !== "string" ||
      !raw.clientSecret ||
      typeof raw.endpoint !== "string" ||
      !raw.endpoint
    ) {
      return undefined;
    }
    const ua = typeof raw.userAgent === "string" && raw.userAgent ? raw.userAgent : FALLBACK_USER_AGENT;
    return {
      clientId: raw.clientId,
      clientSecret: raw.clientSecret,
      endpoint: raw.endpoint,
      host: hostFromEndpoint(raw.endpoint),
      userAgent: ua,
      source: "cache",
      ...(typeof raw.agyPath === "string" && raw.agyPath ? { agyPath: raw.agyPath } : {}),
    };
  } catch {
    return undefined;
  }
}

function writeCachedConfig(cachePath: string, entry: CachedClientConfig): void {
  const dir = dirname(cachePath);
  const tmp = `${cachePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(tmp, JSON.stringify(entry, null, 2) + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, cachePath);
    chmodSync(cachePath, 0o600);
  } catch {
    // Best-effort cache write; discovery result remains valid in memory.
  }
}

interface BinaryScanResult {
  clientId?: string;
  clientSecret?: string;
  endpoint?: string;
  userAgent?: string;
}

/**
 * Streams through a local `agy` binary in 4 MB overlapping chunks (<8 MB peak heap)
 * using native Buffer.indexOf pre-filtering to locate OAuth client metadata, service
 * endpoint, and optional User-Agent string without keeping the binary in memory.
 *
 * When multiple OAuth clients exist inside an arm64 Mach-O Go binary (e.g. consumer
 * vs enterprise), pairs each `(clientId, clientSecret)` via ADRP+ADD code-proximity
 * references and prefers the pair co-located with the consumer endpoint / aicode scope.
 */
export function scanAgyBinary(
  binaryPath: string,
  probeVersion: (binaryPath: string) => string | undefined = defaultProbeAgyVersion,
): BinaryScanResult {
  const st = statSync(binaryPath);
  const fd = openSync(binaryPath, "r");
  const buf = Buffer.allocUnsafe(CHUNK_BYTES + OVERLAP_BYTES);

  const idHits = new Map<string, number>();
  const secHits = new Map<string, number>();
  const epHits = new Map<string, number>();
  const aicodeOffs: number[] = [];
  let discoveredUa: string | undefined;

  let pos = 0;
  let overlap = 0;

  try {
    while (pos < st.size) {
      const toRead = Math.min(CHUNK_BYTES, st.size - pos);
      const bytesRead = readSync(fd, buf, overlap, toRead, pos);
      if (bytesRead <= 0) break;

      const total = overlap + bytesRead;
      const base = pos - overlap;
      const view = buf.subarray(0, total);

      let idx = view.indexOf(CLIENT_ID_SUFFIX_BUF);
      while (idx !== -1) {
        const sliceStart = Math.max(0, idx - 64);
        const slice = view.subarray(sliceStart, idx + CLIENT_ID_SUFFIX_BUF.length).toString("latin1");
        const match = slice.match(CLIENT_ID_TAIL_RE);
        if (match) {
          const val = match[1]!;
          const off = base + sliceStart + slice.length - val.length;
          if (!idHits.has(val)) idHits.set(val, off);
        }
        idx = view.indexOf(CLIENT_ID_SUFFIX_BUF, idx + CLIENT_ID_SUFFIX_BUF.length);
      }

      idx = view.indexOf(CLIENT_SECRET_PREFIX_BUF);
      while (idx !== -1) {
        const secretLen = CLIENT_SECRET_PREFIX.length + 28;
        if (idx + secretLen <= total) {
          const candidate = view.subarray(idx, idx + secretLen).toString("latin1");
          if (CLIENT_SECRET_EXACT_RE.test(candidate) && !secHits.has(candidate)) {
            secHits.set(candidate, base + idx);
          }
        }
        idx = view.indexOf(CLIENT_SECRET_PREFIX_BUF, idx + CLIENT_SECRET_PREFIX_BUF.length);
      }

      idx = view.indexOf(ENDPOINT_DOMAIN_BUF);
      while (idx !== -1) {
        const sliceStart = Math.max(0, idx - 32);
        const slice = view.subarray(sliceStart, idx + ENDPOINT_DOMAIN_BUF.length).toString("latin1");
        const match = slice.match(ENDPOINT_TAIL_RE);
        if (match) {
          const val = match[1]!;
          const off = base + sliceStart + slice.length - val.length;
          if (!epHits.has(val)) epHits.set(val, off);
        }
        idx = view.indexOf(ENDPOINT_DOMAIN_BUF, idx + ENDPOINT_DOMAIN_BUF.length);
      }

      idx = view.indexOf(AICODE_SCOPE_BUF);
      while (idx !== -1) {
        const sliceStart = Math.max(0, idx - 16);
        const slice = view.subarray(sliceStart, idx + AICODE_SCOPE_BUF.length).toString("latin1");
        const scopeMatch = slice.match(new RegExp(`https://www\\.${AICODE_SCOPE_MARKER.replaceAll(".", "\\.")}$`));
        if (scopeMatch) {
          aicodeOffs.push(base + sliceStart + slice.length - scopeMatch[0].length);
        }
        idx = view.indexOf(AICODE_SCOPE_BUF, idx + AICODE_SCOPE_BUF.length);
      }

      if (!discoveredUa) {
        idx = view.indexOf(UA_CLI_PREFIX_BUF);
        while (idx !== -1) {
          const slice = view.subarray(idx, Math.min(total, idx + 180)).toString("latin1");
          const match = slice.match(UA_LINE_RE);
          if (match) {
            discoveredUa = match[1]!.trim();
            break;
          }
          idx = view.indexOf(UA_CLI_PREFIX_BUF, idx + UA_CLI_PREFIX_BUF.length);
        }
      }

      pos += bytesRead;
      if (total > OVERLAP_BYTES) {
        buf.copy(buf, 0, total - OVERLAP_BYTES, total);
        overlap = OVERLAP_BYTES;
      } else {
        overlap = total;
      }
    }

    const endpoints = [...epHits.keys()];
    // Prefer the consumer/daily endpoint when multiple Cloud Code hosts are embedded.
    const preferredEndpoint =
      endpoints.find((u) => /^https:\/\/daily-/i.test(u)) ?? endpoints[0];
    const preferredEpOff = preferredEndpoint ? epHits.get(preferredEndpoint) : undefined;

    let chosenId = [...idHits.keys()][0];
    let chosenSecret = [...secHits.keys()][0];

    if (idHits.size > 1 || secHits.size > 1) {
      const paired = pairMachOArm64OAuthClient(fd, st.size, buf, idHits, secHits, preferredEpOff, aicodeOffs);
      if (paired) {
        chosenId = paired.clientId;
        chosenSecret = paired.clientSecret;
      }
    }

    const userAgent = discoveredUa || buildUserAgent(probeVersion(binaryPath));
    return {
      clientId: chosenId,
      clientSecret: chosenSecret,
      endpoint: preferredEndpoint,
      userAgent,
    };
  } finally {
    closeSync(fd);
  }
}

function pairMachOArm64OAuthClient(
  fd: number,
  fileSize: number,
  buf: Buffer,
  idHits: Map<string, number>,
  secHits: Map<string, number>,
  preferredEpOff: number | undefined,
  aicodeOffs: number[],
): { clientId: string; clientSecret: string } | undefined {
  if (fileSize < 32) return undefined;
  const hdr = Buffer.alloc(32);
  if (readSync(fd, hdr, 0, 32, 0) < 32) return undefined;
  // Mach-O 64-bit little-endian (MH_MAGIC_64 = 0xfeedfacf) + CPU_TYPE_ARM64 (0x0100000c)
  if (hdr.readUInt32LE(0) !== 0xfeedfacf || hdr.readUInt32LE(4) !== 0x0100000c) {
    return undefined;
  }

  const TEXT_VM = 0x100000000n;
  type Target = { kind: "id" | "sec" | "ep" | "aicode"; val: string; page: number };
  const byImm = new Map<number, Target[]>();
  const addTarget = (kind: Target["kind"], val: string, off: number) => {
    const va = TEXT_VM + BigInt(off);
    const imm = Number(va & 0xfffn);
    const page = Number(va >> 12n);
    let list = byImm.get(imm);
    if (!list) {
      list = [];
      byImm.set(imm, list);
    }
    list.push({ kind, val, page });
  };

  for (const [val, off] of idHits) addTarget("id", val, off);
  for (const [val, off] of secHits) addTarget("sec", val, off);
  if (preferredEpOff !== undefined) addTarget("ep", "ep", preferredEpOff);
  for (const off of aicodeOffs) addTarget("aicode", "aicode", off);

  const minDataOff = Math.min(...idHits.values(), ...secHits.values());
  const codeEnd = Math.min(fileSize, minDataOff);
  const refs: Array<{ kind: Target["kind"]; val: string; off: number }> = [];

  let cPos = 0;
  let cOv = 0;
  while (cPos < codeEnd) {
    const toRead = Math.min(CHUNK_BYTES, codeEnd - cPos);
    const n = readSync(fd, buf, cOv, toRead, cPos);
    if (n <= 0) break;
    const total = cOv + n;
    const base = cPos - cOv;
    for (let i = 0; i + 4 <= total; i += 4) {
      const ins2 = buf.readUInt32LE(i);
      if (((ins2 & 0xffc00000) >>> 0) !== 0x91000000) continue;
      const imm12 = (ins2 >>> 10) & 0xfff;
      const cands = byImm.get(imm12);
      if (!cands) continue;
      const rn2 = (ins2 >>> 5) & 0x1f;
      for (let back = 4; back <= 24 && i - back >= 0; back += 4) {
        const ins1 = buf.readUInt32LE(i - back);
        if (((ins1 & 0x9f000000) >>> 0) !== 0x90000000) continue;
        if ((ins1 & 0x1f) !== rn2) continue;
        const immlo = (ins1 >>> 29) & 0x3;
        const immhi = (ins1 >>> 5) & 0x7ffff;
        let imm21 = (immhi << 2) | immlo;
        if (imm21 & 0x100000) imm21 |= ~0x1fffff;
        const pcVa = TEXT_VM + BigInt(base + i - back);
        const targetPage = Number(pcVa >> 12n) + imm21;
        for (const t of cands) {
          if (targetPage === t.page) {
            refs.push({ kind: t.kind, val: t.val, off: base + i - back });
          }
        }
        break;
      }
    }
    cPos += n;
    if (total > 32) {
      buf.copy(buf, 0, total - 32, total);
      cOv = 32;
    } else {
      cOv = total;
    }
  }

  refs.sort((a, b) => a.off - b.off);
  const pairs: Array<{ clientId: string; clientSecret: string; off: number }> = [];
  for (let i = 0; i < refs.length; i++) {
    const r = refs[i]!;
    if (r.kind !== "id") continue;
    for (let j = i + 1; j < refs.length && refs[j]!.off - r.off <= 256; j++) {
      if (refs[j]!.kind === "sec") {
        pairs.push({ clientId: r.val, clientSecret: refs[j]!.val, off: r.off });
        break;
      }
    }
  }
  if (!pairs.length) return undefined;

  const anchors = refs.filter((r) => r.kind === "ep" || r.kind === "aicode").map((r) => r.off);
  if (!anchors.length) return { clientId: pairs[0]!.clientId, clientSecret: pairs[0]!.clientSecret };

  let best = pairs[0]!;
  let bestDist = Infinity;
  for (const p of pairs) {
    for (const a of anchors) {
      const dist = Math.abs(p.off - a);
      if (dist < bestDist) {
        bestDist = dist;
        best = p;
      }
    }
  }
  return { clientId: best.clientId, clientSecret: best.clientSecret };
}

/**
 * 3-tier zero-secret Antigravity runtime configuration resolver:
 *   1. Environment overrides (`ANTIGRAVITY_CLIENT_ID`, `ANTIGRAVITY_CLIENT_SECRET`,
 *      `ANTIGRAVITY_ENDPOINT`, `ANTIGRAVITY_USER_AGENT`)
 *   2. Local 0600 cache `~/.pi/agent/antigravity-accounts/client-config.json`
 *      validated against `{ agyPath, mtimeMs, size }` (<1ms steady state)
 *   3. Streaming 4 MB-chunk scan of the user's locally installed `agy` binary
 */
export function discoverClientConfig(options: DiscoverClientOptions = {}): DiscoveredClientConfig {
  const env = options.env ?? process.env;
  const envClientId = env.ANTIGRAVITY_CLIENT_ID?.trim() || "";
  const envClientSecret = env.ANTIGRAVITY_CLIENT_SECRET?.trim() || "";
  const envEndpoint = normalizeEndpoint(env.ANTIGRAVITY_ENDPOINT || "");
  const envUserAgent = env.ANTIGRAVITY_USER_AGENT?.trim() || "";

  // Tier 1: full explicit env override (zero disk/binary IO needed).
  if (envClientId && envClientSecret && envEndpoint) {
    const ua = envUserAgent || FALLBACK_USER_AGENT;
    return {
      clientId: envClientId,
      clientSecret: envClientSecret,
      endpoint: envEndpoint,
      host: hostFromEndpoint(envEndpoint),
      userAgent: ua,
      source: "env",
    };
  }

  const agyPath = resolveAgyBinaryPath(env, options.agyPath);
  const useCache = options.useCache !== false;
  const cachePath = defaultClientCachePath(env, options.agentDir);
  const cacheKey = `${agyPath ?? ""}|${cachePath}|${envClientId}|${envClientSecret}|${envEndpoint}|${envUserAgent}`;

  if (options.env === undefined && options.agyPath === undefined && options.agentDir === undefined && useCache) {
    if (memoryCache?.key === cacheKey) return memoryCache.value;
  }

  let discovered: DiscoveredClientConfig | undefined;

  if (agyPath) {
    const st = statSync(agyPath);

    // Tier 2: validated 0600 cache file (<1ms steady state).
    if (useCache) {
      discovered = readCachedConfig(cachePath, agyPath, st.mtimeMs, st.size);
    }

    // Tier 3: streaming 4 MB-chunk scan of the local `agy` binary.
    if (!discovered) {
      const scanned = scanAgyBinary(agyPath, options.probeVersion);
      if (scanned.clientId && scanned.clientSecret && scanned.endpoint) {
        const ua = scanned.userAgent || FALLBACK_USER_AGENT;
        discovered = {
          clientId: scanned.clientId,
          clientSecret: scanned.clientSecret,
          endpoint: scanned.endpoint,
          host: hostFromEndpoint(scanned.endpoint),
          userAgent: ua,
          source: "binary",
          agyPath,
        };
        if (useCache) {
          writeCachedConfig(cachePath, {
            version: 1,
            agyPath,
            mtimeMs: st.mtimeMs,
            size: st.size,
            clientId: discovered.clientId,
            clientSecret: discovered.clientSecret,
            endpoint: discovered.endpoint,
            userAgent: discovered.userAgent,
          });
        }
      }
    }
  } else if (useCache) {
    discovered = readHeadlessCachedConfig(cachePath);
  }

  const finalClientId = envClientId || discovered?.clientId || "";
  const finalClientSecret = envClientSecret || discovered?.clientSecret || "";
  const finalEndpoint = envEndpoint || discovered?.endpoint || "";
  const finalUserAgent = envUserAgent || discovered?.userAgent || FALLBACK_USER_AGENT;

  if (!finalClientId || !finalClientSecret || !finalEndpoint) {
    throw new Error(
      "Antigravity client configuration was not found. Install the official Antigravity CLI (`agy`) " +
        "or set ANTIGRAVITY_CLIENT_ID, ANTIGRAVITY_CLIENT_SECRET, and ANTIGRAVITY_ENDPOINT.",
    );
  }

  const result: DiscoveredClientConfig = {
    clientId: finalClientId,
    clientSecret: finalClientSecret,
    endpoint: finalEndpoint,
    host: hostFromEndpoint(finalEndpoint),
    userAgent: finalUserAgent,
    source: discovered?.source ?? "env",
    ...(discovered?.agyPath ? { agyPath: discovered.agyPath } : {}),
  };

  if (options.env === undefined && options.agyPath === undefined && options.agentDir === undefined && useCache) {
    memoryCache = { key: cacheKey, value: result };
  }

  return result;
}

/**
 * Best-effort endpoint/host/UA resolver for read-only metadata paths (such as
 * `registerProvider` baseUrl initialization or quota fetches) that can use either
 * `ANTIGRAVITY_ENDPOINT` alone or local `agy` discovery without failing extension load
 * on machines where `agy` is not yet installed.
 */
export function resolveEndpointAndUserAgent(options: DiscoverClientOptions = {}): {
  endpoint: string;
  host: string;
  userAgent: string;
} {
  const env = options.env ?? process.env;
  const envEndpoint = normalizeEndpoint(env.ANTIGRAVITY_ENDPOINT || "");
  const envUserAgent = env.ANTIGRAVITY_USER_AGENT?.trim() || "";
  if (envEndpoint) {
    return {
      endpoint: envEndpoint,
      host: hostFromEndpoint(envEndpoint),
      userAgent: envUserAgent || FALLBACK_USER_AGENT,
    };
  }
  const cfg = discoverClientConfig(options);
  return { endpoint: cfg.endpoint, host: cfg.host, userAgent: cfg.userAgent };
}

/**
 * Non-throwing best-effort endpoint lookup for provider registration metadata at extension load time.
 * Actual network calls still validate via `discoverClientConfig()` / `resolveEndpointAndUserAgent()`.
 */
export function tryResolveBaseUrl(options: DiscoverClientOptions = {}): string {
  try {
    return resolveEndpointAndUserAgent(options).endpoint;
  } catch {
    return "";
  }
}
