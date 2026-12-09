import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { budgetDigest, budgetUsage, createBudgetLedger, validateBudgetLedger, reserveBudgetChunk, recordBudgetOwnerTerminal,
  verifyBudgetLedgerTransition } from '../src/turn14/budget-ledger-core.mjs';
import { createAnchoredBudgetState, validateAnchoredBudgetState, wrapAnchoredBudgetAppend, createBudgetAnchorIntent,
  validateBudgetAnchorIntent, createBudgetGrantAnchor, validateBudgetGrantAnchor, assertBudgetAnchorAuthority,
  recoverBudgetAnchorIntents, compactAnchoredBudgetState, verifyAnchoredTransition, budgetAnchorArtifactName } from '../src/turn14/budget-anchor-core.mjs';

const NOW = 1800000000000, DAY = 86400000;
const policy = JSON.parse(await readFile(new URL('../config/turn14-budget-policy.json', import.meta.url), 'utf8'));
policy.vendorEvidence.reference = 'SYNTHETIC anchor tests using dated vendor limits; no production authority'; policy.vendorEvidence.sha256 = 'a'.repeat(64);
const copy = v => structuredClone(v), clock = (at = NOW) => ({ earliestMs: at, latestMs: at + 1000 });
const who = (runId = '100', nonce = 'a') => ({ runId, headSha: 'b'.repeat(40), runAttempt: 1, processNonce: nonce.repeat(32) });
const seal = v => { const result = copy(v); delete result.sha256; return { ...result, sha256: budgetDigest(result) }; };
function initial() { return createAnchoredBudgetState(createBudgetLedger(policy, { profile: 'offroad', serverTime: clock(),
  seed: { kind: 'historical-upper-bound', reference: 'SYNTHETIC known nonzero usage cutoff', sourceSha256: 'c'.repeat(64),
    latestPossibleStartMs: NOW + 1000, hour: 100, day: 100 } }), policy); }
function proof(owner, completedAtMs = NOW + 10000) { return { repository: 'eastcoastsupra/East-Coast-Offroad', runId: owner.runId,
  runAttempt: 1, headSha: owner.headSha, status: 'completed', conclusion: 'failure', completedAtMs, proofSha256: budgetDigest(owner) }; }
function planned(before = initial(), { owner = who(), at = NOW, previousAnchorSha256 = before.anchorRevision ? 'd'.repeat(64) : null,
  genesisStateSha256 = before.anchorRevision ? null : before.sha256, maxStarts = 200, appendProof = null } = {}) {
  const serverTime = clock(at), revision = before.anchorRevision + 1, chunkId = `r${owner.runId}-${owner.processNonce}-${revision}`;
  const reduced = reserveBudgetChunk(before.ledger, policy, { owner, chunkId, maxStarts, requestClass: 'normal', serverTime,
    notBeforeMs: serverTime.latestMs + policy.clockSafetyMs, notAfterMs: serverTime.latestMs + policy.clockSafetyMs + policy.maxGrantDurationMs });
  const state = wrapAnchoredBudgetAppend(before, reduced.ledger, policy), intent = createBudgetAnchorIntent({ before, after: state, policy,
    owner, chunkId, previousAnchorSha256, genesisStateSha256, proof: appendProof, serverTime });
  return { before, state, intent, grant: createBudgetGrantAnchor({ intent, state, policy, serverTime }) };
}

