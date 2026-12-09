import { BUDGET_PROFILES, budgetDigest, budgetPolicySha256, validateBudgetPolicy, validateBudgetLedger,
  verifyBudgetLedgerTransition, budgetUsage, reserveBudgetChunk } from './budget-ledger-core.mjs';

/** Canonical accounting records only. Neither an INTENT, a GRANT-shaped object
 * nor any caller flag is a transport permission. The host must authenticate the
 * actual immutable Actions artifacts and their server acknowledgements. */
const DAY = 86400000;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const integer = v => Number.isSafeInteger(v) && v >= 0;
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
const sha = v => typeof v === 'string' && /^[a-f0-9]{40}$/u.test(v);
const id = v => typeof v === 'string' && /^[1-9]\d{0,19}$/u.test(v);
const clone = v => structuredClone(v);
const fail = (code, extra = {}) => { throw Object.assign(new Error(code), { code, ...extra }); };
const exact = (v, keys, code) => { if (!object(v) || Object.keys(v).sort().join(',') !== [...keys].sort().join(',')) fail(code); };
const add = (...values) => { const n = values.reduce((a, b) => a + b, 0); if (!integer(n)) fail('BUDGET_ANCHOR_INTEGER_OVERFLOW'); return n; };
const same = (a, b) => budgetDigest(a) === budgetDigest(b);
const seal = value => { const v = clone(value); delete v.sha256; return { ...v, sha256: budgetDigest(v) }; };
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
const invariant = l => ({ schemaVersion: l.schemaVersion, purpose: l.purpose, allocationId: l.allocationId, profile: l.profile,
  repository: l.repository, policySha256: l.policySha256, createdAtMs: l.createdAtMs, seed: l.seed, genesisSha256: l.genesisSha256 });
const historicalDebt = state => state.initialHistoricalDebt ?? null;
const sameStateInvariant = (a, b) => same(invariant(a.ledger), invariant(b.ledger)) && same(historicalDebt(a), historicalDebt(b));

function clock(value, policy, previous = null) {
  exact(value, ['earliestMs', 'latestMs'], 'BUDGET_ANCHOR_CLOCK_INVALID');
  if (!integer(value.earliestMs) || !integer(value.latestMs) || value.latestMs < value.earliestMs ||
      value.latestMs - value.earliestMs > policy.maxClockIntervalMs) fail('BUDGET_ANCHOR_CLOCK_INVALID');
  if (previous && (value.earliestMs < previous.earliestMs || value.latestMs < previous.latestMs)) fail('BUDGET_ANCHOR_CLOCK_REGRESSION');
  return clone(value);
}
function owner(value) {
  exact(value, ['runId', 'headSha', 'runAttempt', 'processNonce'], 'BUDGET_ANCHOR_OWNER_INVALID');
  if (!id(value.runId) || !sha(value.headSha) || value.runAttempt !== 1 || !/^[a-f0-9]{32}$/u.test(value.processNonce ?? '')) fail('BUDGET_ANCHOR_OWNER_INVALID');
  return clone(value);
}
function terminalProofs(input, ledger, policy, at) {
  if (!Array.isArray(input) || input.length > 100000) fail('BUDGET_ANCHOR_TERMINAL_PROOF_REQUIRED');
  const seen = new Set();
  return input.map(value => {
    exact(value, ['repository', 'runId', 'runAttempt', 'headSha', 'status', 'conclusion', 'completedAtMs', 'proofSha256'], 'BUDGET_ANCHOR_TERMINAL_PROOF_REQUIRED');
    const key = `${value.runId}:${value.headSha}`;
    if (value.repository !== ledger.repository || !id(value.runId) || !sha(value.headSha) || value.runAttempt !== 1 || value.status !== 'completed' ||
        !['success', 'failure', 'cancelled', 'timed_out'].includes(value.conclusion) || !integer(value.completedAtMs) ||
        value.completedAtMs > at.earliestMs - policy.clockSafetyMs || !hash(value.proofSha256) || seen.has(key)) fail('BUDGET_ANCHOR_TERMINAL_PROOF_REQUIRED');
    seen.add(key); return clone(value);
  }).sort((a, b) => a.runId.localeCompare(b.runId) || a.headSha.localeCompare(b.headSha));
}
const proofFor = (proofs, who) => proofs.find(p => p.runId === who.runId && p.headSha === who.headSha && p.runAttempt === who.runAttempt);
const closedInLedger = (ledger, who) => ledger.events.some(e => same(e.owner, who));
function assertTerminalFor(proofs, who, reservations = [], clockSafetyMs = 0) {
  const p = proofFor(proofs, who);
  if (!p || reservations.some(r => same(r.owner, who) && p.completedAtMs + clockSafetyMs < r.reservedAt.earliestMs)) fail('BUDGET_ANCHOR_OWNER_TERMINAL_REQUIRED');
  return p;
}

