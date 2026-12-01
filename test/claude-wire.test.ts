import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validateClaudeToolResults } from '../src/claude-wire.ts';

const call = (id?: string) => ({ functionCall: { id, name: 'tool' } });
const result = (id?: string) => ({ functionResponse: { id, name: 'tool' } });
const model = (...parts: object[]) => ({ role: 'model', parts });
const user = (...parts: object[]) => ({ role: 'user', parts });
const payload = (...contents: object[]) => ({ request: { contents } });
const error = 'Antigravity Claude request blocked locally: tool calls and results are not an immediate, one-to-one match.';

test('accepts parallel results with text and leaves no-ID legacy pairs alone', () => {
  assert.doesNotThrow(() => validateClaudeToolResults(payload(model(call('a'), call('b')), user(result('b'), { text: 'message' }, result('a')))));
  assert.doesNotThrow(() => validateClaudeToolResults(payload(model(call()), user(result()))));
  assert.doesNotThrow(() => validateClaudeToolResults(payload(model(call('a'), call()), user(result('a'), result()))));
});

test('rejects missing, displaced, duplicate and unexpected identifiable results safely', () => {
  const cases = [
    payload(model(call('secret-id')), user({ text: 'missing' })),
    payload(model(call('secret-id')), user({ text: 'interruption' }), user(result('secret-id'))),
    payload(model(call('secret-id')), user(result('secret-id'), result('secret-id'))),
    payload(model(call('secret-id'), call('secret-id')), user(result('secret-id'))),
    payload(model(call('secret-id')), user(result('secret-id'), result('unexpected'))),
    payload(user(result('unexpected'))),
  ];
  for (const item of cases) assert.throws(() => validateClaudeToolResults(item), (cause: Error) => cause.message === error);
});
