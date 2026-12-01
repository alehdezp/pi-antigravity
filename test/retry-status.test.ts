import test from "node:test";
import assert from "node:assert/strict";
import { isRetryableAssistantError, normalizeContext, type Api, type AssistantMessage, type Model } from "@earendil-works/pi-ai";
import { AntigravityHttpError, formatAntigravityHttpErrorMessage } from "../src/provider/protocol.ts";
import { formatInBandStreamError, streamAntigravity } from "../src/provider/stream.ts";
import { createModelCatalog } from "../src/provider/model-catalog.ts";

const asErrorMessage = (errorMessage: string): AssistantMessage => ({
  role: "assistant",
  content: [],
  api: "antigravity-api",
  provider: "antigravity",
  model: "gemini-4-neon",
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: "error",
  errorMessage,
  timestamp: Date.now(),
});

test("HTTP 429, 503, and 529 errors preserve numeric status codes and match stock Pi 1.7.0 native retry", () => {
  const err429 = new AntigravityHttpError(
    429,
    "v1internal:streamGenerateContent?alt=sse",
    JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Too many requests" } }),
  );
  assert.match(err429.message, /\(429\)/);
  assert.equal(isRetryableAssistantError(asErrorMessage(err429.message)), true);

  const err503 = new AntigravityHttpError(
    503,
    "v1internal:streamGenerateContent?alt=sse",
    JSON.stringify({ error: { code: 503, status: "UNAVAILABLE", message: "Service temporarily unavailable" } }),
  );
  assert.match(err503.message, /\(503\)/);
  assert.equal(isRetryableAssistantError(asErrorMessage(err503.message)), true);

  const err529 = new AntigravityHttpError(
    529,
    "v1internal:streamGenerateContent?alt=sse",
    JSON.stringify({ error: { code: 529, status: "CAPACITY", message: "Capacity reached" } }),
  );
  assert.match(err529.message, /\(529\)/);
  assert.equal(isRetryableAssistantError(asErrorMessage(err529.message)), true);

  // Confirm 400 permanent errors stay non-retryable and preserve exact JSON envelope for payload-repair.
  const msg400 = formatAntigravityHttpErrorMessage(
    400,
    "v1internal:streamGenerateContent?alt=sse",
    '{"error":{"code":400,"status":"INVALID_ARGUMENT"}}',
  );
  assert.equal(
    msg400,
    'Antigravity request to v1internal:streamGenerateContent?alt=sse failed (400): {"error":{"code":400,"status":"INVALID_ARGUMENT"}}',
  );
  assert.equal(isRetryableAssistantError(asErrorMessage(msg400)), false);
});

test("in-band SSE JSON errors preserve explicit (429), (503), and (529) status codes for Pi 1.7.0 retry", () => {
  const msg429 = formatInBandStreamError({
    code: 429,
    status: "RESOURCE_EXHAUSTED",
    message: "Resource has been exhausted",
  });
  assert.match(msg429, /\(429\)/);
  assert.equal(isRetryableAssistantError(asErrorMessage(msg429)), true);

  // Even when Google omits numeric `code` and sends only status: "RESOURCE_EXHAUSTED"
  const msgNoCode429 = formatInBandStreamError({
    status: "RESOURCE_EXHAUSTED",
    message: "Capacity exhausted",
  });
  assert.match(msgNoCode429, /\(429\)/);
  assert.equal(isRetryableAssistantError(asErrorMessage(msgNoCode429)), true);

  const msg503 = formatInBandStreamError({
    status: "UNAVAILABLE",
    message: "Backend overloaded",
  });
  assert.match(msg503, /\(503\)/);
  assert.equal(isRetryableAssistantError(asErrorMessage(msg503)), true);

  const msg529 = formatInBandStreamError({
    code: 529,
    status: "CAPACITY",
    message: "Server busy",
  });
  assert.match(msg529, /\(529\)/);
  assert.equal(isRetryableAssistantError(asErrorMessage(msg529)), true);
});

test("streamAntigravity surfaces (429) on in-band SSE RESOURCE_EXHAUSTED frames", async () => {
  const fakeModel = {
    id: "gemini-4-neon",
    name: "Gemini 4 Neon",
    api: "antigravity-api",
    provider: "antigravity",
    baseUrl: "https://mock-antigravity.example.invalid",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1_048_576,
    maxTokens: 65_536,
  } as Model<Api>;

  const sseBody =
    'data: {"error":{"code":429,"status":"RESOURCE_EXHAUSTED","message":"Resource has been exhausted"}}\n\n';
  const fakeClient = {
    endpoint: "https://mock-antigravity.example.invalid",
    userAgent: "antigravity/cli/1.5.0 (test)",
    fetchAvailableModels: async () => ({
      models: {
        "gemini-4-neon-high": {
          model: "MODEL_GEMINI_4_NEON_HIGH",
          displayName: "Gemini 4 Neon",
          supportsThinking: true,
          thinkingLevel: 3,
          recommended: true,
        },
      },
    }),
    retrieveQuotaSummary: async () => ({}),
    postJson: async () => ({}),
    streamGenerateContent: async () => ({
      response: new Response(null, { status: 200 }),
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sseBody));
          controller.close();
        },
      }),
    }),
  };

  const catalog = createModelCatalog({ client: fakeClient as any });
  await catalog.refresh({
    allowNetwork: true,
    credential: {
      type: "oauth",
      access: JSON.stringify({ token: "fake-tok", projectId: "fake-proj" }),
      refresh: "fake-ref",
      expires: Date.now() + 3_600_000,
    },
    stored: undefined,
    publish: async () => true,
  } as any);

  const context = normalizeContext({
    messages: [{ role: "user", content: "ping", timestamp: Date.now() }],
  });
  const msg = await streamAntigravity(
    fakeModel,
    context,
    { apiKey: JSON.stringify({ token: "fake-tok", projectId: "fake-proj" }) },
    catalog,
    fakeClient as any,
  ).result();

  assert.equal(msg.stopReason, "error");
  assert.match(msg.errorMessage ?? "", /\(429\)/);
  assert.equal(isRetryableAssistantError(msg), true);
});
