import type { AssistantMessageEvent, AssistantMessageEventStream } from "@earendil-works/pi-ai";

/** Google's documented "skip validation" thought signature (pinned provider dist/index.js:1434). */
export const SKIP_THOUGHT_SIGNATURE = "c2tpcF90aG91Z2h0X3NpZ25hdHVyZV92YWxpZGF0b3I=";

type Mutate = (payload: unknown) => unknown;

/** Signatures are origin-scoped; a replay from another process or account is rejected as INVALID_ARGUMENT. */
export function countThoughtSignatures(value: unknown): number {
  if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + countThoughtSignatures(item), 0);
  if (!value || typeof value !== "object") return 0;
  return Object.entries(value).reduce((sum, [key, item]) => sum + (key === "thoughtSignature" && typeof item === "string" ? 1 : countThoughtSignatures(item)), 0);
}

/** Replaces every signature value in place-order; part count and order are unchanged. */
export function skipThoughtSignatures(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(skipThoughtSignatures);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === "thoughtSignature" && typeof item === "string" ? SKIP_THOUGHT_SIGNATURE : skipThoughtSignatures(item)]));
}

const HTTP_400 = /^Antigravity request to v1internal:streamGenerateContent\?alt=sse failed \(400\)/;

/** Names the likely class of a provider 400 so the surfaced message is actionable instead of INVALID_ARGUMENT. */
export function classifyProvider400(message: string | undefined, signatures: number): string | undefined {
  if (!message || !HTTP_400.test(message)) return undefined;
  if (/tool_use ids were found without tool_result|tool_result/i.test(message)) return "Tool pairing: a tool call and its result are not adjacent in the transcript. Run /compact or start a new session.";
  if (/too long|too large|exceeds|maximum (?:context|number of tokens)|payload size/i.test(message)) return "Oversized request: the transcript exceeds the model's limit. Run /compact or start a new session.";
  if (/model|NOT_FOUND|not supported|unsupported/i.test(message.replace(/^[^:]+:/, "").replace(/"status":"INVALID_ARGUMENT"/, ""))) return "Unsupported model: this account cannot serve the requested model. Run /antigravity refresh or select another model.";
  if (/INVALID_ARGUMENT/.test(message) && signatures > 0) return "Signature replay: the transcript carries thought signatures this backend rejected, and the one-shot repair did not help. Run /compact or start a new session.";
  return "Invalid request: the provider rejected the payload without a specific cause. Run /compact or start a new session.";
}

/**
 * Opens one provider stream; if it fails with HTTP 400 before any content and the outgoing payload carried
 * thought signatures, opens exactly one repair stream on the same account and model with sentinel signatures.
 * Never rotates and never replays after text, thinking or a tool call was emitted.
 */
export function withSignatureRepair(open: (mutate: Mutate) => AsyncIterable<AssistantMessageEvent>, makeStream: () => AssistantMessageEventStream): AssistantMessageEventStream {
  const output = makeStream();
  const classified = (event: AssistantMessageEvent, signatures: number): AssistantMessageEvent => {
    if (event.type !== "error") return event;
    const label = classifyProvider400(event.error.errorMessage, signatures);
    return label ? { ...event, error: { ...event.error, errorMessage: `${label}\n${event.error.errorMessage}` } } : event;
  };
  (async () => {
    let signatures = 0;
    let emitted = false;
    let repair = false;
    for await (const event of open(payload => { signatures = countThoughtSignatures(payload); return payload; })) {
      if (event.type === "error" && !emitted && signatures > 0 && event.reason !== "aborted" && HTTP_400.test(event.error.errorMessage ?? "") && /INVALID_ARGUMENT/.test(event.error.errorMessage ?? "")) { repair = true; break; }
      if (event.type !== "start" && event.type !== "error" && event.type !== "done") emitted = true;
      output.push(event.type === "error" ? classified(event, 0) : event);
      if (event.type === "error" || event.type === "done") { output.end(); return; }
    }
    if (!repair) { output.end(); return; }
    let repaired = 0;
    for await (const event of open(payload => { repaired = countThoughtSignatures(payload); return skipThoughtSignatures(payload); })) {
      if (event.type === "start") continue;
      output.push(event.type === "error" ? classified(event, repaired) : event);
      if (event.type === "error" || event.type === "done") { output.end(); return; }
    }
    output.end();
  })().catch(() => output.end());
  return output;
}
