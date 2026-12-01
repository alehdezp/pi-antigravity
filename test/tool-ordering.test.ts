import test from "node:test";
import assert from "node:assert/strict";
import { normalizeContext } from "@earendil-works/pi-ai";
import { buildAntigravityRequestBody, sortFunctionDeclarations } from "../src/provider/builder.ts";
import { sanitizePayload, sortToolsInAntigravityPayload } from "../src/wire-hygiene.ts";
import type { ModelPlan } from "../src/provider/model-catalog.ts";

const plan: ModelPlan = {
  runtimeModelId: "gemini-4-neon-high",
  modelEnum: "MODEL_GEMINI_4_NEON_HIGH",
  isClaude: false,
  isNonGemini: false,
  thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" },
};

test("sortFunctionDeclarations uses deterministic UTF-16 code-unit ordering", () => {
  const input = [
    { name: "write", description: "w" },
    { name: "Alpha", description: "A" },
    { name: "bash", description: "b" },
    { name: "alpha", description: "a" },
    { name: "read", description: "r" },
    { name: "_private", description: "_" },
  ];
  const sorted = sortFunctionDeclarations(input);
  // UTF-16 code unit order: 'A' (65) < '_' (95) < 'a' (97) < 'b' (98) < 'r' (114) < 'w' (119)
  assert.deepEqual(
    sorted.map((d) => d.name),
    ["Alpha", "_private", "alpha", "bash", "read", "write"],
  );
});

test("buildAntigravityRequestBody produces byte-identical functionDeclarations regardless of tool registration order", () => {
  const toolsA = [
    { name: "write", description: "Write file", parameters: { type: "object", properties: {} } },
    { name: "read", description: "Read file", parameters: { type: "object", properties: {} } },
    { name: "bash", description: "Run shell", parameters: { type: "object", properties: {} } },
    { name: "codemode", description: "Run TS", parameters: { type: "object", properties: {} } },
  ];
  const toolsB = [...toolsA].reverse();

  const ctxA = normalizeContext({
    tools: toolsA as any,
    messages: [{ role: "user", content: "hello", timestamp: 1000 }],
  });
  const ctxB = normalizeContext({
    tools: toolsB as any,
    messages: [{ role: "user", content: "hello", timestamp: 1000 }],
  });

  const bodyA = buildAntigravityRequestBody({
    projectId: "proj-test",
    plan,
    context: ctxA,
    sessionId: "sess-1",
    trajectoryId: "traj-1",
  });
  const bodyB = buildAntigravityRequestBody({
    projectId: "proj-test",
    plan,
    context: ctxB,
    sessionId: "sess-1",
    trajectoryId: "traj-1",
  });

  const declsA = bodyA.request.tools[0].functionDeclarations;
  const declsB = bodyB.request.tools[0].functionDeclarations;
  assert.deepEqual(
    declsA.map((d: any) => d.name),
    ["bash", "codemode", "read", "write"],
  );
  assert.equal(JSON.stringify(declsA), JSON.stringify(declsB));
});

test("sanitizePayload sorts functionDeclarations in-place without mutating googleSearch tools", () => {
  const raw = {
    project: "p",
    requestId: "r",
    request: {
      contents: [],
      tools: [
        {
          functionDeclarations: [
            { name: "zeta", parameters: { type: "object" } },
            { name: "alpha", parameters: { type: "object" } },
          ],
        },
        { googleSearch: {} },
      ],
    },
    model: "gemini-4-neon",
    userAgent: "antigravity",
    requestType: "agent",
  };
  const cleaned = sanitizePayload(raw) as typeof raw;
  assert.deepEqual(
    (cleaned.request.tools[0] as any).functionDeclarations.map((d: any) => d.name),
    ["alpha", "zeta"],
  );
  assert.deepEqual(cleaned.request.tools[1], { googleSearch: {} });

  // Already-sorted payload is a zero-copy no-op for tool arrays (preserves epoch stability).
  const check = sortToolsInAntigravityPayload(cleaned.request.tools);
  assert.equal(check.changed, false);
  assert.equal(check.tools, cleaned.request.tools);
});
