import { createHash } from 'node:crypto';

/** Pure accounting only. These functions perform no I/O and mint no transport
 * capability. A host must authenticate the policy, branch ancestry, clock and
 * terminal-job evidence, then commit the exact reduction with SHA-CAS before
 * constructing its private physical-attempt gate. */
export const BUDGET_PROFILES = Object.freeze({
  offroad: 'eastcoastsupra/East-Coast-Offroad',
  commerce: 'eastcoastsupra/eastcoast_commerce-'
});
const WINDOWS = Object.freeze({ hour: 3600000, day: 86400000 });
const V1_ALLOCATION = Object.freeze({ offroad: { hour: 2800, day: 18000 }, commerce: { hour: 1500, day: 8000 } });
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const integer = value => Number.isSafeInteger(value) && value >= 0;
const positive = value => integer(value) && value > 0;
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const text = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 2000 && !/[\u0000-\u001f\u007f]/u.test(value);
const clone = value => structuredClone(value);
const fail = (code, extra = {}) => { throw Object.assign(new Error(code), { code, ...extra }); };
const exact = (value, keys, code) => { if (!object(value) || Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) fail(code); };
const safeAdd = (...values) => { const result = values.reduce((a, b) => a + b, 0); if (!integer(result)) fail('BUDGET_TIME_OR_COUNT_OVERFLOW'); return result; };
const stable = value => Array.isArray(value) ? value.map(stable) : object(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
export const budgetDigest = value => createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');

export function validateBudgetPolicy(input) {
  exact(input, ['schemaVersion', 'purpose', 'enabled', 'allocationId', 'vendorEvidence', 'profiles', 'maxChunkStarts',
    'maxGrantDurationMs', 'maxClockIntervalMs', 'clockSafetyMs'], 'BUDGET_POLICY_SCHEMA_INVALID');
  if (input.schemaVersion !== 1 || input.purpose !== 'known-repository-turn14-budget-policy' || typeof input.enabled !== 'boolean' ||
      input.allocationId !== 'eastcoast-known-repositories-v1' || !positive(input.maxChunkStarts) || input.maxChunkStarts > 200 ||
      !positive(input.maxGrantDurationMs) || input.maxGrantDurationMs > 480000 || !positive(input.maxClockIntervalMs) ||
      input.maxClockIntervalMs > 30000 || !positive(input.clockSafetyMs) || input.clockSafetyMs < input.maxClockIntervalMs ||
      input.clockSafetyMs > 60000) fail('BUDGET_POLICY_INVALID');
  const evidence = input.vendorEvidence;
  exact(evidence, ['reference', 'sha256', 'statementDate', 'accountLabel', 'limits'], 'BUDGET_VENDOR_EVIDENCE_INVALID');
  exact(evidence.limits, ['getPerSecond', 'postPerSecond', 'getPerHour', 'getPerDay'], 'BUDGET_VENDOR_EVIDENCE_INVALID');
  if (!text(evidence.reference) || !hash(evidence.sha256) || evidence.statementDate !== '2026-11-11' || evidence.accountLabel !== 'East Coast Supra' ||
      evidence.limits.getPerSecond !== 5 || evidence.limits.postPerSecond !== 2 || evidence.limits.getPerHour !== 5000 || evidence.limits.getPerDay !== 30000) fail('BUDGET_VENDOR_EVIDENCE_INVALID');
  exact(input.profiles, Object.keys(BUDGET_PROFILES), 'BUDGET_PROFILE_POLICY_INVALID');
  for (const [profile, repository] of Object.entries(BUDGET_PROFILES)) {
    const row = input.profiles[profile];
    exact(row, ['repository', 'hour', 'day', 'discoveryReserve'], 'BUDGET_PROFILE_POLICY_INVALID');
    exact(row.discoveryReserve, ['hour', 'day'], 'BUDGET_PROFILE_POLICY_INVALID');
    // Independent repository ledgers are safe together only with the SAME
    // allocation. A locally valid sum cannot authorize unilateral reallocation.
    if (row.repository !== repository || !positive(row.hour) || !positive(row.day) || row.hour > row.day ||
        row.hour !== V1_ALLOCATION[profile].hour || row.day !== V1_ALLOCATION[profile].day ||
        !integer(row.discoveryReserve.hour) || !integer(row.discoveryReserve.day) || row.discoveryReserve.hour >= row.hour ||
        row.discoveryReserve.day >= row.day || row.discoveryReserve.hour > row.discoveryReserve.day ||
        profile === 'offroad' && (row.discoveryReserve.hour !== 200 || row.discoveryReserve.day !== 400) ||
        profile === 'commerce' && (row.discoveryReserve.hour !== 0 || row.discoveryReserve.day !== 0)) fail('BUDGET_PROFILE_POLICY_INVALID');
  }
  if (Object.values(input.profiles).reduce((n, p) => n + p.hour, 0) >= evidence.limits.getPerHour ||
      Object.values(input.profiles).reduce((n, p) => n + p.day, 0) >= evidence.limits.getPerDay) fail('BUDGET_COMBINED_ALLOCATION_EXCEEDS_LIMIT');
  return clone(input);
}

/** The operational enable flag cannot reset existing accounting liability. */
export function budgetPolicySha256(input) {
  const { enabled, ...policy } = validateBudgetPolicy(input);
  return budgetDigest(policy);
}

function clock(input, policy, previous = null) {
  exact(input, ['earliestMs', 'latestMs'], 'BUDGET_SERVER_CLOCK_INVALID');
  if (!integer(input.earliestMs) || !integer(input.latestMs) || input.latestMs < input.earliestMs ||
      input.latestMs - input.earliestMs > policy.maxClockIntervalMs) fail('BUDGET_SERVER_CLOCK_INVALID');
  if (previous && (input.earliestMs < previous.earliestMs || input.latestMs < previous.latestMs)) fail('BUDGET_SERVER_CLOCK_REGRESSION');
  return clone(input);
}
function owner(input) {
  exact(input, ['runId', 'headSha', 'runAttempt', 'processNonce'], 'BUDGET_OWNER_INVALID');
  if (!/^[1-9]\d{0,19}$/u.test(input.runId ?? '') || !/^[a-f0-9]{40}$/u.test(input.headSha ?? '') || input.runAttempt !== 1 ||
      !/^[a-f0-9]{32}$/u.test(input.processNonce ?? '')) fail('BUDGET_OWNER_INVALID');
  return clone(input);
}
const sameOwner = (a, b) => budgetDigest(a) === budgetDigest(b);
function seed(input, policy, profile, serverTime) {
  exact(input, ['kind', 'reference', 'sourceSha256', 'latestPossibleStartMs', 'hour', 'day'], 'BUDGET_INITIAL_SEED_REQUIRED');
  const limits = policy.profiles[profile];
  if (!['historical-upper-bound', 'full-profile-unknown'].includes(input.kind) || !text(input.reference) || !hash(input.sourceSha256) ||
      !integer(input.latestPossibleStartMs) || input.latestPossibleStartMs < serverTime.latestMs ||
      input.latestPossibleStartMs > safeAdd(serverTime.latestMs, policy.clockSafetyMs) || !positive(input.hour) || !positive(input.day) || input.hour > input.day ||
      input.kind === 'full-profile-unknown' && (input.hour !== limits.hour || input.day !== limits.day)) fail('BUDGET_INITIAL_SEED_REQUIRED');
  return clone(input);
}
function seal(value) { const output = clone(value); delete output.sha256; return { ...output, sha256: budgetDigest(output) }; }
function genesisValue(ledger) { return { allocationId: ledger.allocationId, profile: ledger.profile, repository: ledger.repository,
  policySha256: ledger.policySha256, createdAtMs: ledger.createdAtMs, seed: ledger.seed }; }

export function createBudgetLedger(input, { profile, seed: initialSeed, serverTime } = {}) {
  const policy = validateBudgetPolicy(input);
  if (!Object.hasOwn(BUDGET_PROFILES, profile)) fail('BUDGET_PROFILE_INVALID');
  const observed = clock(serverTime, policy), initial = seed(initialSeed, policy, profile, observed);
  const ledger = { schemaVersion: 1, purpose: 'turn14-profile-budget-ledger', allocationId: policy.allocationId, profile,
    repository: BUDGET_PROFILES[profile], policySha256: budgetPolicySha256(policy), createdAtMs: observed.latestMs,
    seed: initial, genesisSha256: null, sequence: 0, previousSha256: null, clock: observed,
    activeOwner: null, reservations: [], events: [] };
  ledger.genesisSha256 = budgetDigest(genesisValue(ledger));
  return seal(ledger);
}

function validateReservation(row, policy) {
  exact(row, ['chunkId', 'owner', 'requestClass', 'maxStarts', 'notBeforeMs', 'notAfterMs', 'reservedAt'], 'BUDGET_RESERVATION_INVALID');
  if (!/^[a-z0-9][a-z0-9-]{0,99}$/u.test(row.chunkId ?? '') || !positive(row.maxStarts) || row.maxStarts > policy.maxChunkStarts ||
      !integer(row.notBeforeMs) || !integer(row.notAfterMs) || row.notAfterMs <= row.notBeforeMs ||
      row.notAfterMs - row.notBeforeMs > policy.maxGrantDurationMs || !['normal', 'discovery'].includes(row.requestClass)) fail('BUDGET_RESERVATION_INVALID');
  owner(row.owner); const at = clock(row.reservedAt, policy);
  if (row.notBeforeMs !== safeAdd(at.latestMs, policy.clockSafetyMs)) fail('BUDGET_RESERVATION_INVALID');
}
function validateEvent(row, ledger, policy) {
  exact(row, ['kind', 'owner', 'completedAtMs', 'conclusion', 'proofSha256', 'observedAt'], 'BUDGET_TERMINAL_EVENT_INVALID');
  const observed = clock(row.observedAt, policy); owner(row.owner);
  if (row.kind !== 'owner-terminal-observed-no-refund' || !integer(row.completedAtMs) || row.completedAtMs > observed.earliestMs - policy.clockSafetyMs ||
      !['success', 'failure', 'cancelled', 'timed_out'].includes(row.conclusion) || !hash(row.proofSha256) ||
      !ledger.reservations.some(r => sameOwner(r.owner, row.owner))) fail('BUDGET_TERMINAL_EVENT_INVALID');
}
export function validateBudgetLedger(input, inputPolicy, { profile = input?.profile, expectedGenesisSha256 = null } = {}) {
  const policy = validateBudgetPolicy(inputPolicy);
  exact(input, ['schemaVersion', 'purpose', 'allocationId', 'profile', 'repository', 'policySha256', 'createdAtMs', 'seed', 'genesisSha256',
    'sequence', 'previousSha256', 'clock', 'activeOwner', 'reservations', 'events', 'sha256'], 'BUDGET_LEDGER_SCHEMA_INVALID');
  if (!Object.hasOwn(BUDGET_PROFILES, profile) || input.profile !== profile || input.repository !== BUDGET_PROFILES[profile] || input.schemaVersion !== 1 ||
      input.purpose !== 'turn14-profile-budget-ledger' || input.allocationId !== policy.allocationId || input.policySha256 !== budgetPolicySha256(policy) ||
      !integer(input.createdAtMs) || !integer(input.sequence) || input.sequence === 0 && input.previousSha256 !== null || input.sequence > 0 && !hash(input.previousSha256) ||
      !Array.isArray(input.reservations) || input.reservations.length > 100000 || !Array.isArray(input.events) || input.events.length > input.reservations.length ||
      input.sequence !== input.reservations.length + input.events.length ||
      !hash(input.sha256) || seal(input).sha256 !== input.sha256 || !hash(input.genesisSha256) || budgetDigest(genesisValue(input)) !== input.genesisSha256 ||
      expectedGenesisSha256 !== null && expectedGenesisSha256 !== input.genesisSha256) fail('BUDGET_LEDGER_INVALID');
  clock(input.clock, policy);
  // Genesis liability remains immutable; validate its original cutoff rather
  // than incorrectly requiring a new seed every time the clock advances.
  seed(input.seed, policy, profile, { earliestMs: input.createdAtMs, latestMs: input.createdAtMs });
  if (input.clock.latestMs < input.createdAtMs) fail('BUDGET_LEDGER_INVALID');
  const chunks = new Set();
  for (const row of input.reservations) {
    validateReservation(row, policy);
    if (chunks.has(row.chunkId) || row.reservedAt.latestMs > input.clock.latestMs) fail('BUDGET_LEDGER_INVALID');
    chunks.add(row.chunkId);
  }
  const closed = new Set();
  for (const event of input.events) { validateEvent(event, input, policy); const key = budgetDigest(event.owner);
    if (closed.has(key) || event.observedAt.latestMs > input.clock.latestMs) fail('BUDGET_LEDGER_INVALID'); closed.add(key); }
  if (input.activeOwner !== null) {
    exact(input.activeOwner, ['owner', 'leaseUntilMs'], 'BUDGET_LEDGER_OWNER_INVALID'); owner(input.activeOwner.owner);
    const leases = input.reservations.filter(r => sameOwner(r.owner, input.activeOwner.owner));
    if (!leases.length || input.activeOwner.leaseUntilMs !== Math.max(...leases.map(r => r.notAfterMs)) || closed.has(budgetDigest(input.activeOwner.owner))) fail('BUDGET_LEDGER_OWNER_INVALID');
  }
  return clone(input);
}

export function budgetUsage(input, inputPolicy, serverTime) {
  const policy = validateBudgetPolicy(inputPolicy), ledger = validateBudgetLedger(input, policy), at = clock(serverTime, policy, ledger.clock);
  return Object.fromEntries(Object.entries(WINDOWS).map(([name, duration]) => {
    const charges = [{ amount: ledger.seed[name], untilMs: safeAdd(ledger.seed.latestPossibleStartMs, duration, policy.clockSafetyMs), kind: 'seed' },
      ...ledger.reservations.map(r => ({ amount: r.maxStarts, untilMs: safeAdd(r.notAfterMs, duration, policy.clockSafetyMs), kind: 'reservation', chunkId: r.chunkId }))]
      .filter(r => r.untilMs >= at.earliestMs);
    const used = charges.reduce((n, row) => safeAdd(n, row.amount), 0);
    return [name, { used, limit: policy.profiles[ledger.profile][name], nextExpiryMs: charges.length ? Math.min(...charges.map(c => safeAdd(c.untilMs, 1))) : null, charges }];
  }));
}

function next(ledger, observed, patch) { return seal({ ...ledger, ...patch, sequence: safeAdd(ledger.sequence, 1), previousSha256: ledger.sha256, clock: observed }); }
export function reserveBudgetChunk(input, inputPolicy, { owner: requestedOwner, chunkId, requestClass = 'normal', maxStarts, notBeforeMs, notAfterMs, serverTime } = {}) {
  const policy = validateBudgetPolicy(inputPolicy), ledger = validateBudgetLedger(input, policy), observed = clock(serverTime, policy, ledger.clock), who = owner(requestedOwner);
  const row = { chunkId, owner: who, requestClass, maxStarts, notBeforeMs, notAfterMs, reservedAt: observed };
  const existing = ledger.reservations.find(r => r.chunkId === chunkId);
  if (existing) {
    const same = { ...row, reservedAt: existing.reservedAt }; validateReservation(same, policy);
    if (budgetDigest(same) !== budgetDigest(existing)) fail('BUDGET_IDEMPOTENCY_CONFLICT');
    if (observed.earliestMs > existing.notAfterMs || ledger.events.some(e => sameOwner(e.owner, who))) fail('BUDGET_RESERVATION_NO_LONGER_USABLE');
    return { ledger, reservation: clone(existing), replayed: true, productionAdmission: false };
  }
  validateReservation(row, policy);
  if (ledger.events.some(e => sameOwner(e.owner, who))) fail('BUDGET_OWNER_ALREADY_TERMINAL');
  if (ledger.activeOwner && !sameOwner(ledger.activeOwner.owner, who) &&
      observed.earliestMs <= safeAdd(ledger.activeOwner.leaseUntilMs, policy.clockSafetyMs)) fail('BUDGET_ACTIVE_OWNER_CONFLICT');
  const usage = budgetUsage(ledger, policy, observed);
  for (const [name, window] of Object.entries(usage)) {
    const admissionLimit = window.limit - (requestClass === 'normal' ? policy.profiles[ledger.profile].discoveryReserve[name] : 0);
    if (safeAdd(window.used, maxStarts) <= admissionLimit) continue;
    let remaining = window.used, retryAt = null;
    for (const charge of [...window.charges].sort((a, b) => a.untilMs - b.untilMs)) {
      remaining -= charge.amount; retryAt = safeAdd(charge.untilMs, 1); if (safeAdd(remaining, maxStarts) <= admissionLimit) break;
    }
    fail('BUDGET_ROLLING_CAP_EXHAUSTED', { window: name, used: window.used, limit: admissionLimit, fullLimit: window.limit, requestClass, retryNotBeforeMs: retryAt });
  }
  const leaseUntilMs = Math.max(notAfterMs, ledger.activeOwner && sameOwner(ledger.activeOwner.owner, who) ? ledger.activeOwner.leaseUntilMs : 0);
  const output = next(ledger, observed, { reservations: [...ledger.reservations, row], activeOwner: { owner: who, leaseUntilMs } });
  verifyBudgetLedgerTransition(ledger, output, policy);
  return { ledger: output, reservation: clone(row), replayed: false, productionAdmission: false };
}

/** Terminal evidence is authenticated by the host, not by a caller-ready flag.
 * Ending a dead worker lease NEVER refunds any reserved physical attempts. */
export function recordBudgetOwnerTerminal(input, inputPolicy, { owner: requestedOwner, receipt, serverTime } = {}) {
  const policy = validateBudgetPolicy(inputPolicy), ledger = validateBudgetLedger(input, policy), observed = clock(serverTime, policy, ledger.clock), who = owner(requestedOwner);
  exact(receipt, ['repository', 'runId', 'runAttempt', 'headSha', 'completedAtMs', 'conclusion', 'proofSha256'], 'BUDGET_TERMINAL_PROOF_INVALID');
  if (receipt.repository !== ledger.repository || receipt.runId !== who.runId || receipt.runAttempt !== who.runAttempt || receipt.headSha !== who.headSha) fail('BUDGET_TERMINAL_PROOF_INVALID');
  const event = { kind: 'owner-terminal-observed-no-refund', owner: who, completedAtMs: receipt.completedAtMs,
    conclusion: receipt.conclusion, proofSha256: receipt.proofSha256, observedAt: observed }; validateEvent(event, ledger, policy);
  const old = ledger.events.find(e => sameOwner(e.owner, who));
  if (old) {
    if (budgetDigest({ ...event, observedAt: old.observedAt }) !== budgetDigest(old)) fail('BUDGET_TERMINAL_PROOF_CONFLICT');
    return ledger;
  }
  const output = next(ledger, observed, { events: [...ledger.events, event], activeOwner: ledger.activeOwner && sameOwner(ledger.activeOwner.owner, who) ? null : ledger.activeOwner });
  verifyBudgetLedgerTransition(ledger, output, policy); return output;
}

export function verifyBudgetLedgerTransition(previousInput, nextInput, inputPolicy) {
  const policy = validateBudgetPolicy(inputPolicy), previous = validateBudgetLedger(previousInput, policy), output = validateBudgetLedger(nextInput, policy);
  if (output.sequence !== safeAdd(previous.sequence, 1) || output.previousSha256 !== previous.sha256 || output.genesisSha256 !== previous.genesisSha256 ||
      budgetDigest(genesisValue(output)) !== budgetDigest(genesisValue(previous)) || output.reservations.length < previous.reservations.length || output.events.length < previous.events.length ||
      output.reservations.length - previous.reservations.length + output.events.length - previous.events.length !== 1 ||
      budgetDigest(output.reservations.slice(0, previous.reservations.length)) !== budgetDigest(previous.reservations) ||
      budgetDigest(output.events.slice(0, previous.events.length)) !== budgetDigest(previous.events)) fail('BUDGET_LEDGER_APPEND_OR_CHAIN_INVALID');
  clock(output.clock, policy, previous.clock);
  let expectedOwner = previous.activeOwner;
  if (output.reservations.length === previous.reservations.length + 1) {
    const row = output.reservations.at(-1);
    if (budgetDigest(row.reservedAt) !== budgetDigest(output.clock) || previous.events.some(e => sameOwner(e.owner, row.owner)) ||
        previous.activeOwner && !sameOwner(previous.activeOwner.owner, row.owner) &&
        output.clock.earliestMs <= safeAdd(previous.activeOwner.leaseUntilMs, policy.clockSafetyMs)) fail('BUDGET_LEDGER_APPEND_OR_CHAIN_INVALID');
    const usage = budgetUsage(previous, policy, output.clock);
    for (const [name, window] of Object.entries(usage)) {
      const limit = window.limit - (row.requestClass === 'normal' ? policy.profiles[previous.profile].discoveryReserve[name] : 0);
      if (safeAdd(window.used, row.maxStarts) > limit) fail('BUDGET_LEDGER_APPEND_OR_CHAIN_INVALID');
    }
    expectedOwner = { owner: row.owner, leaseUntilMs: Math.max(row.notAfterMs,
      previous.activeOwner && sameOwner(previous.activeOwner.owner, row.owner) ? previous.activeOwner.leaseUntilMs : 0) };
  } else {
    const event = output.events.at(-1);
    if (budgetDigest(event.observedAt) !== budgetDigest(output.clock) || previous.events.some(e => sameOwner(e.owner, event.owner))) fail('BUDGET_LEDGER_APPEND_OR_CHAIN_INVALID');
    if (previous.activeOwner && sameOwner(previous.activeOwner.owner, event.owner)) expectedOwner = null;
  }
  if (budgetDigest(output.activeOwner) !== budgetDigest(expectedOwner)) fail('BUDGET_LEDGER_APPEND_OR_CHAIN_INVALID');
  return true;
}
