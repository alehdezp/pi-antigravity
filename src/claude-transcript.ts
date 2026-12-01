import type { TranscriptContext, ToolResultMessage } from '@earendil-works/pi-ai';

// The Antigravity converter skips Pi's usual orphan-result repair. Match Pi's
// interruption semantics without modifying the caller's persisted transcript.
export function closeClaudeToolCalls(context: TranscriptContext): TranscriptContext {
  const messages: TranscriptContext['messages'] = [];
  let pending: { id: string; name: string }[] = [];
  let answered = new Set<string>();
  let changed = false;
  const close = (laterResults = new Set<string>()) => {
    for (const call of pending) {
      if (!answered.has(call.id) && !laterResults.has(call.id)) {
        const result: ToolResultMessage = {
          role: 'toolResult', toolCallId: call.id, toolName: call.name,
          content: [{ type: 'text', text: 'Tool result unavailable; whether the tool executed is unknown.' }], isError: true, timestamp: Date.now(),
        };
        messages.push(result);
        changed = true;
      }
    }
    pending = [];
    answered = new Set();
  };
  for (let index = 0; index < context.messages.length; index++) {
    const message = context.messages[index]!;
    if (message.role === 'assistant') {
      // The pinned converter drops incomplete assistant messages; they do not
      // create a wire boundary and must not cause synthetic duplicates.
      if (message.stopReason === 'error' || message.stopReason === 'aborted') {
        messages.push(message);
        continue;
      }
      // Empty text-only output is omitted; thinking-only output may still reach the wire.
      if (message.content.length === 0 || message.content.every(block => block.type === 'text' && !block.text)) {
        messages.push(message);
        continue;
      }
      // Never invent a replacement for a genuine late result. Malformed ordering
      // remains unchanged and is blocked by the final wire validator, not replayed.
      const laterResults = new Set<string>();
      for (const later of context.messages.slice(index + 1)) {
        if (later.role === 'user') break;
        if (later.role === 'toolResult') laterResults.add(later.toolCallId);
      }
      close(laterResults);
      pending = message.content.filter(block => block.type === 'toolCall').map(call => ({ id: call.id, name: call.name }));
    } else if (message.role === 'user') {
      close();
    } else if (message.role === 'toolResult') {
      answered.add(message.toolCallId);
    }
    messages.push(message);
  }
  close();
  return changed ? { ...context, messages } : context;
}
