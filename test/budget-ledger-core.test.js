import test from 'node:test';
import assert from 'node:assert/strict';
import { BUDGET_PROFILES, budgetDigest, validateBudgetPolicy, budgetPolicySha256, createBudgetLedger, validateBudgetLedger,
  budgetUsage, reserveBudgetChunk, recordBudgetOwnerTerminal, verifyBudgetLedgerTransition } from '../src/turn14/budget-ledger-core.mjs';

const NOW = 1800000000000, HOUR = 3600000, DAY = 86400000;
const copy = value => structuredClone(value);
const clock = (instant = NOW) => ({ earliestMs: instant, latestMs: instant + 1000 });
const who = (runId = '100', nonce = 'a') => ({ runId, headSha: 'b'.repeat(40), runAttempt: 1, processNonce: nonce.repeat(32) });
function policy() {
  return { schemaVersion: 1, purpose: 'known-repository-turn14-budget-policy', enabled: false,
    allocationId: 'eastcoast-known-repositories-v1', vendorEvidence: { reference: 'SYNTHETIC TEST fixture referencing dated support limits; no account assertion',
      sha256: 'c'.repeat(64), statementDate: '2026-11-11', accountLabel: 'East Coast Supra',
      limits: { getPerSecond: 5, postPerSecond: 2, getPerHour: 5000, getPerDay: 30000 } },
    profiles: { offroad: { repository: BUDGET_PROFILES.offroad, hour: 2800, day: 18000, discoveryReserve: { hour: 200, day: 400 } },
      commerce: { repository: BUDGET_PROFILES.commerce, hour: 1500, day: 8000, discoveryReserve: { hour: 0, day: 0 } } },
    maxChunkStarts: 200, maxGrantDurationMs: 480000, maxClockIntervalMs: 5000, clockSafetyMs: 5000 };
}
function fresh(p = policy(), { profile = 'offroad', kind = 'historical-upper-bound', hour = 100, day = 100 } = {}) {
  return createBudgetLedger(p, { profile, serverTime: clock(), seed: { kind, reference: 'SYNTHETIC known usage upper bound at coordinated cutoff',
    sourceSha256: 'd'.repeat(64), latestPossibleStartMs: clock().latestMs, hour, day } });
}
function request(p, { owner = who(), chunkId = 'chunk-0001', instant = NOW, maxStarts = 200, requestClass = 'normal' } = {}) {
  const serverTime = clock(instant), notBeforeMs = serverTime.latestMs + p.clockSafetyMs;
  return { owner, chunkId, requestClass, maxStarts, notBeforeMs, notAfterMs: notBeforeMs + p.maxGrantDurationMs, serverTime };
}
function reseal(value) { const result = copy(value); delete result.sha256; return { ...result, sha256: budgetDigest(result) }; }

test('the initial liability is mandatory, nonzero, pinned to current cutoff and cannot be reset by operational enablement', () => {
  const p = policy(), genesis = fresh(p);
  assert.equal(budgetPolicySha256(p), budgetPolicySha256({ ...p, enabled: true }));
  assert.equal(genesis.seed.hour, 100); assert.equal(genesis.seed.day, 100); assert.equal(genesis.sequence, 0);
  assert.throws(() => createBudgetLedger(p, { profile: 'offroad', serverTime: clock() }), { code: 'BUDGET_INITIAL_SEED_REQUIRED' });
  for (const edit of [s => { s.hour = 0; }, s => { s.day = 0; }, s => { s.latestPossibleStartMs = NOW - 1; }, s => { s.sourceSha256 = null; }]) {
    const seed = copy(genesis.seed); edit(seed);
    assert.throws(() => createBudgetLedger(p, { profile: 'offroad', serverTime: clock(), seed }), { code: 'BUDGET_INITIAL_SEED_REQUIRED' });
  }
  const wrong = { ...genesis.seed, kind: 'full-profile-unknown' };
  assert.throws(() => createBudgetLedger(p, { profile: 'offroad', serverTime: clock(), seed: wrong }), { code: 'BUDGET_INITIAL_SEED_REQUIRED' });
  assert.equal(validateBudgetLedger(genesis, p, { profile: 'offroad', expectedGenesisSha256: genesis.genesisSha256 }).sha256, genesis.sha256);
  assert.throws(() => validateBudgetLedger(genesis, p, { expectedGenesisSha256: 'f'.repeat(64) }), { code: 'BUDGET_LEDGER_INVALID' });
});

