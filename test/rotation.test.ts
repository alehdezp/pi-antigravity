import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { createRotatingStream } from '../src/rotation.ts';
import type { RotationPool } from '../src/rotation.ts';
import type { Api, AssistantMessage, AssistantMessageEvent, Model, SimpleStreamOptions, TranscriptContext } from '@earendil-works/pi-ai';
import { VaultDomainError } from '../src/store.ts';

const model = { id: 'model-one', api: 'test', provider: 'test' } as Model<Api>;
const context = { messages: [] } as unknown as TranscriptContext;
function message(errorMessage?: string): AssistantMessage {
  return { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: errorMessage ? 'error' : 'stop', errorMessage, timestamp: Date.now() };
}
const quota = (extra: object = {}) => `Antigravity request to v1internal:streamGenerateContent?alt=sse failed (429): ${JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exhausted', ...extra } })}`;
function fixture(ids = ['a', 'b']) {
  const calls: string[] = [], acquired: Array<{ model: string; tried: string[] }> = [], marked: Array<{ id: string; model: string; until: number }> = [], closed: string[] = [];
  let enabled = true;
  const pool: RotationPool = {
    rotationEnabled: () => enabled,
    async acquire(model, tried) {
      acquired.push({ model, tried: [...tried] }); const id = ids.find(id => !tried.has(id)); if (!id) throw Error('secret in failure');
      const apiKey = JSON.stringify({ token: `secret-${id}`, refresh: `refresh-${id}` });
      return { id, apiKey, credential: { access: apiKey, refresh: `refresh-${id}`, expires: Date.now() + 3_600_000 } };
    },
    async exhausted(id, model, until) { marked.push({ id, model, until }); },
    async closed(id) { closed.push(id); },
    async activate() {},
  };
  function originalFactory(make: (id: string) => AssistantMessageEvent[]) {
    return (_model: Model<Api>, _context: TranscriptContext, options?: SimpleStreamOptions) => {
      const id = JSON.parse(options!.apiKey!).token.slice(-1); calls.push(id);
      const stream = createAssistantMessageEventStream();
      for (const event of make(id)) stream.push(event);
      stream.end(); return stream;
    };
  }
  return { pool, calls, acquired, marked, closed, originalFactory, disable: () => { enabled = false; } };
}
const start = (m = message()): AssistantMessageEvent => ({ type: 'start', partial: m });
const done = (): AssistantMessageEvent => ({ type: 'done', reason: 'stop', message: message() });
const error = (text: string): AssistantMessageEvent => ({ type: 'error', reason: 'error', error: message(text) });
async function collect(stream: AsyncIterable<AssistantMessageEvent>) { const events = []; for await (const e of stream) events.push(e); return events; }