/** The host authenticates the complete historical listing, source caps and
 * terminal job clocks. A digest or this pure receipt is never that authority.
 * Amounts count ALL possible physical starts as GET; even excess debt is kept. */
export function createInitialHistoricalDebt(input, ledgerInput, inputPolicy) {
  const policy = validateBudgetPolicy(inputPolicy), ledger = validateBudgetLedger(ledgerInput, policy);
  exact(input, ['schemaVersion', 'purpose', 'profile', 'repository', 'policySha256', 'cutover', 'residualSeedSha256', 'evidenceSha256', 'buckets'], 'BUDGET_INITIAL_DEBT_INVALID');
  const at = clock(input.cutover, policy);
  if (input.schemaVersion !== 1 || input.purpose !== 'turn14-initial-historical-debt' || input.profile !== ledger.profile ||
      input.repository !== ledger.repository || input.policySha256 !== ledger.policySha256 || !hash(input.residualSeedSha256) ||
      input.residualSeedSha256 !== budgetDigest(ledger.seed) || !hash(input.evidenceSha256) || at.latestMs !== ledger.createdAtMs ||
      at.latestMs !== ledger.seed.latestPossibleStartMs || !Array.isArray(input.buckets) || input.buckets.length > 100000)
    fail('BUDGET_INITIAL_DEBT_INVALID');
  const seen = new Set(); let amount = 0;
  const buckets = input.buckets.map(row => {
    exact(row, ['key', 'runId', 'jobId', 'headSha', 'runAttempt', 'workflowPath', 'amount', 'latestPossibleStartMs', 'evidenceSha256'], 'BUDGET_INITIAL_DEBT_BUCKET_INVALID');
    if (!id(row.runId) || !id(row.jobId) || !sha(row.headSha) || row.runAttempt !== 1 || row.key !== `${row.runId}:${row.jobId}:1` ||
        !/^\.github\/workflows\/[A-Za-z0-9_-]+\.ya?ml$/u.test(row.workflowPath ?? '') || !integer(row.amount) || row.amount < 1 ||
        !integer(row.latestPossibleStartMs) || row.latestPossibleStartMs > at.latestMs || !hash(row.evidenceSha256) || seen.has(row.key))
      fail('BUDGET_INITIAL_DEBT_BUCKET_INVALID');
    // Validate all future expiry arithmetic now, including presently expired
    // buckets; the original receipt is retained through every compaction.
    add(row.latestPossibleStartMs, DAY, policy.clockSafetyMs, 1);
    seen.add(row.key); amount = add(amount, row.amount); return clone(row);
  }).sort((a, b) => a.key.localeCompare(b.key));
  add(amount, ledger.seed.day);
  return freeze(seal({ ...input, cutover: at, buckets }));
}
export function validateInitialHistoricalDebt(input, ledger, inputPolicy) {
  exact(input, ['schemaVersion', 'purpose', 'profile', 'repository', 'policySha256', 'cutover', 'residualSeedSha256', 'evidenceSha256', 'buckets', 'sha256'], 'BUDGET_INITIAL_DEBT_INVALID');
  const value = clone(input); delete value.sha256;
  const actual = createInitialHistoricalDebt(value, ledger, inputPolicy);
  if (!hash(input.sha256) || !same(actual, input)) fail('BUDGET_INITIAL_DEBT_INVALID');
  return clone(actual);
}

