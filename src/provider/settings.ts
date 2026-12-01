import type { ProviderFileConfig, SettingsFieldDef } from "./config.ts";

export type UnsignedToolCallsMode = "fail" | "skip";

export const UNSIGNED_TOOL_CALLS_OPTIONS: readonly UnsignedToolCallsMode[] = Object.freeze([
  "fail",
  "skip",
]);

const UNSIGNED_TOOL_CALLS_NOTES: Readonly<Record<string, string>> = Object.freeze({
  fail: "The request fails with 400, so the lost signature stays visible.",
  skip: "Sends skip_thought_signature_validator; reasoning may degrade for the rest of the turn.",
});

export function resolveUnsignedToolCalls(config?: ProviderFileConfig): UnsignedToolCallsMode {
  return config?.settings?.unsignedToolCalls === "skip" ? "skip" : "fail";
}

export function createUnsignedToolCallsField(): SettingsFieldDef {
  return {
    key: "unsignedToolCalls",
    label: "Unsigned tool calls",
    description: "What to do when a Gemini tool call has lost its thoughtSignature.",
    options: UNSIGNED_TOOL_CALLS_OPTIONS,
    defaultValue: "fail",
    optionNotes: UNSIGNED_TOOL_CALLS_NOTES,
  };
}
