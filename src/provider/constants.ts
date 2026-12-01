import { resolveEndpointAndUserAgent, tryResolveBaseUrl } from "../discover-client.ts";

export const PROVIDER_ID = "antigravity";
export const PROVIDER_NAME = "Antigravity";
export const FALLBACK_PROJECT_ID = "aicode-consumers";

export function getDefaultEndpoint(): string {
  return resolveEndpointAndUserAgent().endpoint;
}

export function getDefaultHost(): string {
  return resolveEndpointAndUserAgent().host;
}

export function getDefaultUserAgent(): string {
  return resolveEndpointAndUserAgent().userAgent;
}

export function getInitialBaseUrl(): string {
  return tryResolveBaseUrl();
}