export function createAnchoredBudgetState(ledger, inputPolicy, { initialHistoricalDebt = null } = {}) {
  const policy = validateBudgetPolicy(inputPolicy), value = validateBudgetLedger(ledger, policy);
  return freeze(seal({ schemaVersion: 2, purpose: 'turn14-anchored-budget-state', anchorRevision: 0, compactionGeneration: 0,
    previousStateSha256: null, ledger: value, initialHistoricalDebt: initialHistoricalDebt === null ? null : validateInitialHistoricalDebt(initialHistoricalDebt, value, policy) }));
}
export function validateAnchoredBudgetState(input, inputPolicy, { expectedLedgerGenesisSha256 = null, minimumAnchorRevision = 0 } = {}) {
  const policy = validateBudgetPolicy(inputPolicy);
  // Original OFF-mode state hashes remain readable. New states always carry
  // explicit null or the receipt; enabled admission additionally pins a
  // nonnull receipt in the authenticated host configuration.
  exact(input, ['schemaVersion', 'purpose', 'anchorRevision', 'compactionGeneration', 'previousStateSha256', 'ledger', 'sha256',
    ...(Object.hasOwn(input ?? {}, 'initialHistoricalDebt') ? ['initialHistoricalDebt'] : [])], 'BUDGET_ANCHORED_STATE_SCHEMA_INVALID');
  if (input.schemaVersion !== 2 || input.purpose !== 'turn14-anchored-budget-state' || !integer(input.anchorRevision) || !integer(input.compactionGeneration) ||
      input.compactionGeneration > input.anchorRevision || !integer(minimumAnchorRevision) || input.anchorRevision < minimumAnchorRevision ||
      (input.anchorRevision === 0 ? input.previousStateSha256 !== null || input.compactionGeneration !== 0 : !hash(input.previousStateSha256)) ||
      !hash(input.sha256) || seal(input).sha256 !== input.sha256) fail('BUDGET_ANCHORED_STATE_INVALID');
  validateBudgetLedger(input.ledger, policy, { expectedGenesisSha256: expectedLedgerGenesisSha256 });
  if (Object.hasOwn(input, 'initialHistoricalDebt') && input.initialHistoricalDebt === undefined) fail('BUDGET_INITIAL_DEBT_INVALID');
  if (historicalDebt(input) !== null) validateInitialHistoricalDebt(input.initialHistoricalDebt, input.ledger, policy);
  return clone(input);
}
function wrap(before, ledger, policy, { revision = add(before.anchorRevision, 1), compactionGeneration = before.compactionGeneration } = {}) {
  return freeze(seal({ schemaVersion: 2, purpose: 'turn14-anchored-budget-state', anchorRevision: revision, compactionGeneration,
    previousStateSha256: before.sha256, ledger: validateBudgetLedger(ledger, policy), initialHistoricalDebt: historicalDebt(before) }));
}
export function wrapAnchoredBudgetAppend(beforeInput, nextLedger, inputPolicy) {
  const policy = validateBudgetPolicy(inputPolicy), before = validateAnchoredBudgetState(beforeInput, policy);
  verifyBudgetLedgerTransition(before.ledger, nextLedger, policy);
  assertCombinedAdmission(before, nextLedger, policy);
  return wrap(before, nextLedger, policy);
}

export function anchoredBudgetUsage(input, inputPolicy, serverTime) {
  const policy = validateBudgetPolicy(inputPolicy), state = validateAnchoredBudgetState(input, policy), at = clock(serverTime, policy, state.ledger.clock);
  const result = budgetUsage(state.ledger, policy, at);
  for (const [name, duration] of [['hour', 3600000], ['day', DAY]]) {
    for (const row of historicalDebt(state)?.buckets ?? []) {
      const untilMs = add(row.latestPossibleStartMs, duration, policy.clockSafetyMs);
      if (at.earliestMs > untilMs) continue;
      result[name].used = add(result[name].used, row.amount);
      result[name].charges.push({ amount: row.amount, untilMs, kind: 'initial-historical-debt', key: row.key });
      result[name].nextExpiryMs = Math.min(result[name].nextExpiryMs ?? Infinity, add(untilMs, 1));
    }
  }
  return result;
}
function combinedAdmission(before, policy, { maxStarts, requestClass }, serverTime) {
  for (const [name, window] of Object.entries(anchoredBudgetUsage(before, policy, serverTime))) {
    const limit = window.limit - (requestClass === 'normal' ? policy.profiles[before.ledger.profile].discoveryReserve[name] : 0);
    if (add(window.used, maxStarts) <= limit) continue;
    let remaining = window.used, retryAt = null;
    for (const charge of [...window.charges].sort((a, b) => a.untilMs - b.untilMs)) {
      remaining -= charge.amount; retryAt = add(charge.untilMs, 1); if (add(remaining, maxStarts) <= limit) break;
    }
    fail('BUDGET_ROLLING_CAP_EXHAUSTED', { window: name, used: window.used, limit, fullLimit: window.limit, requestClass, retryNotBeforeMs: retryAt });
  }
}
function assertCombinedAdmission(before, nextLedger, policy) {
  if (nextLedger.reservations.length !== before.ledger.reservations.length + 1) return;
  combinedAdmission(before, policy, nextLedger.reservations.at(-1), nextLedger.clock);
}
export function reserveAnchoredBudgetChunk(input, inputPolicy, options = {}) {
  const policy = validateBudgetPolicy(inputPolicy), before = validateAnchoredBudgetState(input, policy);
  // The unchanged V1 reducer validates the complete row and idempotent replay.
  // Its result is not sufficient admission because it cannot see this overlay.
  let reduced;
  try { reduced = reserveBudgetChunk(before.ledger, policy, options); }
  catch (error) {
    if (error?.code === 'BUDGET_ROLLING_CAP_EXHAUSTED') combinedAdmission(before, policy,
      { maxStarts: options.maxStarts, requestClass: options.requestClass ?? 'normal' }, options.serverTime);
    throw error;
  }
  if (reduced.replayed) return freeze({ state: before, reservation: reduced.reservation, replayed: true, productionAdmission: false });
  assertCombinedAdmission(before, reduced.ledger, policy);
  return freeze({ state: wrap(before, reduced.ledger, policy), reservation: reduced.reservation, replayed: false, productionAdmission: false });
}