test('a full unknown seed remains fully charged through the original rolling day and is not a zero-at-midnight reset', () => {
  const p = policy(), ledger = fresh(p, { kind: 'full-profile-unknown', hour: 2800, day: 18000 });
  assert.throws(() => reserveBudgetChunk(ledger, p, request(p)), { code: 'BUDGET_ROLLING_CAP_EXHAUSTED' });
  const boundary = ledger.seed.latestPossibleStartMs + DAY + p.clockSafetyMs;
  assert.equal(budgetUsage(ledger, p, clock(boundary)).day.used, 18000);
  assert.throws(() => reserveBudgetChunk(ledger, p, request(p, { instant: boundary, requestClass: 'discovery' })), { code: 'BUDGET_ROLLING_CAP_EXHAUSTED' });
  const granted = reserveBudgetChunk(ledger, p, request(p, { instant: boundary + 1 }));
  assert.equal(budgetUsage(granted.ledger, p, clock(boundary + 1)).day.used, 200);
  assert.equal(granted.productionAdmission, false);
});

test('every chunk is immutable, bounded and idempotent after a lost acknowledgement; no second charge is minted', () => {
  const p = policy(), initial = fresh(p), before = copy(initial), intent = request(p), first = reserveBudgetChunk(initial, p, intent);
  assert.deepEqual(initial, before); assert.equal(first.ledger.sequence, 1); assert.equal(first.ledger.previousSha256, initial.sha256);
  assert.equal(first.reservation.maxStarts, 200); assert.equal(budgetUsage(first.ledger, p, clock()).hour.used, 300);
  const replay = reserveBudgetChunk(first.ledger, p, { ...intent, serverTime: clock(NOW + 10000) });
  assert.equal(replay.replayed, true); assert.deepEqual(replay.ledger, first.ledger); assert.deepEqual(replay.reservation, first.reservation);
  for (const change of [{ maxStarts: 199 }, { owner: who('101', 'e') }, { requestClass: 'discovery' }]) {
    assert.throws(() => reserveBudgetChunk(first.ledger, p, { ...intent, ...change }), { code: 'BUDGET_IDEMPOTENCY_CONFLICT' });
  }
  assert.throws(() => reserveBudgetChunk(initial, p, { ...intent, maxStarts: 201 }), { code: 'BUDGET_RESERVATION_INVALID' });
  assert.throws(() => reserveBudgetChunk(initial, p, { ...intent, notBeforeMs: intent.notBeforeMs + 1 }), { code: 'BUDGET_RESERVATION_INVALID' });
  assert.throws(() => reserveBudgetChunk(initial, p, { ...intent, notAfterMs: intent.notAfterMs + 1 }), { code: 'BUDGET_RESERVATION_INVALID' });
});

test('a fake SHA-CAS race admits only the committed reduction; loser re-read cannot overlap another active worker', async () => {
  const p = policy(); let stored = fresh(p), puts = 0;
  const cas = async (expectedSha, next) => { if (stored.sha256 !== expectedSha) throw Object.assign(Error('CAS conflict'), { code: 'CAS_CONFLICT' });
    assert.equal(verifyBudgetLedgerTransition(stored, next, p), true); stored = copy(next); puts++; };
  const readA = copy(stored), readB = copy(stored), a = reserveBudgetChunk(readA, p, request(p)), b = reserveBudgetChunk(readB, p, request(p, { owner: who('101', 'e'), chunkId: 'chunk-0002' }));
  await cas(readA.sha256, a.ledger);
  await assert.rejects(() => cas(readB.sha256, b.ledger), { code: 'CAS_CONFLICT' });
  assert.throws(() => reserveBudgetChunk(stored, p, request(p, { owner: who('101', 'e'), chunkId: 'chunk-0002' })), { code: 'BUDGET_ACTIVE_OWNER_CONFLICT' });
  assert.equal(puts, 1); assert.equal(stored.reservations.length, 1); assert.equal(budgetUsage(stored, p, clock()).hour.used, 300);
});

