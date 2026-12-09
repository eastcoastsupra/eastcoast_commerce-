import { readFileSync } from 'node:fs';
import { isBudgetLedgerStore, BudgetAdmissionError } from './budget-ledger-store.mjs';

const sessions = new WeakSet();
let processSession = null;
const fail = code => { throw new BudgetAdmissionError(code); };
export const isBudgetSession = value => sessions.has(value);
export const currentBudgetSession = () => processSession;
export function registerBudgetSession(session) {
  if (!sessions.has(session) || processSession !== null && processSession !== session) fail('BUDGET_PROCESS_SESSION_CONFLICT');
  processSession = session; return session;
}
export function processBudgetRequired() {
  let policy, host;
  try { policy = JSON.parse(readFileSync(new URL('../../config/turn14-budget-policy.json', import.meta.url), 'utf8'));
    host = JSON.parse(readFileSync(new URL('../../config/turn14-budget-host.json', import.meta.url), 'utf8')); }
  catch { fail('BUDGET_SOURCE_CONFIG_REQUIRED'); }
  if (typeof policy.enabled !== 'boolean' || typeof host.enabled !== 'boolean' || policy.enabled !== host.enabled) fail('BUDGET_SOURCE_CONFIG_INCONSISTENT');
  return policy.enabled;
}
export function assertBudgetSession(session) {
  if (session !== null && !sessions.has(session)) fail('BUDGET_OPAQUE_SESSION_REQUIRED');
  if (session === null && processBudgetRequired()) fail('BUDGET_PROCESS_ADMISSION_REQUIRED');
  return session;
}
const route = ({ method, url } = {}) => {
  let parsed; try { parsed = new URL(url); } catch { fail('BUDGET_SUPPLIER_ROUTE_REJECTED'); }
  const documentation = method === 'GET' && !parsed.search && new Set(['https://api.turn14.com/',
    'https://turn14.com/api_settings.php','https://www.turn14.com/options.php']).has(parsed.href);
  if (parsed.username || parsed.password || parsed.hash || !(documentation || parsed.origin === 'https://api.turn14.com' &&
      (method === 'GET' && parsed.pathname.startsWith('/v1/') || method === 'POST' && parsed.pathname === '/v1/token' && !parsed.search))) fail('BUDGET_SUPPLIER_ROUTE_REJECTED');
  return { method, path: parsed.pathname }; // No credentials, query values or response data enter the budget journal.
};

/** A grant already charges its full allowance durably. Synchronous local
 * consumption can therefore immediately precede fetch without another await.
 * Process restart cannot reuse a nonce/ordinal; unused/unknown starts stay charged. */
export async function createBudgetSession({ store, owner = store?.owner, maxStartsPerChunk = 200,
  monotonicNow = () => performance.now(), sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), record = async () => {} } = {}) {
  if (!isBudgetLedgerStore(store) || JSON.stringify(owner) !== JSON.stringify(store.owner) ||
      !Number.isSafeInteger(maxStartsPerChunk) || maxStartsPerChunk < 1 || maxStartsPerChunk > store.policy.maxChunkStarts ||
      typeof monotonicNow !== 'function' || typeof sleep !== 'function' || typeof record !== 'function') fail('BUDGET_SESSION_CONTEXT_INVALID');
  let current = null, stopped = null, closed = false, total = 0, lastClock = null, lastConsumed = null, serialized = Promise.resolve();
  const clock = () => { const n = monotonicNow(); if (!Number.isFinite(n) || n < 0 || lastClock !== null && n < lastClock) fail('BUDGET_MONOTONIC_CLOCK_INVALID'); lastClock = n; return n; };
  const events = [];
  const save = async event => { const e = { schemaVersion: 1, purpose: 'known-repository-supplier-budget-event', scopeMode: 'two-known-repositories-only',
    globalAccountBudgetVerified: false, owner, ...event }; events.push(e); await record(structuredClone(e)); };
  async function renew() {
    const granted = await store.reserve(maxStartsPerChunk);
    current = { ...granted, consumed: 0 };
    await save({ event: 'reservation-acknowledged', chunkId: granted.reservation.chunkId, maxStarts: granted.reservation.maxStarts,
      notBeforeMs: granted.reservation.notBeforeMs, notAfterMs: granted.reservation.notAfterMs, ledgerSha256: granted.ledgerSha256,
      responseReconciled: granted.reconciledResponse,...(typeof store.githubUsage==='function'?{githubUsage:store.githubUsage()}:{} ) });
  }
  // Admission of the initial chunk happens before a caller constructs its
  // supplier client/commerce engine, so a known empty budget cannot advance it.
  await renew();
  const session = Object.freeze({
    async prepareAttempt(input) {
      route(input);
      const task = serialized.then(async () => {
        if (closed) fail('BUDGET_SESSION_CLOSED'); if (stopped) throw stopped;
        let at;
        try { at = store.nowInterval(); } catch (error) {
          if(error?.code!=='BUDGET_CLOCK_ANCHOR_EXPIRED'||typeof store.refreshClock!=='function')throw error;
          await store.refreshClock();at=store.nowInterval();
        }
        if (!current || current.consumed >= current.reservation.maxStarts || at.latestMs >= current.reservation.notAfterMs) await renew();
        at = store.nowInterval();
        while (at.earliestMs < current.reservation.notBeforeMs) {
          const wait = current.reservation.notBeforeMs - at.earliestMs;
          if (wait > store.policy.maxGrantDurationMs) fail('BUDGET_GRANT_START_WINDOW_UNUSABLE');
          const before = clock(); await sleep(wait); if (clock() < before) fail('BUDGET_MONOTONIC_CLOCK_INVALID'); at = store.nowInterval();
        }
        if (at.latestMs >= current.reservation.notAfterMs) fail('BUDGET_RESERVATION_EXPIRED');
      }).catch(error => { stopped = error instanceof BudgetAdmissionError ? error : new BudgetAdmissionError(error.code || 'BUDGET_ADMISSION_STOPPED'); throw stopped; });
      serialized = task.catch(()=>{}); return task;
    },
    consumeNow(input) {
      route(input); if (closed) fail('BUDGET_SESSION_CLOSED'); if (stopped) throw stopped;
      const at = store.nowInterval(), mono = clock();
      if (!current || current.consumed >= current.reservation.maxStarts || at.earliestMs < current.reservation.notBeforeMs || at.latestMs >= current.reservation.notAfterMs) fail('BUDGET_SYNC_ADMISSION_UNAVAILABLE');
      if (lastConsumed !== null && mono - lastConsumed < 1500) fail('BUDGET_PHYSICAL_SPACING_REQUIRED');
      current.consumed++; total++; lastConsumed = mono;
      return Object.freeze({ chunkId: current.reservation.chunkId, ordinal: current.consumed });
    },
    snapshot() { return structuredClone({ scopeMode: 'two-known-repositories-only', globalAccountBudgetVerified: false, owner,
      physicalStarts: total, currentChunkId: current?.reservation.chunkId ?? null, currentChunkConsumed: current?.consumed ?? 0,
      reservations: events.filter(e=>e.event === 'reservation-acknowledged'),...(typeof store.githubUsage==='function'?{githubUsage:store.githubUsage()}:{}), chargesRefunded: 0, closed, stoppedCode: stopped?.code ?? null }); },
    async finish() {
      closed = true; const completion = await store.finish();
      await save({ event: 'process-finished-no-refund', physicalStarts: total, ...completion }); return session.snapshot();
    }
  });
  sessions.add(session); return session;
}