test('V2 wraps unchanged seeded V1 accounting and canonical INTENT/GRANT records expose no caller-ready permission', () => {
  const f = planned();
  assert.equal(validateBudgetLedger(f.before.ledger, policy).seed.day, 100);
  assert.throws(() => validateBudgetLedger(f.before, policy), { code: 'BUDGET_LEDGER_SCHEMA_INVALID' });
  assert.equal(validateAnchoredBudgetState(f.state, policy).anchorRevision, 1);
  assert.deepEqual(validateBudgetAnchorIntent(f.intent, policy), f.intent); assert.deepEqual(validateBudgetGrantAnchor(f.grant, policy), f.grant);
  assert.equal(f.intent.kind, 'INTENT'); assert.equal(f.grant.kind, 'GRANT'); assert.equal(f.grant.intentSha256, f.intent.sha256);
  assert.equal(f.grant.consumableReservation.maxStarts, 200); assert.equal(f.grant.productionAdmission, false);
  assert.equal(f.grant.globalAccountBudgetVerified, false); assert.equal(Object.isFrozen(f.grant.state.ledger), true);
  assert.equal(f.intent.artifactName, `eci-t14-offroad-intent-100-${who().processNonce}-r1`);
  assert.equal(f.grant.artifactName, `eci-t14-offroad-grant-100-${who().processNonce}-r1`);
  assert.equal(budgetAnchorArtifactName('CHECKPOINT', { profile: 'offroad', owner: who(), anchorRevision: 7 }), `eci-t14-offroad-checkpoint-100-${who().processNonce}-r7`);
});

test('INTENT-only and CAS-before-GRANT interruptions remain full-charge recovery states; an actual grant head closes the gap', () => {
  const f = planned(), args = { genesisStateSha256: f.before.sha256, intents: [f.intent], policy, serverTime: clock() };
  const beforeCas = assertBudgetAnchorAuthority({ ...args, state: f.before });
  assert.equal(beforeCas.requiresRecovery, true); assert.equal(beforeCas.unresolvedChargeStarts, 200); assert.equal(beforeCas.effectiveUsage.day.used, 300);
  const afterCas = assertBudgetAnchorAuthority({ ...args, state: f.state });
  assert.equal(afterCas.requiresRecovery, true); assert.equal(afterCas.highWaterRevision, 1); assert.equal(afterCas.productionAdmission, false);
  const acked = assertBudgetAnchorAuthority({ ...args, state: f.state, latestGrant: f.grant, expectedAnchorSha256: f.grant.sha256, minimumAnchorRevision: 1 });
  assert.equal(acked.requiresRecovery, false); assert.equal(acked.unresolvedChargeStarts, 0); assert.equal(acked.effectiveUsage.day.used, 300);
  assert.equal(acked.productionAdmission, false, 'only the authenticated host acknowledgement can construct an opaque transport gate');
});

test('a stale/forked branch, missing expected immutable anchor and malformed readback never reset high water', () => {
  const f = planned(), args = { genesisStateSha256: f.before.sha256, policy, serverTime: clock(), latestGrant: f.grant };
  assert.throws(() => assertBudgetAnchorAuthority({ ...args, state: f.before }), { code: 'BUDGET_ANCHOR_BRANCH_ROLLBACK' });
  const fork = copy(f.state); fork.ledger.clock = { ...fork.ledger.clock, latestMs: fork.ledger.clock.latestMs + 1 }; fork.ledger = seal(fork.ledger);
  assert.throws(() => assertBudgetAnchorAuthority({ ...args, state: seal(fork), serverTime: clock(NOW + 1) }), { code: 'BUDGET_ANCHOR_BRANCH_ROLLBACK' });
  assert.throws(() => assertBudgetAnchorAuthority({ ...args, state: f.state, latestGrant: null, expectedAnchorSha256: f.grant.sha256, intents: [f.intent] }), { code: 'BUDGET_ANCHOR_EXPECTED_ANCHOR_MISSING' });
  assert.throws(() => createBudgetGrantAnchor({ intent: f.intent, state: f.before, policy, serverTime: clock() }), { code: 'BUDGET_ANCHOR_CAS_READBACK_MISMATCH' });
  assert.throws(() => assertBudgetAnchorAuthority({ ...args, state: f.state, genesisStateSha256: 'f'.repeat(64) }), { code: 'BUDGET_ANCHOR_AUTHORITY_SCOPE_INVALID' });
  assert.throws(() => assertBudgetAnchorAuthority({ ...args, state: f.state, intents: [f.intent, f.intent] }), { code: 'BUDGET_ANCHOR_AMBIGUOUS_INTENTS' });
});

