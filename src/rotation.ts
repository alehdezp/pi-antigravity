import type { Api, AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream, Model, SimpleStreamOptions, TranscriptContext } from '@earendil-works/pi-ai';
import type { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import { VaultDomainError, type Credentials } from './store.ts';

type AcquiredAccount = { id: string; apiKey: string; credential: Credentials; selectionAtAcquire?: string };

export interface RotationPool {
  acquire(modelId: string, tried: ReadonlySet<string>, signal?: AbortSignal, activate?: boolean): Promise<AcquiredAccount>;
  activate(id: string, selectionAtAcquire: string | undefined, signal?: AbortSignal): Promise<void>;
  exhausted(id: string, modelId: string, until: number): Promise<void>;
  closed(id: string): Promise<void>;
  rotationEnabled(): boolean;
}

type Stream = (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) => AssistantMessageEventStream;

// Only the installed provider's HTTP envelope is eligible, never arbitrary generated text.
function quotaUntil(message: string | undefined): number | undefined {
  const match = message?.match(/^Antigravity request to v1internal:streamGenerateContent\?alt=sse failed \(429\): (\{[\s\S]*\})\s*$/);
  if (!match) return;
  try {
    const body = JSON.parse(match[1]);
    const error = body?.error;
    if (error?.code !== 429 || error?.status !== 'RESOURCE_EXHAUSTED') return;
    const details = Array.isArray(error.details) ? error.details : [];
    const specificReason = details.some((detail: unknown) => {
      if (!detail || typeof detail !== 'object') return false;
      const value = detail as Record<string, unknown>;
      return typeof value['@type'] === 'string' && value['@type'].endsWith('/google.rpc.ErrorInfo') && typeof value.reason === 'string' && /^(QUOTA_EXHAUSTED|QUOTA_EXCEEDED)$/.test(value.reason);
    });
    const specificMessage = typeof error.message === 'string' && (/\b(?:quota (?:has been |is )?(?:exhausted|exceeded)|exhausted (?:your |the )?quota|exceeded (?:your |the )?quota)\b/i.test(error.message) || /exhausted your capacity on this model[\s\S]*your quota will reset/i.test(error.message));
    if (!specificReason && !specificMessage) return;
    const now = Date.now();
    const deadlines: number[] = [];
    for (const detail of details) {
      if (typeof detail?.['@type'] === 'string' && detail['@type'].endsWith('/google.rpc.RetryInfo') && typeof detail.retryDelay === 'string') {
        const delay = detail.retryDelay.match(/^(\d+(?:\.\d+)?)s$/);
        if (delay && Number.isFinite(Number(delay[1])) && Number(delay[1]) > 0 && Number(delay[1]) * 1000 + now <= 8.64e15) deadlines.push(now + Number(delay[1]) * 1000);
      }
    }
    if (typeof error.resetTime === 'string') {
      const time = Date.parse(error.resetTime);
      if (Number.isFinite(time) && time > now) deadlines.push(time);
    }
    if (typeof error.message === 'string') {
      const reset = error.message.match(/\breset(?:s|ting)? (?:in|after)\s+((?:\d+(?:\.\d+)?\s*(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\s*)+)/i);
      if (reset) {
        let duration = 0;
        for (const item of reset[1].matchAll(/(\d+(?:\.\d+)?)\s*(hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)/gi)) {
          const unit = item[2].toLowerCase();
          duration += Number(item[1]) * (unit.startsWith('h') ? 3600000 : unit.startsWith('m') ? 60000 : 1000);
        }
        if (Number.isFinite(duration) && duration > 0 && now + duration <= 8.64e15) deadlines.push(now + duration);
      }
    }
    // A short RetryInfo delay must not override a later explicit quota reset.
    return deadlines.length ? Math.max(...deadlines) : now + 5 * 60_000;
  } catch { return; }
}

// Google closed this account itself (Nov 14: 403 PERMISSION_DENIED, reason TOS_VIOLATION). No retry on it can succeed.
function accountClosed(message: string | undefined): boolean {
  const match = message?.match(/^Antigravity request to v1internal:streamGenerateContent\?alt=sse failed \(403\): (\{[\s\S]*\})\s*$/);
  if (!match) return false;
  try {
    const error = JSON.parse(match[1])?.error;
    return error?.code === 403 && error?.status === 'PERMISSION_DENIED' && Array.isArray(error.details) && error.details.some((detail: unknown) => {
      if (!detail || typeof detail !== 'object') return false;
      const value = detail as Record<string, unknown>;
      return typeof value['@type'] === 'string' && value['@type'].endsWith('/google.rpc.ErrorInfo') && value.reason === 'TOS_VIOLATION';
    });
  } catch { return false; }
}

function secrets(apiKey: string): string[] {
  const values = [apiKey];
  try {
    const credential = JSON.parse(apiKey);
    for (const key of ['token', 'access_token', 'refresh_token', 'access', 'refresh']) {
      if (typeof credential?.[key] === 'string') values.push(credential[key]);
    }
  } catch { /* A plain token is itself the secret. */ }
  return values.filter(Boolean).sort((a, b) => b.length - a.length);
}

export function createRotatingStream(original: Stream, pool: RotationPool, makeStream: typeof createAssistantMessageEventStream, prepare?: (account: AcquiredAccount, model: Model<Api>, signal?: AbortSignal, reasoning?: SimpleStreamOptions['reasoning']) => Promise<Stream | undefined>): Stream {
  return (model, context, options) => {
    const output = makeStream();
    void (async () => {
      const tried = new Set<string>();
      const sensitive: string[] = [];
      let pendingStart: Extract<AssistantMessageEvent, { type: 'start' }> | undefined;
      let lastPartial: AssistantMessage | undefined;
      let started = false;
      let lastQuota: Extract<AssistantMessageEvent, { type: 'error' }> | undefined;
      let unavailable = false;
      const clean = (message: string) => sensitive.reduce((text, secret) => text.split(secret).join('[redacted]'), message);
      const start = () => {
        if (!started && pendingStart) {
          const partial = pendingStart.partial;
          output.push({ type: 'start', partial: { ...partial, errorMessage: partial.errorMessage === undefined ? undefined : clean(partial.errorMessage), rawStopReason: partial.rawStopReason === undefined ? undefined : clean(partial.rawStopReason) } });
          started = true;
        }
      };
      const finishError = (message: string, aborted = false) => {
        const partial: AssistantMessage = lastPartial ?? {
          role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: 'pending', timestamp: Date.now(),
        };
        if (!started && !pendingStart) pendingStart = { type: 'start', partial };
        start();
        const reason = aborted ? 'aborted' : 'error';
        output.push({ type: 'error', reason, error: { ...partial, stopReason: reason, errorMessage: clean(message), rawStopReason: undefined } });
        output.end();
      };
      try {
        while (true) {
          if (options?.signal?.aborted) { finishError('Request was aborted', true); return; }
          let account: AcquiredAccount;
          try { account = await pool.acquire(model.id, tried, options?.signal, !prepare); }
          catch (error) {
            if (options?.signal?.aborted) finishError('Request was aborted', true);
            else if (lastQuota) { start(); output.push(lastQuota); output.end(); }
            else if (error instanceof VaultDomainError) finishError(unavailable && error.message.startsWith('No eligible Antigravity account for this request.') ? `No eligible Antigravity account can serve "${model.id}" at the requested reasoning level. ${error.message}` : error.message);
            else finishError(unavailable ? `No eligible Antigravity account can serve "${model.id}". Some accounts do not offer it; check /ag-accounts for quota and selection.` : 'No eligible Antigravity account is available');
            return;
          }
          if (tried.has(account.id)) { finishError('No eligible Antigravity account is available'); return; }
          tried.add(account.id);
          sensitive.push(...secrets(account.apiKey));
          if (options?.signal?.aborted) { finishError('Request was aborted', true); return; }
          let stream = original;
          if (prepare) {
            try {
              const prepared = await prepare(account, model, options?.signal, options?.reasoning);
              if (options?.signal?.aborted) { finishError('Request was aborted', true); return; }
              if (!prepared) {
                unavailable = true;
                if (pool.rotationEnabled()) continue;
                finishError(`The selected Antigravity account does not offer "${model.id}" at the requested reasoning level. Select a compatible account with /ag-accounts.`);
                return;
              }
              stream = prepared;
            }
            catch {
              finishError(options?.signal?.aborted ? 'Request was aborted' : 'Could not load an account-specific Antigravity model catalog; no generation was sent for this account.', !!options?.signal?.aborted);
              return;
            }
          }
          if (options?.signal?.aborted) { finishError('Request was aborted', true); return; }
          pendingStart = undefined;
          let committed = false;
          let retry = false;
          let payloadReached = false;
          const streamOptions: SimpleStreamOptions = { ...options, apiKey: account.apiKey };
          if (prepare) streamOptions.onPayload = async (payload, selected) => {
            // Reaching this hook proves the pinned resolver accepted the model; no HTTP generation has run yet.
            payloadReached = true;
            try {
              await pool.activate(account.id, account.selectionAtAcquire, options?.signal);
              options?.signal?.throwIfAborted();
              return await options?.onPayload?.(payload, selected);
            } catch (error) {
              // A pre-dispatch hook error can imitate the provider's HTTP envelope; it is not quota evidence.
              throw new Error(`Antigravity pre-dispatch failed: ${error instanceof Error ? error.message : 'unknown error'}`);
            }
          };
          for await (const event of stream(model, context, streamOptions)) {
            if (event.type === 'start' && !committed) { pendingStart = event; lastPartial = event.partial; continue; }
            if (event.type === 'error') {
              lastPartial = event.error;
              if (prepare && !payloadReached && !committed && !options?.signal?.aborted && event.reason !== 'aborted' && /^Unknown model "[^"]+"\. Run \/antigravity refresh, then pick a current model\.$/.test(event.error.errorMessage ?? '')) {
                unavailable = true;
                lastPartial = { ...event.error, errorMessage: undefined, rawStopReason: undefined };
                pendingStart = { type: 'start', partial: lastPartial };
                if (pool.rotationEnabled()) { retry = true; break; }
                finishError(`The selected Antigravity account does not offer "${model.id}" at the requested reasoning level. Select a compatible account with /ag-accounts.`);
                return;
              }
              const until = !options?.signal?.aborted && event.reason !== 'aborted' ? quotaUntil(event.error.errorMessage) : undefined;
              const safeEvent: typeof event = { ...event, error: { ...event.error, errorMessage: event.error.errorMessage === undefined ? undefined : clean(event.error.errorMessage), rawStopReason: event.error.rawStopReason === undefined ? undefined : clean(event.error.rawStopReason) } };
              if (!options?.signal?.aborted && event.reason !== 'aborted' && accountClosed(event.error.errorMessage)) {
                // Stop immediately on TOS_VIOLATION: rotating the same turn onto healthy accounts risks chain-banning the pool.
                try { await pool.closed(account.id); } catch { /* Best-effort disable before surfacing Google's error. */ }
                const notice = `${safeEvent.error.errorMessage ?? 'Antigravity account closed by Google (ToS).'}\nThis Antigravity account is suspended by Google (ToS); automatic failover stopped so remaining accounts are not exposed to the same trigger.`;
                start();
                output.push({ ...safeEvent, error: { ...safeEvent.error, errorMessage: notice } });
                output.end(); return;
              }
              if (until !== undefined) {
                try { await pool.exhausted(account.id, model.id, until); }
                catch {
                  // Do not hide the quota failure or continue when shared depletion cannot be saved.
                  if (options?.signal?.aborted) { finishError('Request was aborted', true); return; }
                  start();
                  output.push({ ...safeEvent, error: { ...safeEvent.error, errorMessage: `${safeEvent.error.errorMessage ?? 'Antigravity quota exhausted'}\nQuota cooldown could not be saved; no fallback was attempted.` } });
                  output.end(); return;
                }
                // Remember depletion for the next turn, but never replay partial output or tools.
                if (committed) { start(); output.push(safeEvent); output.end(); return; }
                lastQuota = safeEvent;
                if (pool.rotationEnabled() && !options?.signal?.aborted) { retry = true; break; }
              }
              if (options?.signal?.aborted) { finishError('Request was aborted', true); return; }
              start(); output.push(safeEvent); output.end(); return;
            }
            if (event.type === 'done') { start(); output.push(event); output.end(); return; }
            committed = true;
            lastPartial = event.partial;
            start(); output.push(event);
          }
          if (retry) continue;
          finishError(options?.signal?.aborted ? 'Request was aborted' : 'Antigravity stream ended without a terminal event', !!options?.signal?.aborted);
          return;
        }
      } catch {
        finishError(options?.signal?.aborted ? 'Request was aborted' : 'Antigravity stream failed', !!options?.signal?.aborted);
      }
    })();
    return output;
  };
}
