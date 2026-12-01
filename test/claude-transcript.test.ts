import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeContext, type AssistantMessage } from '@earendil-works/pi-ai';
import { closeClaudeToolCalls } from '../src/claude-transcript.ts';

const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
function call(id: string): AssistantMessage {
  return { role: 'assistant', api: 'anthropic-messages', provider: 'other', model: 'other', stopReason: 'toolUse', usage, timestamp: 1, content: [{ type: 'toolCall', id, name: 'read', arguments: {} }] };
}

test('separate interrupted turns are closed without removing unrelated invalid results', () => {
  const orphan = { role: 'toolResult' as const, toolCallId: 'unrelated', toolName: 'read', content: [{ type: 'text' as const, text: 'keep' }], isError: false, timestamp: 3 };
  const context = normalizeContext({ messages: [call('a'), { role: 'user', content: 'continue', timestamp: 2 }, call('b'), orphan] });
  const before = JSON.stringify(context);
  const output = closeClaudeToolCalls(context);
  assert.equal(JSON.stringify(context), before);
  assert.deepEqual(output.messages.map(m => m.role === 'toolResult' ? m.toolCallId : m.role), ['assistant', 'a', 'user', 'assistant', 'unrelated', 'b']);
  assert.equal(output.messages[4], orphan);
});

test('answered calls and intervening system or aborted messages do not get duplicate results', () => {
  const interrupted = { ...call('discarded'), stopReason: 'aborted' as const };
  const result = { role: 'toolResult' as const, toolCallId: 'a', toolName: 'read', content: [{ type: 'text' as const, text: 'actual' }], isError: true, timestamp: 3 };
  const context = normalizeContext({ messages: [call('a'), { role: 'system', content: 'update', timestamp: 2 }, interrupted, result] });
  assert.equal(closeClaudeToolCalls(context), context);
});

test('empty assistant output omitted by the provider does not split a recoverable tool turn', () => {
  const empty = { ...call('ignored'), stopReason: 'stop' as const, content: [] };
  const result = { role: 'toolResult' as const, toolCallId: 'a', toolName: 'read', content: [{ type: 'text' as const, text: 'actual' }], isError: false, timestamp: 3 };
  const context = normalizeContext({ messages: [call('a'), empty, result] });
  assert.equal(closeClaudeToolCalls(context), context);
});

test('a later genuine result is not replaced even across an intervening assistant', () => {
  const interim = { ...call('ignored'), stopReason: 'stop' as const, content: [{ type: 'text' as const, text: 'interim' }] };
  const result = { role: 'toolResult' as const, toolCallId: 'a', toolName: 'read', content: [{ type: 'text' as const, text: 'actual' }], isError: false, timestamp: 3 };
  const context = normalizeContext({ messages: [call('a'), interim, result] });
  assert.equal(closeClaudeToolCalls(context), context);
});