export function budgetAnchorArtifactName(kind, { profile, owner: inputOwner, anchorRevision } = {}) {
  const who = owner(inputOwner);
  if (!['INTENT', 'GRANT', 'CHECKPOINT'].includes(kind) || !Object.hasOwn(BUDGET_PROFILES, profile) || !integer(anchorRevision)) fail('BUDGET_ANCHOR_NAME_INVALID');
  return `eci-t14-${profile}-${kind.toLowerCase()}-${who.runId}-${who.processNonce}-r${anchorRevision}`;
}

function appendProof(value, ledger, policy, at) {
  if (value === null) return [];
  exact(value, ['kind', 'terminalProofs'], 'BUDGET_ANCHOR_APPEND_PROOF_INVALID');
  if (value.kind !== 'append') fail('BUDGET_ANCHOR_APPEND_PROOF_INVALID');
  return terminalProofs(value.terminalProofs, ledger, policy, at);
}
function appendOwnerChecks(before, after, proofs, policy) {
  if (after.reservations.length === before.reservations.length + 1) {
    const who = after.reservations.at(-1).owner;
    // Expired leases alone are not proof that an old process is dead. This
    // V2 protocol is deliberately stricter than the unchanged V1 reducer.
    for (const row of before.reservations) if (!same(row.owner, who) && !closedInLedger(before, row.owner)) assertTerminalFor(proofs, row.owner, before.reservations, policy.clockSafetyMs);
  } else {
    const event = after.events.at(-1), p = assertTerminalFor(proofs, event.owner, before.reservations, policy.clockSafetyMs);
    if (event.proofSha256 !== p.proofSha256 || event.completedAtMs !== p.completedAtMs || event.conclusion !== p.conclusion) fail('BUDGET_ANCHOR_TERMINAL_PROOF_MISMATCH');
  }
}

/** New typed operations are verified here; the original append-only validator
 * is unchanged and cannot accept V2 or a compaction masquerading as append. */
export function verifyAnchoredTransition(beforeInput, afterInput, inputPolicy, { operation = 'append', proof = null, serverTime } = {}) {
  const policy = validateBudgetPolicy(inputPolicy), before = validateAnchoredBudgetState(beforeInput, policy), after = validateAnchoredBudgetState(afterInput, policy);
  const at = clock(serverTime, policy, before.ledger.clock);
  if (after.previousStateSha256 !== before.sha256 || !sameStateInvariant(before, after)) fail('BUDGET_ANCHOR_STATE_CHAIN_INVALID');
  if (operation === 'append') {
    if (after.anchorRevision !== add(before.anchorRevision, 1) || after.compactionGeneration !== before.compactionGeneration) fail('BUDGET_ANCHOR_REVISION_INVALID');
    verifyBudgetLedgerTransition(before.ledger, after.ledger, policy);
    assertCombinedAdmission(before, after.ledger, policy);
    appendOwnerChecks(before.ledger, after.ledger, appendProof(proof, before.ledger, policy, at), policy);
  } else if (operation === 'recovery') {
    validateRecoveryProof(proof);
    const actual = recoverBudgetAnchorIntents(before, policy, { intents: proof.intents, terminalProofs: proof.terminalProofs, serverTime: proof.serverTime });
    if (actual.replayed || !same(actual.state, after) || !same(actual.proof, proof)) fail('BUDGET_ANCHOR_RECOVERY_MISMATCH');
  } else if (operation === 'compaction') {
    validateCompactionProof(proof);
    const actual = compactAnchoredBudgetState(before, policy, { terminalProofs: proof.terminalProofs, serverTime: proof.serverTime, chunkIds: proof.removedChunkIds });
    if (!same(actual.state, after) || !same(actual.proof, proof)) fail('BUDGET_ANCHOR_COMPACTION_MISMATCH');
  } else fail('BUDGET_ANCHOR_OPERATION_INVALID');
  clock(at, policy, after.ledger.clock); return true;
}

const intentKeys = ['schemaVersion', 'purpose', 'kind', 'scopeMode', 'globalAccountBudgetVerified', 'productionAdmission', 'profile', 'repository', 'policySha256',
  'owner', 'chunkId', 'operation', 'genesisStateSha256', 'previousAnchorSha256', 'beforeState', 'afterState', 'proof', 'observedAt', 'artifactName', 'sha256'];
