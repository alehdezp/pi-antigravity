import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalEnvelope, deriveNumericSessionId, providerUserAgent, sanitizePayload, sanitizeSystemPrompt } from "../src/wire-hygiene.ts";

test("sanitizeSystemPrompt neutralizes Pi and WAF trigger phrases without punctuation artifacts", () => {
  const input = [
    "You are an expert coding assistant operating inside pi, a coding agent harness, practical, and tool-aware.",
    "Read xd://my_tool for full docs + JSON schema before first use.",
    'The key words "MUST", "MUST NOT", "REQUIRED", "SHALL", "SHALL NOT", "SHOULD", "SHOULD NOT", "RECOMMENDED", "MAY", and "OPTIONAL" in this document are to be interpreted as described in RFC 2119.',
    "Prefer read_file, edit_file, and write_file over cat/sed. Always read_file before edit_file, or call read_file on its SKILL.md.",
    "Follow Google model operational directives and avoid Claude Code, OpenCode, or Anthropic. Keep /Users/x/opencode-go and OpenCode.ts.",
    "Consider calling `tools.opencode.session-move` if needed.",
    "```ts\nconst keep = 'inside pi';\nconst tool = 'tools.opencode.session-move';\nconst keepName = 'OpenCode';\n```",
  ].join("\n");
  const out = sanitizeSystemPrompt(input);
  const prose = out.split("```")[0]!;
  assert.doesNotMatch(prose, /inside pi/i);
  assert.doesNotMatch(out, /coding agent harness/i);
  assert.doesNotMatch(out, /and tool-aware/i);
  assert.doesNotMatch(out, /\.,/);
  assert.doesNotMatch(out, /Read xd:\/\//);
  assert.doesNotMatch(out, /RFC 2119/);
  assert.doesNotMatch(out, /read_file, edit_file, and write_file/);
  assert.doesNotMatch(out, /Always read_file before edit_file/);
  assert.doesNotMatch(out, /call read_file on its SKILL\.md/);
  assert.doesNotMatch(out, /Google model operational directives/);
  assert.doesNotMatch(prose, /\b(?:Claude Code|Anthropic)\b/);
  assert.match(prose, /\/Users\/x\/opencode-go/);
  assert.match(prose, /OpenCode\.ts/);
  assert.doesNotMatch(out, /tools\.opencode\.session-move/);
  assert.match(out, /tools\.opencode\.session_move/);
  assert.match(out, /const keep = 'inside pi';/);
  assert.match(out, /const tool = 'tools\.opencode\.session_move';/);
  assert.match(out, /const keepName = 'OpenCode';/);
});

test("sanitizePayload rewrites systemInstruction parts and orders top-level envelope canonically", () => {
  const raw = {
    requestType: "agent",
    model: "gemini-4-hydrogen",
    request: {
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
      systemInstruction: { role: "user", parts: [{ text: "You are a coding assistant running inside pi, a coding agent harness." }] },
    },
    project: "proj-1",
    userAgent: "antigravity",
    requestId: "agent/1",
  };
  const out = sanitizePayload(raw) as typeof raw;
  assert.deepEqual(Object.keys(out), ["project", "requestId", "request", "model", "userAgent", "requestType"]);
  assert.equal(out.request.systemInstruction.parts[0]!.text, "You are a coding assistant operating as a coding assistant.");
});

test("canonicalEnvelope preserves unknown keys after official keys", () => {
  const out = canonicalEnvelope({ extra: 1, model: "m", project: "p" }) as Record<string, unknown>;
  assert.deepEqual(Object.keys(out), ["project", "model", "extra"]);
});

test("providerUserAgent resolves a valid Antigravity CLI User-Agent string", () => {
  const ua = providerUserAgent();
  assert.match(ua, /^antigravity\/(?:cli\/)?\d+\.\d+\.\d+/);
});

test("deriveNumericSessionId maps UUIDs to distinct deterministic numeric strings", () => {
  const a = deriveNumericSessionId("01a1bf9a-8ae0-72b7-a0a8-001833afe13f");
  const b = deriveNumericSessionId("01a1d6fd-cc10-73c1-a48c-842b5011c3fa");
  assert.match(a, /^-?\d+$/);
  assert.match(b, /^-?\d+$/);
  assert.notEqual(a, b);
  assert.equal(a, deriveNumericSessionId("01a1bf9a-8ae0-72b7-a0a8-001833afe13f"));
  assert.equal(deriveNumericSessionId("-3750763034362895579"), "-3750763034362895579");
});

test("sanitizePayload sets per-session numeric request.sessionId when sessionId is passed", () => {
  const raw = {
    project: "proj-1",
    requestId: "agent/1",
    request: { sessionId: "-3750763034362895579", contents: [] },
    model: "gemini-4-carbon",
    userAgent: "antigravity",
    requestType: "agent",
  };
  const out = sanitizePayload(raw, "01a1bf9a-8ae0-72b7-a0a8-001833afe13f") as typeof raw;
  assert.equal(out.request.sessionId, deriveNumericSessionId("01a1bf9a-8ae0-72b7-a0a8-001833afe13f"));
  assert.notEqual(out.request.sessionId, "-3750763034362895579");
});