test('an unknown CAS response is reconciled by exact intent identity and never retried as a new reservation', async () => {
  const p = policy(), initial = fresh(p), intent = request(p); let stored = initial, writes = 0;
  const result = reserveBudgetChunk(stored, p, intent);
  await assert.rejects(async () => { stored = copy(result.ledger); writes++; throw Error('transport lost acknowledgement'); });
  const reconciled = reserveBudgetChunk(stored, p, intent);
  assert.equal(reconciled.replayed, true); assert.equal(writes, 1); assert.equal(stored.reservations.length, 1);
  assert.equal(budgetUsage(stored, p, clock()).day.used, 300);
  const next = reserveBudgetChunk(stored, p, request(p, { chunkId: 'chunk-0002' }));
  assert.equal(next.ledger.reservations.length, 2); assert.equal(budgetUsage(next.ledger, p, clock()).day.used, 500);
});

test('unknown or expired reservations stay fully charged through their latest possible start plus each rolling window', () => {
  const p = policy(), first = reserveBudgetChunk(fresh(p), p, request(p));
  const firstHour = first.reservation.reservedAt.latestMs + HOUR + p.clockSafetyMs + 1;
  assert.equal(budgetUsage(first.ledger, p, clock(firstHour)).hour.used, 200, 'grant time is not an early refund boundary');
  const boundary = first.reservation.notAfterMs + HOUR + p.clockSafetyMs;
  assert.equal(budgetUsage(first.ledger, p, clock(boundary)).hour.used, 200);
  assert.equal(budgetUsage(first.ledger, p, clock(boundary + 1)).hour.used, 0);
  assert.equal(budgetUsage(first.ledger, p, clock(boundary + 1)).day.used, 300);
  const nextOwner = who('101', 'e'), earliestOwnerChange = first.reservation.notAfterMs + p.clockSafetyMs;
  assert.throws(() => reserveBudgetChunk(first.ledger, p, request(p, { owner: nextOwner, chunkId: 'next-owner', instant: earliestOwnerChange })), { code: 'BUDGET_ACTIVE_OWNER_CONFLICT' });
  const afterLease = reserveBudgetChunk(first.ledger, p, request(p, { owner: nextOwner, chunkId: 'next-owner', instant: earliestOwnerChange + 1 }));
  assert.equal(afterLease.ledger.activeOwner.owner.runId, '101'); assert.equal(budgetUsage(afterLease.ledger, p, clock(earliestOwnerChange + 1)).day.used, 500);
  assert.throws(() => reserveBudgetChunk(first.ledger, p, { ...request(p), serverTime: clock(first.reservation.notAfterMs + 1) }), { code: 'BUDGET_RESERVATION_NO_LONGER_USABLE' });
});

test('actual terminal-owner evidence can end the lease but never refunds any unused or uncertain attempts', () => {
  const p = policy(), first = reserveBudgetChunk(fresh(p), p, request(p)), observed = clock(NOW + 20000);
  const receipt = { repository: BUDGET_PROFILES.offroad, runId: '100', runAttempt: 1, headSha: who().headSha,
    completedAtMs: NOW + 10000, conclusion: 'failure', proofSha256: 'e'.repeat(64) };
  for (const change of [{ runId: '101' }, { repository: BUDGET_PROFILES.commerce }, { completedAtMs: observed.earliestMs }, { proofSha256: null }]) {
    assert.throws(() => recordBudgetOwnerTerminal(first.ledger, p, { owner: who(), receipt: { ...receipt, ...change }, serverTime: observed }));
  }
  const ended = recordBudgetOwnerTerminal(first.ledger, p, { owner: who(), receipt, serverTime: observed });
  assert.equal(ended.activeOwner, null); assert.equal(ended.events[0].kind, 'owner-terminal-observed-no-refund');
  assert.equal(budgetUsage(ended, p, observed).hour.used, 300); assert.equal(budgetUsage(ended, p, observed).day.used, 300);
  assert.deepEqual(recordBudgetOwnerTerminal(ended, p, { owner: who(), receipt, serverTime: observed }), ended);
  assert.throws(() => reserveBudgetChunk(ended, p, { ...request(p), serverTime: observed }), { code: 'BUDGET_RESERVATION_NO_LONGER_USABLE' });
  const next = reserveBudgetChunk(ended, p, request(p, { owner: who('101', 'f'), chunkId: 'new-terminal-owner', instant: observed.earliestMs }));
  assert.equal(budgetUsage(next.ledger, p, observed).hour.used, 500);
});