test('success forwards options, hooks, context and stream events', async () => {
  const f = fixture(); const hook = () => {}; const opts = { onPayload: hook } as SimpleStreamOptions;
  const original = (m: Model<Api>, c: TranscriptContext, o?: SimpleStreamOptions) => { assert.equal(m, model); assert.equal(c, context); assert.equal(o?.onPayload, hook); assert.match(o!.apiKey!, /secret-a/); const s = createAssistantMessageEventStream(); s.push(start()); s.push(done()); s.end(); return s; };
  const events = await collect(createRotatingStream(original, f.pool, createAssistantMessageEventStream)(model, context, opts));
  assert.deepEqual(events.map(e => e.type), ['start', 'done']); assert.equal(f.marked.length, 0);
});
test('quota rotates once with stable account identities and preserves model', async () => {
  const f = fixture(); const before = Date.now();
  const retry = quota({ details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '12s' }] });
  const run = createRotatingStream(f.originalFactory(id => [start(), id === 'a' ? error(retry) : done()]), f.pool, createAssistantMessageEventStream);
  const events = await collect(run({ ...model, id: 'different-model' }, context));
  assert.deepEqual(events.map(e => e.type), ['start', 'done']); assert.deepEqual(f.calls, ['a', 'b']);
  assert.deepEqual(f.acquired.map(x => x.tried), [[], ['a']]); assert.equal(f.marked[0].model, 'different-model'); assert.ok(f.marked[0].until >= before + 12000 && f.marked[0].until < Date.now() + 13000);
});
test('the provider\'s real pretty-printed quota body with its trailing newline rotates (Nov 2)', async () => {
  const f = fixture();
  const body = { error: { code: 429, message: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 36h56m37s.', status: 'RESOURCE_EXHAUSTED', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'QUOTA_EXHAUSTED', domain: 'cloudcode-pa.googleapis.com' }, { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '132953.228327389s' }] } };
  const real = `Antigravity request to v1internal:streamGenerateContent?alt=sse failed (429): ${JSON.stringify(body, null, 2)}\n`;
  const events = await collect(createRotatingStream(f.originalFactory(id => [start(), id === 'a' ? error(real) : done()]), f.pool, createAssistantMessageEventStream)(model, context));
  assert.deepEqual(events.map(e => e.type), ['start', 'done']); assert.deepEqual(f.calls, ['a', 'b']);
  assert.ok(f.marked[0].until >= Date.now() + 132_000_000);
});
test('all exhausted and rotation disabled still persist cooldown and terminate', async () => {
  for (const disabled of [false, true]) {
    const f = fixture(); if (disabled) f.disable();
    const events = await collect(createRotatingStream(f.originalFactory(() => [start(), error(quota())]), f.pool, createAssistantMessageEventStream)(model, context));
    assert.deepEqual(events.map(e => e.type), ['start', 'error']); assert.equal(f.calls.length, disabled ? 1 : 2); assert.equal(f.marked.length, f.calls.length);
    assert.ok(f.marked[0].until >= Date.now() + 299000);
  }
});
test('generic errors do not rotate', async () => {
  for (const text of ['rate limit 429', quota({ message: 'Service capacity unavailable' }), 'Antigravity request to v1internal:streamGenerateContent?alt=sse failed (400): {}', 'Antigravity request to v1internal:streamGenerateContent?alt=sse failed (403): {}', 'Antigravity request to v1internal:streamGenerateContent?alt=sse failed (500): {}', 'network error']) {
    const f = fixture(); const events = await collect(createRotatingStream(f.originalFactory(() => [start(), error(text)]), f.pool, createAssistantMessageEventStream)(model, context));
    assert.deepEqual(events.map(e => e.type), ['start', 'error']); assert.equal(f.calls.length, 1); assert.equal(f.marked.length, 0);
  }
});
test('an account Google closed is saved as closed and stops immediately without chain-burning other accounts', async () => {
  const body = { error: { code: 403, message: 'This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product.', status: 'PERMISSION_DENIED', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'TOS_VIOLATION', domain: 'cloudcode-pa.googleapis.com', metadata: { uiMessage: 'true' } }] } };
  const real = `Antigravity request to v1internal:streamGenerateContent?alt=sse failed (403): ${JSON.stringify(body, null, 2)}\n`;
  const f = fixture(['a', 'b', 'c']);
  const events = await collect(createRotatingStream(f.originalFactory(id => [start(), id === 'a' ? error(real) : done()]), f.pool, createAssistantMessageEventStream)(model, context));
  assert.deepEqual(events.map(e => e.type), ['start', 'error']);
  assert.deepEqual(f.calls, ['a']);
  assert.deepEqual(f.closed, ['a']);
  assert.equal(f.marked.length, 0);
  assert.match(events[1].type === 'error' ? events[1].error.errorMessage ?? '' : '', /TOS_VIOLATION/);
  assert.match(events[1].type === 'error' ? events[1].error.errorMessage ?? '' : '', /automatic failover stopped/i);
  assert.match(events[1].type === 'error' ? events[1].error.errorMessage ?? '' : '', /account is suspended/i);
  // Rotation off behaves identically: closed once, nothing else tried.
  const off = fixture(); off.disable();
  await collect(createRotatingStream(off.originalFactory(() => [start(), error(real)]), off.pool, createAssistantMessageEventStream)(model, context));
  assert.deepEqual(off.calls, ['a']); assert.deepEqual(off.closed, ['a']);
});
test('thinking, text, and tool starts commit the attempt', async () => {
  for (const type of ['thinking_start', 'text_start', 'toolcall_start'] as const) {
    const f = fixture(); const event = { type, contentIndex: 0, partial: message() } as AssistantMessageEvent;
    const events = await collect(createRotatingStream(f.originalFactory(() => [start(), event, error(quota())]), f.pool, createAssistantMessageEventStream)(model, context));
    assert.deepEqual(events.map(e => e.type), ['start', type, 'error']); assert.equal(f.calls.length, 1); assert.equal(f.marked.length, 1);
  }
});
test('abort does not acquire or retry', async () => {
  const f = fixture(); const controller = new AbortController(); controller.abort();
  const events = await collect(createRotatingStream(f.originalFactory(() => [start(), done()]), f.pool, createAssistantMessageEventStream)(model, context, { signal: controller.signal }));
  assert.deepEqual(events.map(e => e.type), ['start', 'error']); assert.equal(f.calls.length, 0); assert.equal(events[1].type === 'error' && events[1].reason, 'aborted');
});
test('errors redact credential fields and thrown failures are safe', async () => {
  const f = fixture(); const events = await collect(createRotatingStream(f.originalFactory(() => [start(), error('bad secret-a refresh-a')]), f.pool, createAssistantMessageEventStream)(model, context));
  assert.doesNotMatch(JSON.stringify(events), /secret-a|refresh-a/);
  const broken = () => { throw Error('secret-a'); };
  const failed = await collect(createRotatingStream(broken, f.pool, createAssistantMessageEventStream)(model, context));
  assert.deepEqual(failed.map(e => e.type), ['start', 'error']); assert.doesNotMatch(JSON.stringify(failed), /secret-a/);
});
test('empty pool fails closed and missing terminal becomes an error', async () => {
  const f = fixture([]); let called = false;
  const empty = await collect(createRotatingStream(() => { called = true; return createAssistantMessageEventStream(); }, f.pool, createAssistantMessageEventStream)(model, context));
  assert.equal(called, false); assert.deepEqual(empty.map(e => e.type), ['start', 'error']);
  const g = fixture(); const events = await collect(createRotatingStream(g.originalFactory(() => [start()]), g.pool, createAssistantMessageEventStream)(model, context));
  assert.deepEqual(events.map(e => e.type), ['start', 'error']);
});

