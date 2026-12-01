import { createHash, randomBytes } from "node:crypto";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import { discoverClientConfig } from "../discover-client.ts";
import {
  PROVIDER_ID,
  FALLBACK_PROJECT_ID,
} from "./constants.ts";

export { PROVIDER_ID, FALLBACK_PROJECT_ID };

export interface AntigravityCredentials {
  token: string;
  projectId: string;
}

export type CredentialSource =
  | { modelRegistry?: { getApiKeyForProvider?: (provider: string) => Promise<string | undefined> } }
  | { apiKey?: string }
  | { credential?: { access?: string; type?: string } }
  | string
  | null
  | undefined;

export class AntigravityAuthError extends Error {
  constructor(message = NOT_LOGGED_IN) {
    super(message);
    this.name = "AntigravityAuthError";
  }
}

export const REDIRECT_URI = "https://antigravity.google/oauth-callback";
export const AUTH_URL = "https://accounts.google.com/o/oauth2/auth";
export const TOKEN_URL = "https://oauth2.googleapis.com/token";
export const OAUTH_CALLBACK_TIMEOUT_MS = 5 * 60 * 1000;

export const SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
  "https://www.googleapis.com/auth/aicode",
  "openid",
];

function base64Url(buf: Buffer): string {
  return buf.toString("base64url");
}

export function extractCodeFromInput(rawInput: string): string {
  let code = rawInput.trim();
  if (!code) {
    throw new Error("No authorization code provided");
  }

  if (code.startsWith("code=")) {
    code = code.slice(5).trim();
    if (!code) {
      throw new Error("No authorization code provided");
    }
  }

  if (/[\s:?#&=%+]/.test(code)) {
    throw new Error("Invalid authorization code: paste the code value itself, not the callback URL");
  }

  return code;
}

function generatePKCE(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

export async function fetchProjectId(token: string, signal?: AbortSignal): Promise<string> {
  try {
    const cfg = discoverClientConfig();
    const res = await fetch(`${cfg.endpoint}/v1internal:loadCodeAssist`, {
      method: "POST",
      headers: {
        Host: cfg.host,
        "User-Agent": cfg.userAgent,
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ metadata: { ideType: "ANTIGRAVITY" } }),
      signal,
    });
    if (res.ok) {
      const data = (await res.json()) as { cloudaicompanionProject?: string };
      if (data.cloudaicompanionProject) {
        return data.cloudaicompanionProject;
      }
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }
  return FALLBACK_PROJECT_ID;
}

export async function loginAntigravity(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
  const cfg = discoverClientConfig();
  const { verifier, challenge } = generatePKCE();
  const state = randomBytes(16).toString("hex");

  const authParams = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: "code",
    redirect_uri: REDIRECT_URI,
    scope: SCOPES.join(" "),
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
    access_type: "offline",
    prompt: "consent",
  });

  const authUrl = `${AUTH_URL}?${authParams.toString()}`;
  callbacks.onAuth({ url: authUrl });

  let timer: NodeJS.Timeout | undefined;
  const abortPromise = new Promise<never>((_, rej) => {
    if (callbacks.signal?.aborted) {
      rej(callbacks.signal.reason ?? new Error("Login cancelled"));
      return;
    }
    callbacks.signal?.addEventListener(
      "abort",
      () => rej(callbacks.signal?.reason ?? new Error("Login cancelled")),
      { once: true },
    );
  });

  const manualPromptPromise = (async () => {
    const input = await callbacks.onPrompt({
      message: "Paste authorization code from browser:",
    });
    return extractCodeFromInput(input);
  })();

  const timeoutPromise = new Promise<never>((_, rej) => {
    timer = setTimeout(
      () => rej(new Error("Timed out waiting for authorization code (5 minutes)")),
      OAUTH_CALLBACK_TIMEOUT_MS,
    );
  });

  let code: string;
  try {
    code = await Promise.race([manualPromptPromise, timeoutPromise, abortPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }

  callbacks.onProgress?.("Exchanging authorization code for tokens...");

  const tokenParams = new URLSearchParams({
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    code,
    grant_type: "authorization_code",
    redirect_uri: REDIRECT_URI,
    code_verifier: verifier,
  });

  const tokenRes = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: tokenParams.toString(),
    signal: callbacks.signal,
  });

  if (!tokenRes.ok) {
    const errText = await tokenRes.text();
    throw new Error(`Failed to exchange token (${tokenRes.status}): ${errText}`);
  }

  const tokens = (await tokenRes.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
  };

  callbacks.onProgress?.("Resolving Code Assist project ID...");
  const projectId = await fetchProjectId(tokens.access_token, callbacks.signal);

  return {
    refresh: tokens.refresh_token || "",
    access: JSON.stringify({ token: tokens.access_token, projectId }),
    expires: Date.now() + (tokens.expires_in || 3600) * 1000,
  };
}

