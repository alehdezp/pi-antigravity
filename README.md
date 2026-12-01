# pi-antigravity

First-party, zero-secret Antigravity provider, multi-account OAuth pool, quota dashboard, wire hygiene, and idle-window clock priming for [Pi Coding Agent](https://github.com/earendil-works/pi-coding-agent).

**Account risk notice:** This is an unofficial integration. Google restricts third-party access in its Antigravity FAQ. Using this package is at your own discretion; it does not bundle or ship any Google OAuth client secrets or service hostnames.

## Zero-Secret Runtime Discovery (`src/discover-client.ts`)

This repository contains **zero** hardcoded Google OAuth client IDs, client secrets, or service hostnames. Runtime configuration resolves in 3 tiers:

1. **Environment variables:** `ANTIGRAVITY_CLIENT_ID`, `ANTIGRAVITY_CLIENT_SECRET`, `ANTIGRAVITY_ENDPOINT`, and optional `ANTIGRAVITY_USER_AGENT`.
2. **Local `0600` cache:** `~/.pi/agent/antigravity-accounts/client-config.json`, validated against `{ agyPath, mtimeMs, size }` (`<1ms` steady state).
3. **Local `agy` binary discovery:** One-time streaming 4 MB-chunk scan of your locally installed official `agy` CLI (`AGY_BIN` / `PATH` / `~/.local/bin/agy` / `/Applications/Antigravity.app/...`), automatically tracking live `agy` version updates.

## Key Capabilities

- **Unified first-party provider (`src/provider/`):** Owns OAuth PKCE, dynamic model catalog, SSE streaming, grounding web search (`antigravity_websearch`), and `/antigravity` commands directly — zero `Proxy(pi)` interception and zero dead external provider dependencies.
- **Multi-account pool & sticky failover (`src/pool.ts`, `src/rotation.ts`, `src/store.ts`):** SQLite WAL vault at `~/.pi/agent/antigravity-accounts/vault.db` (`0600`, fully compatible with existing logins with zero re-login needed), atomic refresh-token rotation mutex, per-model cooldown tracking, and immediate fail-stop on account closure.
- **Prompt cache & retry reliability:**
  - Copies `promptCache.short -> promptCache.long` on Gemini models (`withLongPromptCache`) and warms idle sessions at `>= 32K` tokens (`cache_warming_decision`).
  - Deterministic UTF-16 `functionDeclarations` tool sorting (`src/provider/builder.ts` + `src/wire-hygiene.ts`) for maximum prefix-cache stability within `tooltap` epochs.
  - Deterministic 64-bit numeric `sessionId` per conversation and canonical top-level envelope key order.
  - Preserves explicit numeric HTTP status codes (`(429)`, `(503)`, `(529)`) across both HTTP responses and in-band SSE JSON errors so Pi's native retry (`pi-ai/dist/utils/retry.js`) and multi-account failover handle transient capacity/rate-limit errors reliably.
  - In-place `thoughtSignature` 400 repair (`src/payload-repair.ts`) and Claude tool-pair closure/validation (`src/claude-transcript.ts`, `src/claude-wire.ts`).
- **Quota dashboard & bounded priming (`/ag-accounts`):** Compact width-bounded quota reports (`5h` & `Wk`) and opt-in bounded 1-token idle-window clock priming.

## Installation

```bash
pi install git:git@github.com:alehdezp/pi-antigravity
```

## Commands

| Command | Effect |
|---|---|
| `/login antigravity` | Sign in with a Google account (repeat to add accounts to the pool) |
| `/ag-accounts` or `/ag-accounts usage` | One-shot quota report across saved accounts |
| `/ag-accounts status` | List accounts, active selection, cooldowns, and failover state |
| `/ag-accounts use <number>` | Select a saved account and refresh its model catalog |
| `/ag-accounts rotation on\|off` | Toggle sticky quota failover |
| `/ag-accounts remove <number>` | Confirm and remove a local pool entry |
| `/ag-accounts prime` / `auto on\|off` | Trigger or toggle opt-in idle-window clock priming |
| `/antigravity models\|refresh\|usage\|websearch` | Model catalog, selected-account quota, and Google Search Grounding |

## Development

```bash
npm run typecheck
npm test
```

## License

MIT — see `LICENSE` and `THIRD_PARTY_NOTICES.md`.
