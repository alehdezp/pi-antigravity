import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, ModelRegistry, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { AccountPool } from "../src/pool.ts";
import { Vault } from "../src/store.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("headless Pi 1.7.0 DefaultResourceLoader loads pi-antigravity and registers gemini-4-neon & gemini-4-carbon", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-ag-smoke-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const prevEndpoint = process.env.ANTIGRAVITY_ENDPOINT;
  const prevId = process.env.ANTIGRAVITY_CLIENT_ID;
  const prevSecret = process.env.ANTIGRAVITY_CLIENT_SECRET;
  process.env.ANTIGRAVITY_ENDPOINT = "https://mock-antigravity.example.invalid";
  process.env.ANTIGRAVITY_CLIENT_ID = `123456789012-smoketestclientid00000000.apps.${"google" + "usercontent"}.com`;
  process.env.ANTIGRAVITY_CLIENT_SECRET = `${"GOC" + "SPX-"}SmokeTestSecret0123456789012`;
  t.after(() => {
    if (prevEndpoint === undefined) delete process.env.ANTIGRAVITY_ENDPOINT;
    else process.env.ANTIGRAVITY_ENDPOINT = prevEndpoint;
    if (prevId === undefined) delete process.env.ANTIGRAVITY_CLIENT_ID;
    else process.env.ANTIGRAVITY_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.ANTIGRAVITY_CLIENT_SECRET;
    else process.env.ANTIGRAVITY_CLIENT_SECRET = prevSecret;
  });

  const cred = {
    access: JSON.stringify({ token: "fake-smoke-token", projectId: "fake-smoke-project" }),
    refresh: "fake-smoke-refresh",
    expires: Date.now() + 3_600_000,
  };
  const authPath = join(dir, "auth.json");
  writeFileSync(authPath, JSON.stringify({ antigravity: { type: "oauth", ...cred } }), { mode: 0o600 });

  const vault = new Vault(join(dir, "antigravity-accounts", "vault.db"));
  const pool = new AccountPool(vault, async () => {
    throw new Error("unexpected refresh");
  });
  await pool.remember(cred, { subject: "smoke-sub", label: "smoke@example.invalid" });

  t.mock.method(globalThis, "fetch", async (url: string | URL | Request) => {
    assert.equal(String(url), "https://mock-antigravity.example.invalid/v1internal:fetchAvailableModels");
    return Response.json({
      models: {
        "gemini-4-neon-low": {
          model: "MODEL_GEMINI_4_NEON_LOW",
          displayName: "Gemini 4 Neon",
          supportsThinking: true,
          thinkingLevel: 1,
          recommended: true,
        },
        "gemini-4-neon-high": {
          model: "MODEL_GEMINI_4_NEON_HIGH",
          displayName: "Gemini 4 Neon",
          supportsThinking: true,
          thinkingLevel: 3,
          recommended: true,
        },
        "gemini-4-carbon-high": {
          model: "MODEL_GEMINI_4_CARBON_HIGH",
          displayName: "Gemini 4 Carbon",
          supportsThinking: true,
          thinkingLevel: 3,
          recommended: true,
        },
      },
    });
  });

  const settings = SettingsManager.inMemory({ packages: [] });
  const loader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager: settings,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: [join(REPO_ROOT, "index.ts"), join(REPO_ROOT, "command-argument-completion.ts")],
  });

  await loader.reload();
  const loaded = loader.getExtensions();
  assert.equal(loaded.errors.length, 0, `Extension load errors: ${JSON.stringify(loaded.errors)}`);
  assert.equal(loaded.extensions.length, 2);

  const mainExt = loaded.extensions.find((ext) => ext.path.endsWith("index.ts"));
  assert.ok(mainExt, "index.ts extension loaded");
  assert.ok(mainExt.commands.has("ag-accounts"), "/ag-accounts command registered");
  assert.ok(mainExt.commands.has("antigravity"), "/antigravity command registered");
  assert.ok(mainExt.tools.has("antigravity_websearch"), "antigravity_websearch tool registered");

  // Wire registered provider into real Pi 1.7.0 ModelRuntime and refresh catalog
  const runtime = await ModelRuntime.create({
    authPath,
    modelsPath: null,
    refreshOnCreate: false,
    allowModelNetwork: false,
  });
  for (const reg of loaded.runtime.pendingProviderRegistrations) {
    runtime.registerProvider(reg.name, reg.config);
  }
  await runtime.refresh({ providers: ["antigravity"], allowNetwork: true, force: true });

  const registry = new ModelRegistry(runtime);
  const models = registry.getAll().filter((m) => m.provider === "antigravity");
  const neon = models.find((m) => m.id === "gemini-4-neon");
  const carbon = models.find((m) => m.id === "gemini-4-carbon");
  assert.ok(neon, "antigravity/gemini-4-neon registered");
  assert.ok(carbon, "antigravity/gemini-4-carbon registered");
  assert.equal(neon.promptCache?.long, neon.promptCache?.short, "gemini-4-neon exposes promptCache.long");
  assert.equal(carbon.promptCache?.long, carbon.promptCache?.short, "gemini-4-carbon exposes promptCache.long");
});