test('full unknown INTENT debt is recovered above pending high water even if it exceeds the cap; retries do not charge it twice', () => {
  const before = initial(), intents = [], terminals = [];
  for (let n = 0; n < 15; n++) { const owner = who(String(100 + n), n.toString(16)); const f = planned(before, { owner }); intents.push(f.intent); terminals.push(proof(owner)); }
  const pending = assertBudgetAnchorAuthority({ state: before, genesisStateSha256: before.sha256, intents, policy, serverTime: clock(NOW + 20000) });
  assert.equal(pending.effectiveUsage.hour.used, 3100); assert.equal(pending.unresolvedChargeStarts, 3000);
  const recovered = recoverBudgetAnchorIntents(before, policy, { intents, terminalProofs: terminals, serverTime: clock(NOW + 20000) });
  assert.equal(recovered.state.anchorRevision, 2, 'the pending rev1 may still have a late server acknowledgement');
  assert.equal(recovered.state.ledger.reservations.length, 15); assert.equal(budgetUsage(recovered.state.ledger, policy, clock(NOW + 20000)).hour.used, 3100);
  assert.equal(recovered.productionAdmission, false);
  assert.equal(verifyAnchoredTransition(before, recovered.state, policy, { operation: 'recovery', proof: recovered.proof, serverTime: clock(NOW + 20000) }), true);
  assert.throws(() => reserveBudgetChunk(recovered.state.ledger, policy, { owner: who('999', 'f'), chunkId: 'must-not-admit', maxStarts: 1,
    serverTime: clock(NOW + 20000), notBeforeMs: NOW + 26000, notAfterMs: NOW + 27000 }), { code: 'BUDGET_ROLLING_CAP_EXHAUSTED' });
  const replay = recoverBudgetAnchorIntents(recovered.state, policy, { intents: [...intents].reverse(), terminalProofs: [...terminals].reverse(), serverTime: clock(NOW + 20000) });
  assert.equal(replay.replayed, true); assert.deepEqual(replay.state, recovered.state);
  const intent = createBudgetAnchorIntent({ before, after: recovered.state, policy, owner: who('999', 'f'), chunkId: 'recovery-r2', operation: 'recovery',
    proof: recovered.proof, genesisStateSha256: before.sha256, serverTime: clock(NOW + 20000) });
  const anchor = createBudgetGrantAnchor({ intent, state: recovered.state, policy, serverTime: clock(NOW + 20000) });
  assert.equal(anchor.consumableReservation, null); assert.match(anchor.artifactName, /^eci-t14-offroad-checkpoint-/u);
});

test('unknown workers cannot be treated as dead from an expired lease or a local finished flag', () => {
  const f = planned(), later = f.state.ledger.reservations[0].notAfterMs + policy.clockSafetyMs + 1, nextOwner = who('101', 'e');
  assert.throws(() => planned(f.state, { owner: nextOwner, at: later, genesisStateSha256: f.before.sha256 }), { code: 'BUDGET_ANCHOR_OWNER_TERMINAL_REQUIRED' });
  assert.throws(() => recoverBudgetAnchorIntents(f.before, policy, { intents: [f.intent], serverTime: clock(NOW + 20000) }), { code: 'BUDGET_ANCHOR_OWNER_TERMINAL_REQUIRED' });
  assert.throws(() => recoverBudgetAnchorIntents(f.before, policy, { intents: [f.intent], terminalProofs: [{ ...proof(who()), status: 'in_progress' }], serverTime: clock(NOW + 20000) }), { code: 'BUDGET_ANCHOR_TERMINAL_PROOF_REQUIRED' });
  const moved = planned(f.state, { owner: nextOwner, at: later, genesisStateSha256: f.before.sha256, appendProof: { kind: 'append', terminalProofs: [proof(who())] } });
  assert.equal(moved.state.anchorRevision, 2); assert.equal(moved.state.ledger.reservations.length, 2);
});