export function createBudgetAnchorIntent({ before, after, policy: inputPolicy, owner: inputOwner, chunkId, operation = 'append', proof = null,
  genesisStateSha256 = before?.anchorRevision === 0 ? before.sha256 : null, previousAnchorSha256 = null, serverTime } = {}) {
  const policy = validateBudgetPolicy(inputPolicy), base = validateAnchoredBudgetState(before, policy), target = validateAnchoredBudgetState(after, policy), who = owner(inputOwner);
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/u.test(chunkId ?? '')) fail('BUDGET_ANCHOR_NAME_INVALID');
  const at = clock(serverTime, policy, target.ledger.clock);
  if (!hash(genesisStateSha256) || base.anchorRevision === 0 && base.sha256 !== genesisStateSha256 ||
      previousAnchorSha256 !== null && !hash(previousAnchorSha256) || base.anchorRevision > 0 && !hash(previousAnchorSha256)) fail('BUDGET_ANCHOR_PREDECESSOR_REQUIRED');
  const normalizedProof = operation === 'append' && proof !== null ? { kind: 'append', terminalProofs: appendProof(proof, base.ledger, policy, at) } : clone(proof);
  verifyAnchoredTransition(base, target, policy, { operation, proof: normalizedProof, serverTime: at });
  const added = operation === 'append' && target.ledger.reservations.length > base.ledger.reservations.length ? target.ledger.reservations.at(-1) : null;
  if (added && (added.chunkId !== chunkId || added.chunkId !== `r${who.runId}-${who.processNonce}-${target.anchorRevision}` || !same(added.owner, who))) fail('BUDGET_ANCHOR_INTENT_OWNER_MISMATCH');
  const profile = base.ledger.profile;
  return freeze(seal({ schemaVersion: 1, purpose: 'turn14-budget-anchor-intent', kind: 'INTENT', scopeMode: 'two-known-repositories-only',
    globalAccountBudgetVerified: false, productionAdmission: false, profile, repository: BUDGET_PROFILES[profile], policySha256: budgetPolicySha256(policy),
    owner: who, chunkId, operation, genesisStateSha256, previousAnchorSha256, beforeState: base, afterState: target, proof: normalizedProof, observedAt: at,
    artifactName: budgetAnchorArtifactName('INTENT', { profile, owner: who, anchorRevision: target.anchorRevision }) }));
}
export function validateBudgetAnchorIntent(input, inputPolicy) {
  exact(input, intentKeys, 'BUDGET_ANCHOR_INTENT_INVALID');
  const actual = createBudgetAnchorIntent({ before: input.beforeState, after: input.afterState, policy: inputPolicy, owner: input.owner, chunkId: input.chunkId,
    operation: input.operation, proof: input.proof, genesisStateSha256: input.genesisStateSha256,
    previousAnchorSha256: input.previousAnchorSha256, serverTime: input.observedAt });
  if (!hash(input.sha256) || !same(input, actual)) fail('BUDGET_ANCHOR_INTENT_INVALID');
  return clone(actual);
}
const grantKeys = ['schemaVersion', 'purpose', 'kind', 'scopeMode', 'globalAccountBudgetVerified', 'productionAdmission', 'profile', 'repository', 'policySha256',
  'owner', 'chunkId', 'operation', 'anchorRevision', 'genesisStateSha256', 'previousAnchorSha256', 'intentSha256', 'intent', 'state', 'consumableReservation', 'observedAt', 'artifactName', 'sha256'];
export function createBudgetGrantAnchor({ intent: inputIntent, state: inputState, policy: inputPolicy, serverTime } = {}) {
  const policy = validateBudgetPolicy(inputPolicy), intent = validateBudgetAnchorIntent(inputIntent, policy), state = validateAnchoredBudgetState(inputState, policy);
  const at = clock(serverTime, policy, intent.observedAt);
  if (!same(state, intent.afterState)) fail('BUDGET_ANCHOR_CAS_READBACK_MISMATCH');
  const res = intent.operation === 'append' && state.ledger.reservations.length === intent.beforeState.ledger.reservations.length + 1 ? state.ledger.reservations.at(-1) : null;
  return freeze(seal({ schemaVersion: 1, purpose: 'turn14-budget-grant-anchor', kind: 'GRANT', scopeMode: 'two-known-repositories-only',
    globalAccountBudgetVerified: false, productionAdmission: false, profile: intent.profile, repository: intent.repository, policySha256: intent.policySha256,
    owner: clone(intent.owner), chunkId: intent.chunkId, operation: intent.operation, anchorRevision: state.anchorRevision, genesisStateSha256: intent.genesisStateSha256,
    previousAnchorSha256: intent.previousAnchorSha256,
    intentSha256: intent.sha256, intent, state, consumableReservation: clone(res), observedAt: at,
    artifactName: budgetAnchorArtifactName(res ? 'GRANT' : 'CHECKPOINT', { profile: intent.profile, owner: intent.owner, anchorRevision: state.anchorRevision }) }));
}
export function validateBudgetGrantAnchor(input, inputPolicy) {
  exact(input, grantKeys, 'BUDGET_ANCHOR_GRANT_INVALID');
  const actual = createBudgetGrantAnchor({ intent: input.intent, state: input.state, policy: inputPolicy, serverTime: input.observedAt });
  if (!hash(input.sha256) || !same(input, actual)) fail('BUDGET_ANCHOR_GRANT_INVALID');
  return clone(actual);
}