test('buffered provider start sharing the terminal message does not expose secrets', async () => {
  const f = fixture();
  const original = () => {
    const stream = createAssistantMessageEventStream();
    const shared = message();
    stream.push(start(shared));
    shared.errorMessage = 'failure secret-a refresh-a';
    stream.push({ type: 'error', reason: 'error', error: shared });
    stream.end();
    return stream;
  };
  const events = await collect(createRotatingStream(original, f.pool, createAssistantMessageEventStream)(model, context));
  assert.doesNotMatch(JSON.stringify(events), /secret-a|refresh-a/);
});

test('the provider resolver skips unsupported accounts before any payload, generation or cooldown', async () => {
  const f = fixture();
  const original = f.originalFactory(id => id === 'a' ? [start(), error('Unknown model "model-one". Run /antigravity refresh, then pick a current model.')] : [start(), done()]);
  const run = createRotatingStream(original, f.pool, createAssistantMessageEventStream, async account => {
    assert.equal(account.credential.access, account.apiKey);
    return original;
  });
  const events = await collect(run(model, context));
  assert.deepEqual(f.calls, ['a', 'b']); assert.deepEqual(f.marked, []);
  assert.deepEqual(events.map(e => e.type), ['start', 'done']);
});

test('catalog failures and cancellation do not generate or rotate and never leak their error', async () => {
  for (const abort of [false, true]) {
    const f = fixture(); const controller = new AbortController();
    const original = f.originalFactory(() => [start(), done()]);
    const run = createRotatingStream(original, f.pool, createAssistantMessageEventStream, async () => {
      if (abort) { controller.abort(); return original; }
      throw Error('secret-a refresh-a');
    });
    const events = await collect(run(model, context, { signal: controller.signal }));
    assert.deepEqual(f.calls, []); assert.equal(f.acquired.length, 1);
    assert.deepEqual(events.map(e => e.type), ['start', 'error']);
    assert.equal(events[1].type === 'error' && events[1].reason, abort ? 'aborted' : 'error');
    assert.doesNotMatch(JSON.stringify(events), /secret-a|refresh-a/);
  }
});