function largeHistoricalState() {
  const base = initial(), reservations = [], events = [], terminals = [];
  for (let n = 0; n < 20; n++) {
    const owner = { runId: String(100 + n), headSha: 'b'.repeat(40), runAttempt: 1, processNonce: n.toString(16).padStart(32, '0') }, at = NOW + n * DAY;
    for (let page = 0; page < 60; page++) reservations.push({ chunkId: `r${owner.runId}-${owner.processNonce}-${n * 61 + page + 1}`, owner, requestClass: 'normal', maxStarts: 1,
      reservedAt: clock(at), notBeforeMs: at + 6000, notAfterMs: at + 486000 });
    const p = proof(owner, at + 30000); terminals.push(p); events.push({ kind: 'owner-terminal-observed-no-refund', owner, completedAtMs: p.completedAtMs,
      conclusion: p.conclusion, proofSha256: p.proofSha256, observedAt: clock(at + 40000) });
  }
  const ledger = seal({ ...base.ledger, sequence: reservations.length + events.length, previousSha256: 'e'.repeat(64),
    reservations, events, activeOwner: null, clock: clock(NOW + 21 * DAY) });
  validateBudgetLedger(ledger, policy);
  const state = seal({ ...base, anchorRevision: ledger.sequence, previousStateSha256: 'f'.repeat(64), ledger });
  return { state, terminals, genesis: base, at: clock(NOW + 21 * DAY) };
}

test('more than1000 revisions compact to a bounded terminal tail without changing seed, genesis, usage or global revision', () => {
  const f = largeHistoricalState(), oldUsage = budgetUsage(f.state.ledger, policy, f.at);
  assert(f.state.anchorRevision > 1000); assert.equal(f.state.ledger.reservations.length, 1200);
  const result = compactAnchoredBudgetState(f.state, policy, { terminalProofs: f.terminals, serverTime: f.at });
  assert.equal(result.state.anchorRevision, f.state.anchorRevision + 1); assert.equal(result.state.compactionGeneration, 1);
  assert.equal(result.state.previousStateSha256, f.state.sha256); assert.equal(result.state.ledger.sequence, 0);
  assert.equal(result.state.ledger.reservations.length, 0); assert.equal(result.state.ledger.events.length, 0);
  for (const key of ['seed', 'createdAtMs', 'genesisSha256', 'policySha256']) assert.deepEqual(result.state.ledger[key], f.state.ledger[key]);
  assert.deepEqual(budgetUsage(result.state.ledger, policy, f.at), oldUsage);
  assert.throws(() => verifyBudgetLedgerTransition(f.state.ledger, result.state.ledger, policy), { code: 'BUDGET_LEDGER_APPEND_OR_CHAIN_INVALID' });
  assert.equal(verifyAnchoredTransition(f.state, result.state, policy, { operation: 'compaction', proof: result.proof, serverTime: f.at }), true);
  const resumed = planned(result.state, { owner: who('999', 'f'), at: f.at.earliestMs, genesisStateSha256: f.genesis.sha256 });
  assert.equal(resumed.state.anchorRevision, f.state.anchorRevision + 2); assert.equal(resumed.state.ledger.sequence, 1);
  assert.match(resumed.intent.chunkId, new RegExp(`-${f.state.anchorRevision + 2}$`, 'u'));
});