function withAccountingRows(before, policy, at, reservations, events, activeOwner) {
  const sequence = reservations.length + events.length;
  return seal({ ...before.ledger, reservations, events, activeOwner, clock: clone(at), sequence,
    previousSha256: sequence ? before.ledger.sha256 : null });
}
function terminalEvent(who, proof, at) { return { kind: 'owner-terminal-observed-no-refund', owner: clone(who), completedAtMs: proof.completedAtMs,
  conclusion: proof.conclusion, proofSha256: proof.proofSha256, observedAt: clone(at) }; }
function remainingActiveOwner(ledger, reservations, events) {
  const open = reservations.filter(r => !events.some(e => same(e.owner, r.owner)));
  if (!open.length) return null;
  const who = open.find(r => ledger.activeOwner && same(r.owner, ledger.activeOwner.owner))?.owner ?? open[0].owner;
  return { owner: clone(who), leaseUntilMs: Math.max(...open.filter(r => same(r.owner, who)).map(r => r.notAfterMs)) };
}
function validateRecoveryProof(proof) {
  exact(proof, ['schemaVersion', 'purpose', 'beforeStateSha256', 'afterStateSha256', 'sourceHighWaterRevision', 'intents', 'terminalProofs',
    'serverTime', 'addedChunkIds', 'usageBefore', 'usageAfter', 'sha256'], 'BUDGET_ANCHOR_RECOVERY_PROOF_INVALID');
  if (proof.schemaVersion !== 1 || proof.purpose !== 'turn14-full-charge-intent-recovery' || !hash(proof.sha256) || seal(proof).sha256 !== proof.sha256) fail('BUDGET_ANCHOR_RECOVERY_PROOF_INVALID');
}

/** Missing intents are charged in full even when total debt exceeds the cap.
 * This is reconciliation, NEVER a new allowance. New profile ownership still
 * requires independently authenticated terminal evidence from the host. */