test('an unknown-model message after payload entry is never replayed', async () => {
  const unknown = 'Unknown model "model-one". Run /antigravity refresh, then pick a current model.';
  for (const hookThrows of [false, true]) {
    const f = fixture(); let payloads = 0;
    const original = (m: Model<Api>, _context: TranscriptContext, options?: SimpleStreamOptions) => {
      f.calls.push('attempt'); const stream = createAssistantMessageEventStream(); stream.push(start());
      void (async () => {
        try { await options?.onPayload?.({}, m); stream.push(error(unknown)); }
        catch (cause) { stream.push(error(cause instanceof Error ? cause.message : 'failed')); }
        stream.end();
      })();
      return stream;
    };
    const run = createRotatingStream(original, f.pool, createAssistantMessageEventStream, async () => original);
    const events = await collect(run(model, context, { onPayload() { payloads++; if (hookThrows) throw Error(unknown); } }));
    assert.deepEqual(f.calls, ['attempt']); assert.equal(payloads, 1); assert.equal(f.acquired.length, 1);
    assert.deepEqual(f.marked, []); assert.deepEqual(events.map(e => e.type), ['start', 'error']);
  }
});

test('confirmed quota failures try every compatible account before returning a clear redacted error', async () => {
  const f = fixture(['a', 'b', 'c']);
  const run = createRotatingStream(f.originalFactory(() => [start(), error(quota({ details: [{ note: 'secret-b refresh-b' }] }))]), f.pool, createAssistantMessageEventStream);
  const events = await collect(run(model, context));
  assert.deepEqual(f.calls, ['a', 'b', 'c']);
  assert.deepEqual(f.marked.map(({ id, model }) => [id, model]), [['a', model.id], ['b', model.id], ['c', model.id]]);
  assert.deepEqual(events.map(e => e.type), ['start', 'error']);
  assert.match(events[1].type === 'error' ? events[1].error.errorMessage! : '', /quota|exhausted/i);
  assert.doesNotMatch(JSON.stringify(events), /secret-|refresh-/);
});

test('incompatible and pre-payload unknown-model candidates are skipped cleanly across the whole pool', async () => {
  const f = fixture(['a', 'b', 'c', 'd', 'e']);
  const original = f.originalFactory(id => id === 'c'
    ? [start(), error('Unknown model "model-one". Run /antigravity refresh, then pick a current model.')]
    : [start(), error(quota())]);
  const prepared: string[] = [];
  const run = createRotatingStream(original, f.pool, createAssistantMessageEventStream, async account => {
    prepared.push(account.id);
    return account.id === 'b' ? undefined : original;
  });
  const events = await collect(run(model, context));
  assert.deepEqual(prepared, ['a', 'b', 'c', 'd', 'e']);
  assert.deepEqual(f.calls, ['a', 'c', 'd', 'e']); // c fails before the provider reaches a payload
  assert.deepEqual(f.marked.map(x => x.id), ['a', 'd', 'e']);
  assert.equal(events.at(-1)?.type, 'error');
});