test('compaction rejects unexpired or unknown-owner pruning and retains every unknown/current reservation', () => {
  const base = initial(), old = planned(base), unknown = copy(old.state.ledger.reservations[0]), current = copy(unknown);
  unknown.owner = who('101', 'e'); unknown.chunkId = `r101-${unknown.owner.processNonce}-2`;
  current.owner = who('102', 'f'); current.chunkId = `r102-${current.owner.processNonce}-3`; current.reservedAt = clock(NOW + DAY);
  current.notBeforeMs += DAY; current.notAfterMs += DAY;
  const event = { kind: 'owner-terminal-observed-no-refund', owner: who(), completedAtMs: NOW + 10000, conclusion: 'failure', proofSha256: proof(who()).proofSha256, observedAt: clock(NOW + 20000) };
  const at = clock(NOW + DAY + 600000), ledger = seal({ ...old.state.ledger, reservations: [old.state.ledger.reservations[0], unknown, current], events: [event],
    activeOwner: { owner: current.owner, leaseUntilMs: current.notAfterMs }, sequence: 4, clock: at });
  const state = seal({ ...old.state, anchorRevision: 4, ledger }); validateAnchoredBudgetState(state, policy);
  for (const chunkId of [unknown.chunkId, current.chunkId]) assert.throws(() => compactAnchoredBudgetState(state, policy,
    { terminalProofs: [proof(who())], serverTime: at, chunkIds: [chunkId] }), { code: 'BUDGET_ANCHOR_COMPACTION_NOT_ELIGIBLE' });
  const compacted = compactAnchoredBudgetState(state, policy, { terminalProofs: [proof(who())], serverTime: at });
  assert.deepEqual(compacted.state.ledger.reservations.map(r => r.chunkId), [unknown.chunkId, current.chunkId]);
  assert.deepEqual(budgetUsage(compacted.state.ledger, policy, at), budgetUsage(state.ledger, policy, at));
});

test('owner-terminal append proof and every canonical self digest are checked independently', () => {
  const f = planned(), at = clock(NOW + 20000), p = proof(who());
  const ledger = recordBudgetOwnerTerminal(f.state.ledger, policy, { owner: who(), serverTime: at, receipt: { repository: p.repository,
    runId: p.runId, runAttempt: p.runAttempt, headSha: p.headSha, completedAtMs: p.completedAtMs, conclusion: p.conclusion, proofSha256: p.proofSha256 } });
  const after = wrapAnchoredBudgetAppend(f.state, ledger, policy);
  assert.throws(() => createBudgetAnchorIntent({ before: f.state, after, policy, owner: who(), chunkId: 'terminal-r2', genesisStateSha256: f.before.sha256,
    previousAnchorSha256: f.grant.sha256, serverTime: at }), { code: 'BUDGET_ANCHOR_OWNER_TERMINAL_REQUIRED' });
  const intent = createBudgetAnchorIntent({ before: f.state, after, policy, owner: who(), chunkId: 'terminal-r2', genesisStateSha256: f.before.sha256,
    previousAnchorSha256: f.grant.sha256, operation: 'append', proof: { kind: 'append', terminalProofs: [p] }, serverTime: at });
  const grant = createBudgetGrantAnchor({ intent, state: after, policy, serverTime: at }); assert.equal(grant.consumableReservation, null);
  for (const bad of [{ ...f.intent, productionAdmission: true }, { ...f.intent, previousAnchorSha256: 'x' }, { ...f.intent, artifactName: 'different' }]) assert.throws(() => validateBudgetAnchorIntent(bad, policy));
  assert.throws(() => validateBudgetGrantAnchor({ ...grant, consumableReservation: f.grant.consumableReservation }, policy), { code: 'BUDGET_ANCHOR_GRANT_INVALID' });
});

test('future/server-clock regressions and incomplete proof metadata cannot make a fresh anchor', () => {
  const f = planned();
  assert.throws(() => createBudgetGrantAnchor({ intent: f.intent, state: f.state, policy, serverTime: clock(NOW - 1) }), { code: 'BUDGET_ANCHOR_CLOCK_REGRESSION' });
  assert.throws(() => assertBudgetAnchorAuthority({ state: f.state, latestGrant: f.grant, genesisStateSha256: f.before.sha256, policy, serverTime: clock(NOW - 1) }), { code: 'BUDGET_ANCHOR_CLOCK_REGRESSION' });
  for (const bad of [{ ...proof(who()), repository: 'other/repo' }, { ...proof(who()), completedAtMs: NOW + 30000 }, { ...proof(who()), runAttempt: 2 }]) {
    assert.throws(() => recoverBudgetAnchorIntents(f.before, policy, { intents: [f.intent], terminalProofs: [bad], serverTime: clock(NOW + 20000) }), { code: 'BUDGET_ANCHOR_TERMINAL_PROOF_REQUIRED' });
  }
});
