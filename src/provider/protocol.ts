import {
  type CredentialSource,
  resolveCredentials,
  requireCredentials,
  AntigravityAuthError,
} from "./auth.ts";
import {
  PROVIDER_ID,
  PROVIDER_NAME,
  FALLBACK_PROJECT_ID,
  getDefaultEndpoint,
  getDefaultHost,
  getDefaultUserAgent,
} from "./constants.ts";

export {
  AntigravityAuthError,
  PROVIDER_ID,
  PROVIDER_NAME,
  FALLBACK_PROJECT_ID,
  getDefaultEndpoint,
  getDefaultHost,
  getDefaultUserAgent,
};

/**
 * Formats HTTP errors while preserving explicit numeric status codes (`(429)`, `(503)`, `(529)`)
 * and retry hints so stock Pi's native retry (`pi-ai/dist/utils/retry.js`) and account rotation
 * both classify rate-limit / capacity / overload responses reliably.
 */
export function formatAntigravityHttpErrorMessage(
  status: number,
  path: string,
  errorBody: string,
): string {
  const base = `Antigravity request to ${path} failed (${status}): ${errorBody}`;
  // Pi 1.7.0's retry.js checks `(503)` / `overloaded` rather than bare `529`, so annotate 529
  // while leaving exact `(429): {...}` and `(400): {...}` JSON envelopes unmodified for quota/repair parsers.
  if (status === 529 && !/\boverloaded\b/i.test(errorBody)) {
    return `${base} (overloaded; 503 capacity)`;
  }
  return base;
}

/**
 * Structured error thrown when an Antigravity HTTP endpoint responds with a non-2xx status code.
 * Preserves status, endpoint path, and raw error body for error inspection without string parsing.
 */
export class AntigravityHttpError extends Error {
  readonly status: number;
  readonly path: string;
  readonly errorBody: string;

  constructor(status: number, path: string, errorBody: string) {
    super(formatAntigravityHttpErrorMessage(status, path, errorBody));
    this.name = "AntigravityHttpError";
    this.status = status;
    this.path = path;
    this.errorBody = errorBody;
  }
}

export interface AntigravityPostParams {
  auth: string | { token: string };
  /** Path below the endpoint, e.g. "v1internal:retrieveUserQuotaSummary". */
  path: string;
  body: unknown;
  endpoint?: string;
  userAgent?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

function resolveToken(auth: string | { token: string }): string {
  if (typeof auth === "string") return auth;
  if (auth && typeof auth.token === "string") return auth.token;
  throw new Error("Invalid auth parameter: missing token string");
}

function hostFromUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return getDefaultHost();
  }
}

async function postAntigravityRaw({
  auth,
  path,
  endpoint,
  userAgent,
  headers,
  body,
  signal,
}: AntigravityPostParams): Promise<Response> {
  const resolvedEndpoint = endpoint || getDefaultEndpoint();
  const token = resolveToken(auth);
  return fetch(`${resolvedEndpoint}/${path}`, {
    method: "POST",
    headers: {
      ...buildAntigravityHeaders(token, userAgent, hostFromUrl(resolvedEndpoint)),
      ...headers,
    },
    body: JSON.stringify(body),
    signal,
  });
}

export async function postAntigravityJson<T>(params: AntigravityPostParams): Promise<T> {
  const res = await postAntigravityRaw(params);
  if (!res.ok) {
    const errText = await res.text();
    throw new AntigravityHttpError(res.status, params.path, errText);
  }
  return (await res.json()) as T;
}

export interface AntigravityStreamResult {
  response: Response;
  stream: ReadableStream<Uint8Array>;
}

export async function postAntigravityStream(
  params: AntigravityPostParams,
): Promise<AntigravityStreamResult> {
  const res = await postAntigravityRaw(params);
  if (!res.ok) {
    const errText = await res.text();
    throw new AntigravityHttpError(res.status, params.path, errText);
  }
  if (!res.body) {
    throw new Error(`No response stream received from Antigravity for ${params.path}.`);
  }
  return { response: res, stream: res.body };
}

export function buildAntigravityHeaders(
  token: string,
  userAgent?: string,
  host?: string,
): Record<string, string> {
  return {
    Host: host || getDefaultHost(),
    "User-Agent": userAgent || getDefaultUserAgent(),
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  };
}

export interface AntigravityClient {
  readonly endpoint: string;
  readonly userAgent: string;

  fetchAvailableModels(source?: CredentialSource, signal?: AbortSignal): Promise<any>;
  retrieveQuotaSummary(source?: CredentialSource, signal?: AbortSignal): Promise<any>;
  streamGenerateContent(params: {
    source: CredentialSource;
    body: unknown;
    endpoint?: string;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  }): Promise<AntigravityStreamResult>;
  postJson<T>(
    source: CredentialSource,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    headers?: Record<string, string>,
  ): Promise<T>;
}

export function createAntigravityClient(options?: {
  endpoint?: string;
  userAgent?: string;
}): AntigravityClient {
  const resolveEndpoint = () => options?.endpoint || getDefaultEndpoint();
  const resolveUserAgent = () => options?.userAgent || getDefaultUserAgent();

  return {
    get endpoint(): string {
      return resolveEndpoint();
    },
    get userAgent(): string {
      return resolveUserAgent();
    },

    async fetchAvailableModels(source?: CredentialSource, signal?: AbortSignal): Promise<any> {
      const creds = await requireCredentials(source);
      return postAntigravityJson<any>({
        auth: creds.token,
        endpoint: resolveEndpoint(),
        userAgent: resolveUserAgent(),
        path: "v1internal:fetchAvailableModels",
        body: { project: creds.projectId },
        signal,
      });
    },

    async retrieveQuotaSummary(source?: CredentialSource, signal?: AbortSignal): Promise<any> {
      const creds = await resolveCredentials(source);
      if (!creds) return undefined;
      return postAntigravityJson<any>({
        auth: creds.token,
        endpoint: resolveEndpoint(),
        userAgent: resolveUserAgent(),
        path: "v1internal:retrieveUserQuotaSummary",
        body: { project: creds.projectId },
        signal,
      });
    },

    async streamGenerateContent(params: {
      source: CredentialSource;
      body: unknown;
      endpoint?: string;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    }): Promise<AntigravityStreamResult> {
      const creds = await requireCredentials(params.source);
      return postAntigravityStream({
        auth: creds.token,
        endpoint: params.endpoint || resolveEndpoint(),
        userAgent: resolveUserAgent(),
        path: "v1internal:streamGenerateContent?alt=sse",
        headers: params.headers,
        body: params.body,
        signal: params.signal,
      });
    },

    async postJson<T>(
      source: CredentialSource,
      path: string,
      body: unknown = {},
      signal?: AbortSignal,
      headers?: Record<string, string>,
    ): Promise<T> {
      const creds = await requireCredentials(source);
      const effectiveBody =
        body && typeof body === "object" && !Array.isArray(body)
          ? { project: creds.projectId, ...(body as Record<string, unknown>) }
          : body;

      return postAntigravityJson<T>({
        auth: creds.token,
        endpoint: resolveEndpoint(),
        userAgent: resolveUserAgent(),
        path,
        body: effectiveBody,
        headers,
        signal,
      });
    },
  };
}

export const defaultAntigravityClient = createAntigravityClient();