test('cancellation during incompatible preparation wins over rotation-off errors', async () => {
  const f = fixture(); f.disable();
  const controller = new AbortController();
  const original = f.originalFactory(() => [start(), done()]);
  const run = createRotatingStream(original, f.pool, createAssistantMessageEventStream, async () => { controller.abort(); return undefined; });
  const events = await collect(run(model, context, { signal: controller.signal }));
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.marked, []);
  assert.equal(events[1].type === 'error' && events[1].reason, 'aborted');
});

test('the latest explicit quota deadline wins over a short retry hint', async () => {
  const f = fixture(); f.disable(); const now = Date.now();
  const resetTime = new Date(now + 3_600_000).toISOString();
  const events = await collect(createRotatingStream(f.originalFactory(() => [start(), error(quota({ resetTime, details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '1s' }] }))]), f.pool, createAssistantMessageEventStream)(model, context));
  assert.deepEqual(events.map(e => e.type), ['start', 'error']);
  assert.equal(f.marked[0].until, Date.parse(resetTime));
});

test('generic throttling and malformed quota responses never poison account eligibility', async () => {
  for (const body of [
    { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Rate limit exceeded', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'RATE_LIMIT_EXCEEDED' }] },
    { code: 503, status: 'UNAVAILABLE', message: 'Quota exhausted' },
    { code: 429, status: 'UNAVAILABLE', message: 'Quota exhausted' },
  ]) {
    const f = fixture();
    const text = `Antigravity request to v1internal:streamGenerateContent?alt=sse failed (429): ${JSON.stringify({ error: body })}`;
    await collect(createRotatingStream(f.originalFactory(() => [start(), error(text)]), f.pool, createAssistantMessageEventStream)(model, context));
    assert.deepEqual(f.calls, ['a']); assert.deepEqual(f.marked, []);
  }
});

test('safe pool diagnostics retain the earliest recorded retry, but unknown exceptions stay hidden', async () => {
  const f = fixture();
  f.pool.acquire = async () => { throw new VaultDomainError('No eligible Antigravity account for this request. Earliest recorded retry: 2026-12-01T00:00:00.000Z.'); };
  const events = await collect(createRotatingStream(f.originalFactory(() => [start(), done()]), f.pool, createAssistantMessageEventStream)(model, context));
  assert.match(events[1].type === 'error' ? events[1].error.errorMessage! : '', /Earliest recorded retry: 2026-12-01/);
  f.pool.acquire = async () => { throw new Error('untrusted secret-a refresh-a'); };
  const unknown = await collect(createRotatingStream(f.originalFactory(() => [start(), done()]), f.pool, createAssistantMessageEventStream)(model, context));
  assert.equal(unknown[1].type === 'error' && unknown[1].error.errorMessage, 'No eligible Antigravity account is available');
  assert.deepEqual(f.calls, []);
});

test('a failed cooldown write preserves the quota diagnostic and stops without fallback', async () => {
  for (const partial of [false, true]) {
    const f = fixture();
    f.pool.exhausted = async () => { throw new Error('untrusted secret-a refresh-a'); };
    const events = await collect(createRotatingStream(f.originalFactory(() => [start(), ...(partial ? [{ type: 'text_start', contentIndex: 0, partial: message() } as AssistantMessageEvent] : []), error(quota())]), f.pool, createAssistantMessageEventStream)(model, context));
    assert.deepEqual(f.calls, ['a']);
    assert.deepEqual(events.map(event => event.type), partial ? ['start', 'text_start', 'error'] : ['start', 'error']);
    const last = events.at(-1);
    assert.equal(last?.type, 'error');
    if (last?.type === 'error') {
      assert.match(last.error.errorMessage!, /Quota exhausted/);
      assert.match(last.error.errorMessage!, /Quota cooldown could not be saved; no fallback was attempted/);
      assert.doesNotMatch(last.error.errorMessage!, /secret-a|refresh-a|untrusted/);
    }
  }
});