export async function refreshAntigravityToken(
  credentials: OAuthCredentials,
  signal?: AbortSignal,
): Promise<OAuthCredentials> {
  const cfg = discoverClientConfig();
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    client_secret: cfg.clientSecret,
    refresh_token: credentials.refresh,
    grant_type: "refresh_token",
  });

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
    signal,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Failed to refresh token (${res.status}): ${errText}`);
  }

  const tokens = (await res.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
  };

  let existingProjectId = FALLBACK_PROJECT_ID;
  try {
    const parsed = JSON.parse(credentials.access);
    if (parsed.projectId) existingProjectId = parsed.projectId;
  } catch {
    // ignore
  }

  const freshProjectId = await fetchProjectId(tokens.access_token, signal);
  const projectId = freshProjectId !== FALLBACK_PROJECT_ID ? freshProjectId : existingProjectId;

  return {
    refresh: tokens.refresh_token || credentials.refresh,
    access: JSON.stringify({ token: tokens.access_token, projectId }),
    expires: Date.now() + (tokens.expires_in || 3600) * 1000,
  };
}

export function getApiKey(credentials: OAuthCredentials): string {
  return credentials.access;
}

export async function resolveCredentials(
  source: CredentialSource,
): Promise<AntigravityCredentials | null> {
  if (!source) return null;

  let raw: string | undefined;

  if (typeof source === "string") {
    raw = source.trim();
  } else if (typeof source === "object") {
    if ("modelRegistry" in source && source.modelRegistry?.getApiKeyForProvider) {
      raw = await source.modelRegistry.getApiKeyForProvider(PROVIDER_ID);
    } else if ("apiKey" in source && typeof source.apiKey === "string") {
      raw = source.apiKey;
    } else if ("credential" in source && source.credential) {
      raw =
        source.credential.type === "oauth" || !source.credential.type
          ? source.credential.access
          : undefined;
    }
  }

  if (!raw || typeof raw !== "string" || !raw.trim()) {
    return null;
  }

  const parsed = parseStoredCredentials(raw);
  if (!parsed.token || !parsed.token.trim()) {
    return null;
  }
  return parsed;
}

export const NOT_LOGGED_IN = "Not logged in. Run /login antigravity first.";

export async function requireCredentials(
  source: CredentialSource,
  errorMessage = NOT_LOGGED_IN,
): Promise<AntigravityCredentials> {
  const creds = await resolveCredentials(source);
  if (!creds) {
    throw new AntigravityAuthError(errorMessage);
  }
  return creds;
}

export function parseStoredCredentials(rawApiKey: string): AntigravityCredentials {
  try {
    const parsed = JSON.parse(rawApiKey);
    if (parsed.token) {
      return { token: parsed.token, projectId: parsed.projectId || FALLBACK_PROJECT_ID };
    }
  } catch {
    // Plain token fallback
  }
  return { token: rawApiKey, projectId: FALLBACK_PROJECT_ID };
}