export function recoverBudgetAnchorIntents(beforeInput, inputPolicy, { intents, terminalProofs: rawProofs = [], serverTime } = {}) {
  const policy = validateBudgetPolicy(inputPolicy), before = validateAnchoredBudgetState(beforeInput, policy), at = clock(serverTime, policy, before.ledger.clock);
  if (!Array.isArray(intents) || !intents.length || intents.length > 10000) fail('BUDGET_ANCHOR_RECOVERY_INTENTS_REQUIRED');
  const proofs = terminalProofs(rawProofs, before.ledger, policy, at), validated = intents.map(i => validateBudgetAnchorIntent(i, policy)).sort((a, b) => a.sha256.localeCompare(b.sha256));
  const unique = new Set(), reservations = clone(before.ledger.reservations), events = clone(before.ledger.events), addedChunkIds = [];
  let highWater = before.anchorRevision;
  for (const intent of validated) {
    if (unique.has(intent.sha256) || intent.profile !== before.ledger.profile || !sameStateInvariant(intent.beforeState, before)) fail('BUDGET_ANCHOR_RECOVERY_SCOPE_INVALID');
    unique.add(intent.sha256); clock(at, policy, intent.observedAt); highWater = Math.max(highWater, intent.afterState.anchorRevision);
    // A completed producer prevents a late server acknowledgement from reviving
    // another physical worker. The immutable high-water jump also dominates a
    // late old GRANT without reusing its planned revision.
    assertTerminalFor(proofs, intent.owner, intent.afterState.ledger.reservations, policy.clockSafetyMs);
    if (intent.operation !== 'append' || intent.afterState.ledger.reservations.length !== intent.beforeState.ledger.reservations.length + 1) continue;
    const row = intent.afterState.ledger.reservations.at(-1), old = reservations.find(r => r.chunkId === row.chunkId);
    if (old && !same(old, row)) fail('BUDGET_ANCHOR_RECOVERY_CHUNK_CONFLICT');
    if (!old) { reservations.push(clone(row)); addedChunkIds.push(row.chunkId); }
  }
  for (const row of reservations) if (!closedInLedger({ events }, row.owner)) {
    const p = proofFor(proofs, row.owner); if (p) events.push(terminalEvent(row.owner, p, at));
  }
  if (!addedChunkIds.length && highWater <= before.anchorRevision && same(events, before.ledger.events)) return freeze({ state: before, proof: null, replayed: true, productionAdmission: false });
  const ledger = withAccountingRows(before, policy, at, reservations, events, remainingActiveOwner(before.ledger, reservations, events));
  validateBudgetLedger(ledger, policy);
  const state = wrap(before, ledger, policy, { revision: add(highWater, 1) });
  const proof = seal({ schemaVersion: 1, purpose: 'turn14-full-charge-intent-recovery', beforeStateSha256: before.sha256, afterStateSha256: state.sha256,
    sourceHighWaterRevision: highWater, intents: validated, terminalProofs: proofs, serverTime: at, addedChunkIds,
    usageBefore: anchoredBudgetUsage(before, policy, at), usageAfter: anchoredBudgetUsage(state, policy, at) });
  return freeze({ state, proof, replayed: false, productionAdmission: false });
}
function validateCompactionProof(proof) {
  exact(proof, ['schemaVersion', 'purpose', 'beforeStateSha256', 'afterStateSha256', 'terminalProofs', 'serverTime', 'removedChunkIds',
    'removedEventOwnerSha256s', 'usageSha256', 'sha256'], 'BUDGET_ANCHOR_COMPACTION_PROOF_INVALID');
  if (proof.schemaVersion !== 1 || proof.purpose !== 'turn14-expired-terminal-tail-compaction' || !hash(proof.sha256) || seal(proof).sha256 !== proof.sha256) fail('BUDGET_ANCHOR_COMPACTION_PROOF_INVALID');
}
export function compactAnchoredBudgetState(beforeInput, inputPolicy, { terminalProofs: rawProofs = [], serverTime, chunkIds = null } = {}) {
  const policy = validateBudgetPolicy(inputPolicy), before = validateAnchoredBudgetState(beforeInput, policy), at = clock(serverTime, policy, before.ledger.clock);
  const proofs = terminalProofs(rawProofs, before.ledger, policy, at), candidates = before.ledger.reservations.filter(r =>
    at.earliestMs > add(r.notAfterMs, DAY, policy.clockSafetyMs) && proofFor(proofs, r.owner));
  const remove = chunkIds === null ? candidates.map(r => r.chunkId).sort() : Array.isArray(chunkIds) ? [...chunkIds].sort() : chunkIds;
  if (!Array.isArray(remove) || !remove.length || new Set(remove).size !== remove.length || remove.some(id => !candidates.some(r => r.chunkId === id))) fail('BUDGET_ANCHOR_COMPACTION_NOT_ELIGIBLE');
  const removed = new Set(remove), checkedOwners = new Set();
  for (const row of candidates.filter(r => removed.has(r.chunkId))) { const key = budgetDigest(row.owner);
    if (!checkedOwners.has(key)) { assertTerminalFor(proofs, row.owner, before.ledger.reservations, policy.clockSafetyMs); checkedOwners.add(key); } }
  const reservations = before.ledger.reservations.filter(r => !removed.has(r.chunkId)), removedEventOwnerSha256s = [];
  const events = before.ledger.events.filter(e => { if (reservations.some(r => same(r.owner, e.owner))) return true;
    assertTerminalFor(proofs, e.owner, before.ledger.reservations, policy.clockSafetyMs); removedEventOwnerSha256s.push(budgetDigest(e.owner)); return false; });
  const ledger = withAccountingRows(before, policy, at, reservations, events, remainingActiveOwner(before.ledger, reservations, events));
  validateBudgetLedger(ledger, policy);
  const state = wrap(before, ledger, policy, { compactionGeneration: add(before.compactionGeneration, 1) });
  const beforeUsage = anchoredBudgetUsage(before, policy, at), afterUsage = anchoredBudgetUsage(state, policy, at);
  if (!same(beforeUsage, afterUsage)) fail('BUDGET_ANCHOR_COMPACTION_CHANGED_USAGE');
  const proof = seal({ schemaVersion: 1, purpose: 'turn14-expired-terminal-tail-compaction', beforeStateSha256: before.sha256, afterStateSha256: state.sha256,
    terminalProofs: proofs, serverTime: at, removedChunkIds: remove, removedEventOwnerSha256s: removedEventOwnerSha256s.sort(), usageSha256: budgetDigest(beforeUsage) });
  return freeze({ state, proof, productionAdmission: false });
}

/** The branch is a cache, not the high-water authority. Missing immutable
 * evidence never means an empty ledger, and a stale branch cannot lower it. */
