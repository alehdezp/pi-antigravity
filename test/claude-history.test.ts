import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ModelRuntime, type ExtensionAPI, type ProviderConfig } from '@earendil-works/pi-coding-agent';
import { normalizeContext, type Api, type Model } from '@earendil-works/pi-ai';
import { installAccounts } from '../index.ts';
import { AccountPool } from '../src/pool.ts';
import { Vault } from '../src/store.ts';

type Part = { functionCall?: { id: string }; functionResponse?: { id: string; response: unknown } };
type Payload = { request: { contents: { role: string; parts: Part[] }[]; labels: Record<string, string> } };

for (const scenario of ['single', 'parallel', 'missing', 'missing-thinking', 'partial', 'interrupted', 'transition', 'aborted', 'observed-branch', 'hook-removed'] as const) for (const replacement of [false, true]) test(`Claude result adjacency; scenario=${scenario}, payload replacement=${replacement}`, async t => {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'ag-claude-history-')));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const credential = { access: JSON.stringify({ token: 'fake-history', projectId: 'fake-history' }), refresh: 'fake-refresh', expires: Date.now() + 3_600_000 };
  const authPath = join(directory, 'auth.json');
  writeFileSync(authPath, JSON.stringify({ antigravity: { type: 'oauth', ...credential } }), { mode: 0o600 });
  const runtime = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  const vault = new Vault(join(directory, 'antigravity-accounts', 'vault.db'));
  const pool = new AccountPool(vault, async c => c);
  await pool.remember(credential, { subject: 'history', label: 'history@example.invalid' });
  if (scenario === 'hook-removed') await pool.remember({ ...credential, refresh: 'fake-refresh-second' }, { subject: 'second', label: 'second@example.invalid' });
  installAccounts({ registerProvider: (name: string, config: ProviderConfig) => runtime.registerProvider(name, config), registerCommand() {}, registerTool() {}, on() { return () => {}; } } as unknown as ExtensionAPI, undefined, directory);
  const id = 'claude-opus-5-5';
  const model = { id, name: id, api: 'antigravity-api', provider: 'antigravity', reasoning: true, input: ['text'], contextWindow: 200000, maxTokens: 128000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as Model<Api>;
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const context = normalizeContext({ messages: [
    { role: 'user', content: 'Read both fixtures.', timestamp: 1 },
    { role: 'assistant', api: model.api, provider: model.provider, model: id, timestamp: 2, stopReason: 'toolUse', usage, content: [
      { type: 'toolCall', id: 'toolu_history_A', name: 'read', arguments: { path: 'A' } },
      { type: 'toolCall', id: 'toolu_history_B', name: 'read', arguments: { path: 'B' } },
    ] },
    { role: 'toolResult', toolCallId: 'toolu_history_A', toolName: 'read', content: [{ type: 'text', text: 'original A' }], isError: false, timestamp: 3 },
    { role: 'toolResult', toolCallId: 'toolu_history_B', toolName: 'read', content: [{ type: 'text', text: 'original B failure' }], isError: true, timestamp: 4 },
  ] });
  if (scenario === 'single' || scenario === 'missing' || scenario === 'missing-thinking' || scenario === 'interrupted' || scenario === 'transition' || scenario === 'aborted') {
    context.messages = context.messages.filter(message => message.role !== 'toolResult' || message.toolCallId !== 'toolu_history_B');
    const assistant = context.messages.find(message => message.role === 'assistant');
    if (assistant?.role === 'assistant') assistant.content = assistant.content.filter(block => block.type !== 'toolCall' || block.id !== 'toolu_history_B');
  }
  if (scenario === 'missing' || scenario === 'missing-thinking' || scenario === 'interrupted' || scenario === 'transition') context.messages = context.messages.filter(message => message.role !== 'toolResult');
  if (scenario === 'partial') context.messages = context.messages.filter(message => message.role !== 'toolResult' || message.toolCallId !== 'toolu_history_B');
  if (scenario === 'interrupted') context.messages.push({ role: 'user', content: 'Continue', timestamp: 5 });
  if (scenario === 'transition') {
    const assistant = context.messages.find(message => message.role === 'assistant');
    if (assistant?.role === 'assistant') { assistant.provider = 'other-provider'; assistant.model = 'other-model'; }
  }
  if (scenario === 'aborted') {
    const assistant = context.messages.find(message => message.role === 'assistant');
    if (assistant?.role === 'assistant') context.messages.splice(2, 0, { ...assistant, stopReason: 'aborted', content: [{ type: 'text', text: 'incomplete' }] });
  }
  if (scenario === 'observed-branch') {
    const source = context.messages.find(message => message.role === 'assistant')!;
    assert.equal(source.role, 'assistant');
    const user = context.messages[0]!;
    context.messages = [user];
    for (let turn = 0; turn < 13; turn++) {
      const ids = turn === 2 ? [`fixture_${turn}_a`, `fixture_${turn}_b`] : [`fixture_${turn}`];
      context.messages.push({ ...source, content: ids.map(callId => ({ type: 'toolCall' as const, id: callId, name: 'read', arguments: {} })) });
      for (const callId of ids) context.messages.push({ role: 'toolResult', toolCallId: callId, toolName: 'read', content: [{ type: 'text', text: 'sanitized genuine result' }], isError: false, timestamp: 3 });
    }
    assert.equal(context.messages.length, 28);
  }
  if (scenario === 'missing-thinking') {
    const assistant = context.messages.find(message => message.role === 'assistant');
    if (assistant?.role === 'assistant') context.messages.push({ ...assistant, stopReason: 'stop', content: [{ type: 'thinking', thinking: 'unsigned continuation' }] });
  }
  const before = JSON.stringify(context);
  let catalogs = 0;
  let generations = 0;
  let contents: Payload['request']['contents'] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith('/v1internal:fetchAvailableModels')) { catalogs++; return Response.json({ models: { [id]: { model: 'FAKE_CLAUDE', displayName: id, maxTokens: 200000, maxOutputTokens: 128000, supportsThinking: true } } }); }
    assert.ok(String(url).endsWith('/v1internal:streamGenerateContent?alt=sse'));
    generations++;
    const body = JSON.parse(String(init?.body)) as Payload;
    contents = body.request.contents;
    assert.equal(body.request.labels.history_hook, 'preserved');
    for (let index = 0; index < contents.length; index++) {
      const calls = contents[index]!.parts.filter(p => p.functionCall).map(p => p.functionCall!.id);
      if (!calls.length) continue;
      const results = contents[index + 1]?.parts.filter(p => p.functionResponse).map(p => p.functionResponse!.id) ?? [];
      if (!calls.every(call => results.includes(call))) return Response.json({ error: { code: 400, status: 'INVALID_ARGUMENT', message: 'tool_use ids were found without tool_result blocks immediately after' } }, { status: 400 });
    }
    return new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"OK"}]},"finishReason":"STOP"}]}}\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  });
  await runtime.refresh({ providers: ['antigravity'], allowNetwork: true, force: true });
  const result = await runtime.streamSimple(model, context, { maxTokens: 8192, onPayload(payload) {
    const body = replacement ? structuredClone(payload) as Payload : payload as Payload;
    body.request.labels.history_hook = 'preserved';
    if (scenario === 'hook-removed') body.request.contents = body.request.contents.filter(content => !content.parts.some(part => part.functionResponse));
    return replacement ? body : undefined;
  } }).result();
  if (scenario === 'hook-removed') {
    assert.equal(result.stopReason, 'error');
    assert.equal(result.errorMessage, 'Antigravity Claude request blocked locally: tool calls and results are not an immediate, one-to-one match.');
    assert.equal(generations, 0, 'invalid hook output must never be dispatched');
    assert.equal(catalogs, 2, 'local validation failure must not rotate to the second account');
    assert.equal(JSON.stringify(context), before);
    return;
  }
  assert.equal(result.stopReason, 'stop', result.errorMessage);
  assert.equal(generations, 1, '400 must not be replayed on another account');
  assert.equal(JSON.stringify(context), before, 'saved/caller history must not change');
  const results = contents.flatMap(c => c.parts).filter(p => p.functionResponse).map(p => p.functionResponse!);
  if (scenario === 'observed-branch') {
    assert.equal(results.length, 14);
    assert.equal(results.at(-1)!.id, 'fixture_12');
    assert.match(JSON.stringify(results.at(-1)!.response), /sanitized genuine result/);
  } else {
    assert.deepEqual(results.map(r => r.id), scenario === 'parallel' || scenario === 'partial' ? ['toolu_history_A', 'toolu_history_B'] : ['toolu_history_A']);
    if (scenario === 'missing' || scenario === 'missing-thinking' || scenario === 'interrupted' || scenario === 'transition') assert.match(JSON.stringify(results[0]!.response), /Tool result unavailable; whether the tool executed is unknown/);
    else assert.match(JSON.stringify(results[0]!.response), /original A/);
    if (scenario === 'parallel') assert.match(JSON.stringify(results[1]!.response), /original B failure/);
    if (scenario === 'partial') assert.match(JSON.stringify(results[1]!.response), /Tool result unavailable; whether the tool executed is unknown/);
  }
});
