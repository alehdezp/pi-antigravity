import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AutocompleteProvider } from "@earendil-works/pi-tui";

function isCommandArgument(lines: string[], line: number, col: number): boolean {
  return line === 0 && /^\s*\/[^\s/]+ /.test((lines[line] ?? "").slice(0, col));
}

// Pi 1.4 routes Tab after a command name to forced file completion, which
// bypasses getArgumentCompletions. Prefer command arguments, retaining files
// when the command has no matching suggestions. Do not replace the editor.
export function withCommandArguments(base: AutocompleteProvider): AutocompleteProvider {
  return {
    triggerCharacters: base.triggerCharacters,
    shouldTriggerFileCompletion: (lines, line, col) =>
      isCommandArgument(lines, line, col) || (base.shouldTriggerFileCompletion?.(lines, line, col) ?? true),
    getSuggestions: async (lines, line, col, options) => {
      if (options.force && isCommandArgument(lines, line, col)) {
        const suggestions = await base.getSuggestions(lines, line, col, { ...options, force: false });
        if (suggestions?.items.length) return suggestions;
      }
      return base.getSuggestions(lines, line, col, options);
    },
    applyCompletion: (lines, line, col, item, prefix) => base.applyCompletion(lines, line, col, item, prefix),
  };
}

export default function (pi: ExtensionAPI): void {
  pi.on("session_start", (_event, ctx) => {
    if (ctx.hasUI) ctx.ui.addAutocompleteProvider(withCommandArguments);
  });
}
