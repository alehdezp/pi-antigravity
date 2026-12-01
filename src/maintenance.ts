import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readStoredCredential, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { registerBaseAntigravityProvider } from "./provider/index.ts";
import { AccountPool } from "./pool.ts";
import { isolatedProvider, primeAccounts } from "./priming.ts";
import { UsageStore, UsageStoreLockedError, Vault } from "./store.ts";

export type MaintenanceOptions = {
  agentDir?: string;
  dryRun?: boolean;
  allWindows?: boolean;
  signal?: AbortSignal;
  base?: ExtensionFactory;
  prime?: typeof primeAccounts;
};

/** Run only against the private pool; the root credential is checked for presence, never refreshed. */
export async function runMaintenance(options: MaintenanceOptions = {}) {
  const directory = resolve(options.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"));
  const store = new UsageStore(join(directory, "antigravity-accounts", "usage.db"));
  const allowed = async () =>
    readStoredCredential("antigravity", join(directory, "auth.json"))?.type === "oauth" && store.read().autoPrime;
  if (!(await allowed())) return { status: "skipped" as const, results: [] };
  const base = options.base ?? registerBaseAntigravityProvider;
  const provider = isolatedProvider(base);
  if (!provider.oauth?.refreshToken) throw new Error("Unsupported isolated provider.");
  const refresh = provider.oauth.refreshToken;
  const pool = new AccountPool(
    new Vault(join(directory, "antigravity-accounts", "vault.db")),
    (credential, signal) => refresh(credential, signal),
  );
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(240_000)])
    : AbortSignal.timeout(240_000);
  const results = await (options.prime ?? primeAccounts)(pool, store, base, {
    allowed,
    signal,
    windows: options.allWindows === true ? ["5h", "weekly"] : ["weekly"],
    dryRun: options.dryRun,
  });
  return { status: "completed" as const, results };
}

async function main(args: string[]): Promise<void> {
  let agentDir: string | undefined;
  let dryRun = false;
  let windowMode: "weekly" | "all" | undefined;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--weekly" || args[i] === "--all-windows") {
      if (windowMode) throw new Error("Invalid arguments");
      windowMode = args[i] === "--weekly" ? "weekly" : "all";
      continue;
    }
    if (args[i] === "--check" && !dryRun) {
      dryRun = true;
      continue;
    }
    if (args[i] === "--agent-dir" && agentDir === undefined && args[i + 1] && !args[i + 1]!.startsWith("--")) {
      agentDir = args[++i];
      continue;
    }
    throw new Error("Invalid arguments");
  }
  const allWindows = windowMode === "all";
  const label = allWindows ? "All-window maintenance" : "Weekly maintenance";
  const outcome = await runMaintenance({ agentDir, dryRun, allWindows });
  if (outcome.status === "skipped") console.log(`${label} skipped (login or automatic priming disabled).`);
  else {
    const counts = { started: 0, skipped: 0, failed: 0, unconfirmed: 0 };
    for (const result of outcome.results) counts[result.status]++;
    console.log(
      `${label} ${dryRun ? "check" : "completed"}: started=${counts.started} skipped=${counts.skipped} failed=${counts.failed} unconfirmed=${counts.unconfirmed}.`,
    );
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  const label =
    args.includes("--all-windows") && !args.includes("--weekly") ? "All-window maintenance" : "Weekly maintenance";
  main(args).catch((error) => {
    console.error(
      error instanceof UsageStoreLockedError
        ? `${label} failed: ${error.message} Nothing needs removing; the next run retries.`
        : `${label} failed.`,
    );
    process.exitCode = 1;
  });
}
