import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyProvider400, countThoughtSignatures, skipThoughtSignatures, SKIP_THOUGHT_SIGNATURE } from "../src/payload-repair.ts";

const prefix = "Antigravity request to v1internal:streamGenerateContent?alt=sse failed (400): ";

test("sentinel replacement keeps structure and replaces every signature", () => {
  const payload = { request: { contents: [{ parts: [{ text: "a", thoughtSignature: "x" }, { functionCall: { name: "f" }, thoughtSignature: "y" }, { text: "b" }] }] } };
  const skipped = skipThoughtSignatures(payload);
  assert.equal(countThoughtSignatures(payload), 2);
  assert.deepEqual(skipped, { request: { contents: [{ parts: [{ text: "a", thoughtSignature: SKIP_THOUGHT_SIGNATURE }, { functionCall: { name: "f" }, thoughtSignature: SKIP_THOUGHT_SIGNATURE }, { text: "b" }] }] } });
  assert.equal(payload.request.contents[0].parts[0].thoughtSignature, "x", "input is not mutated");
});

test("provider 400s are classified by cause", () => {
  const invalid = `${prefix}{"error":{"code":400,"message":"Request contains an invalid argument.","status":"INVALID_ARGUMENT"}}`;
  assert.match(classifyProvider400(invalid, 3)!, /^Signature replay:/);
  assert.match(classifyProvider400(invalid, 0)!, /^Invalid request:/);
  assert.match(classifyProvider400(`${prefix}{"error":{"message":"messages.4: \`tool_use\` ids were found without \`tool_result\` blocks immediately after: x"}}`, 0)!, /^Tool pairing:/);
  assert.match(classifyProvider400(`${prefix}{"error":{"message":"prompt is too long: 300000 tokens"}}`, 0)!, /^Oversized request:/);
  assert.match(classifyProvider400(`${prefix}{"error":{"message":"Model gemini-x is not supported"}}`, 0)!, /^Unsupported model:/);
  assert.equal(classifyProvider400("Antigravity request to v1internal:streamGenerateContent?alt=sse failed (500): boom", 3), undefined);
});