test('normal work cannot consume the protected discovery pool, while discovery remains within the same full cap', () => {
  const p = policy(); let ledger = fresh(p), n = 0;
  for (let starts = 2500; starts > 0; starts -= Math.min(200, starts)) {
    ledger = reserveBudgetChunk(ledger, p, request(p, { chunkId: `normal-${++n}`, maxStarts: Math.min(200, starts) })).ledger;
  }
  assert.equal(budgetUsage(ledger, p, clock()).hour.used, 2600);
  assert.throws(() => reserveBudgetChunk(ledger, p, request(p, { chunkId: 'normal-exhausted', maxStarts: 1 })), { code: 'BUDGET_ROLLING_CAP_EXHAUSTED' });
  ledger = reserveBudgetChunk(ledger, p, request(p, { chunkId: 'protected-discovery', requestClass: 'discovery' })).ledger;
  assert.equal(budgetUsage(ledger, p, clock()).hour.used, 2800);
  assert.throws(() => reserveBudgetChunk(ledger, p, request(p, { chunkId: 'discovery-exhausted', requestClass: 'discovery', maxStarts: 1 })), { code: 'BUDGET_ROLLING_CAP_EXHAUSTED' });
});

test('append-only predecessor proofs reject removed/repriced grants, fake active owners, chain rollback and altered genesis', () => {
  const p = policy(), initial = fresh(p), first = reserveBudgetChunk(initial, p, request(p)).ledger;
  const second = reserveBudgetChunk(first, p, request(p, { chunkId: 'chunk-0002' })).ledger;
  assert.equal(verifyBudgetLedgerTransition(first, second, p), true);
  for (const edit of [v => { v.reservations.shift(); v.sequence--; }, v => { v.reservations[0].maxStarts = 1; },
    v => { v.previousSha256 = initial.sha256; }, v => { v.activeOwner = null; }, v => { v.seed.day = 1; }]) {
    const bad = copy(second); edit(bad); assert.throws(() => verifyBudgetLedgerTransition(first, reseal(bad), p));
  }
  assert.throws(() => verifyBudgetLedgerTransition(second, first, p), { code: 'BUDGET_LEDGER_APPEND_OR_CHAIN_INVALID' });
});

test('server-clock uncertainty, regression, incorrect caller scopes and combined allocation overflow fail closed', () => {
  const p = policy(), initial = fresh(p);
  for (const serverTime of [{ earliestMs: NOW - 1, latestMs: NOW + 1000 }, { earliestMs: NOW, latestMs: NOW + 5001 }, { earliestMs: NOW + 1, latestMs: NOW }]) {
    assert.throws(() => reserveBudgetChunk(initial, p, { ...request(p), serverTime }));
  }
  assert.throws(() => reserveBudgetChunk(initial, p, { ...request(p), owner: { ...who(), runAttempt: 2 } }), { code: 'BUDGET_OWNER_INVALID' });
  assert.throws(() => validateBudgetLedger(initial, p, { profile: 'commerce' }), { code: 'BUDGET_LEDGER_INVALID' });
  const big = policy(); big.profiles.offroad.hour = 3500; big.profiles.commerce.hour = 1500;
  assert.throws(() => validateBudgetPolicy(big), { code: 'BUDGET_PROFILE_POLICY_INVALID' });
  const wrong = policy(); wrong.vendorEvidence.limits.getPerDay = 50000;
  assert.throws(() => validateBudgetPolicy(wrong), { code: 'BUDGET_VENDOR_EVIDENCE_INVALID' });
  assert.equal(Object.values(p.profiles).reduce((n, v) => n + v.hour, 0), 4300);
  assert.equal(Object.values(p.profiles).reduce((n, v) => n + v.day, 0), 26000);
});

test('independent profiles cannot each replace the other allocation to manufacture more combined capacity', () => {
  const offroad=policy(),commerce=policy();
  offroad.profiles.offroad.hour=4800;offroad.profiles.commerce.hour=100;
  commerce.profiles.offroad.hour=100;commerce.profiles.commerce.hour=4800;
  for(const candidate of [offroad,commerce]) {
    assert(Object.values(candidate.profiles).reduce((n,p)=>n+p.hour,0)<5000);
    assert.throws(()=>validateBudgetPolicy(candidate),{code:'BUDGET_PROFILE_POLICY_INVALID'});
  }
  const changedEpoch=policy();changedEpoch.allocationId='unreviewed-reallocation-v2';
  assert.throws(()=>validateBudgetPolicy(changedEpoch),{code:'BUDGET_POLICY_INVALID'});
});
