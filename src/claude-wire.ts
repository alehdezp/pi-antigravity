// Validate only the pinned converter's identifiable call/result pairs. Legacy
// no-ID parts are deliberately left to the provider rather than guessed at.
export function validateClaudeToolResults(payload: unknown): void {
  type Part = { functionCall?: { id?: unknown }; functionResponse?: { id?: unknown } };
  type Content = { role?: unknown; parts?: Part[] };
  const contents = (payload as { request?: { contents?: Content[] } } | null)?.request?.contents;
  if (!Array.isArray(contents)) return;
  const parts = (content: Content | undefined): Part[] => Array.isArray(content?.parts) ? content.parts.filter(part => part && typeof part === 'object') : [];
  const id = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined;
  const fail = (): never => { throw new Error('Antigravity Claude request blocked locally: tool calls and results are not an immediate, one-to-one match.'); };

  for (let i = 0; i < contents.length; i++) {
    const current = contents[i];
    const calls = current?.role === 'model' ? parts(current).filter(part => part.functionCall).map(part => id(part.functionCall?.id)) : [];
    if (calls.length) {
      const next = contents[i + 1];
      const responses = next?.role === 'user' ? parts(next).filter(part => part.functionResponse).map(part => id(part.functionResponse?.id)) : [];
      if (calls.some(value => !value) || responses.some(value => !value)) continue;
      const callIds = new Set(calls), responseIds = new Set(responses);
      if (callIds.size !== calls.length || responseIds.size !== responses.length || callIds.size !== responseIds.size || calls.some(value => !responseIds.has(value))) fail();
    }
    if (current?.role !== 'user') continue;
    const responses = parts(current).filter(part => part.functionResponse).map(part => id(part.functionResponse?.id));
    if (!responses.length || responses.some(value => !value)) continue;
    const previous = contents[i - 1];
    const previousCalls = previous?.role === 'model' ? parts(previous).filter(part => part.functionCall).map(part => id(part.functionCall?.id)) : [];
    if (previousCalls.some(value => !value)) continue;
    if (!previousCalls.length) fail();
  }
}