export function assertBudgetAnchorAuthority({ state: inputState, latestGrant: inputGrant = null, genesisStateSha256,
  expectedAnchorSha256 = null, minimumAnchorRevision = 0, intents = [], policy: inputPolicy, serverTime } = {}) {
  const policy = validateBudgetPolicy(inputPolicy), state = validateAnchoredBudgetState(inputState, policy), at = clock(serverTime, policy, state.ledger.clock);
  if (!hash(genesisStateSha256) || !Array.isArray(intents) || expectedAnchorSha256 !== null && !hash(expectedAnchorSha256) || !integer(minimumAnchorRevision)) fail('BUDGET_ANCHOR_AUTHORITY_REQUIRED');
  const validated = intents.map(i => validateBudgetAnchorIntent(i, policy)), latestGrant = inputGrant === null ? null : validateBudgetGrantAnchor(inputGrant, policy);
  if (new Set(validated.map(i => i.sha256)).size !== validated.length || new Set(validated.map(i => i.artifactName)).size !== validated.length) fail('BUDGET_ANCHOR_AMBIGUOUS_INTENTS');
  if (expectedAnchorSha256 !== null && latestGrant?.sha256 !== expectedAnchorSha256 || minimumAnchorRevision > 0 && (!latestGrant || latestGrant.anchorRevision < minimumAnchorRevision)) fail('BUDGET_ANCHOR_EXPECTED_ANCHOR_MISSING');
  if (latestGrant && latestGrant.genesisStateSha256 !== genesisStateSha256 || validated.some(i => i.genesisStateSha256 !== genesisStateSha256)) fail('BUDGET_ANCHOR_AUTHORITY_SCOPE_INVALID');
  let anchoredState = latestGrant?.state ?? (state.anchorRevision === 0 && state.sha256 === genesisStateSha256 ? state :
    validated.find(i => i.beforeState.anchorRevision === 0 && i.beforeState.sha256 === genesisStateSha256)?.beforeState);
  if (!anchoredState) fail('BUDGET_ANCHOR_EXPECTED_ANCHOR_MISSING');
  if (!sameStateInvariant(state, anchoredState)) fail('BUDGET_ANCHOR_AUTHORITY_SCOPE_INVALID');
  if (latestGrant) clock(at, policy, latestGrant.observedAt);
  for (const intent of validated) {
    clock(at, policy, intent.observedAt);
    if (intent.profile !== state.ledger.profile || !sameStateInvariant(intent.beforeState, state)) fail('BUDGET_ANCHOR_AUTHORITY_SCOPE_INVALID');
  }
  if (state.anchorRevision < anchoredState.anchorRevision || state.anchorRevision === anchoredState.anchorRevision && state.sha256 !== anchoredState.sha256)
    fail('BUDGET_ANCHOR_BRANCH_ROLLBACK', { anchoredState: clone(anchoredState) });
  let cursor = state;
  while (cursor.sha256 !== anchoredState.sha256) {
    const matches = validated.filter(i => i.afterState.sha256 === cursor.sha256);
    if (matches.length !== 1) fail('BUDGET_ANCHOR_UNRECOGNIZED_TAIL');
    cursor = matches[0].beforeState;
    if (cursor.anchorRevision < anchoredState.anchorRevision) fail('BUDGET_ANCHOR_UNRECOGNIZED_TAIL');
  }
  const unresolved = validated.filter(i => i.sha256 !== latestGrant?.intentSha256).filter(i => {
    if (i.operation !== 'append' || i.afterState.ledger.reservations.length !== i.beforeState.ledger.reservations.length + 1) return true;
    const row = i.afterState.ledger.reservations.at(-1); return !anchoredState.ledger.reservations.some(r => r.chunkId === row.chunkId && same(r, row));
  });
  const highWaterRevision = Math.max(anchoredState.anchorRevision, state.anchorRevision, ...validated.map(i => i.afterState.anchorRevision));
  const effectiveUsage = anchoredBudgetUsage(anchoredState, policy, at);
  let unresolvedChargeStarts = 0;
  for (const intent of unresolved) {
    if (intent.operation !== 'append' || intent.afterState.ledger.reservations.length !== intent.beforeState.ledger.reservations.length + 1) continue;
    const row = intent.afterState.ledger.reservations.at(-1); unresolvedChargeStarts = add(unresolvedChargeStarts, row.maxStarts);
    for (const [name, duration] of [['hour', 3600000], ['day', DAY]]) {
      const untilMs = add(row.notAfterMs, duration, policy.clockSafetyMs);
      if (at.earliestMs > untilMs) continue;
      effectiveUsage[name].used = add(effectiveUsage[name].used, row.maxStarts);
      effectiveUsage[name].charges.push({ amount: row.maxStarts, untilMs, kind: 'unanchored-intent', chunkId: row.chunkId, intentSha256: intent.sha256 });
      effectiveUsage[name].nextExpiryMs = Math.min(effectiveUsage[name].nextExpiryMs ?? Infinity, add(untilMs, 1));
    }
  }
  return freeze({ anchoredState, observedState: state, highWaterRevision, requiresRecovery: state.sha256 !== anchoredState.sha256 || unresolved.length > 0,
    unresolvedIntents: unresolved, unresolvedChargeStarts, effectiveUsage, productionAdmission: false, globalAccountBudgetVerified: false });
}
