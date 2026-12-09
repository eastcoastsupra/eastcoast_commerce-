import test from 'node:test';
import assert from 'node:assert/strict';
import { budgetDigest, budgetUsage, reserveBudgetChunk } from '../src/turn14/budget-ledger-core.mjs';
import { createBudgetLedgerStore, isBudgetLedgerStore } from '../src/turn14/budget-ledger-store.mjs';
import { assertBudgetSession, createBudgetSession, isBudgetSession } from '../src/turn14/budget-session.mjs';
import { budgetStoreFixture, TEST_BUDGET_EPOCH } from './fixtures/budget-store-fixture.mjs';

const attempt = (method = 'GET') => ({ method, url: method === 'POST' ? 'https://api.turn14.com/v1/token' : 'https://api.turn14.com/v1/items/123' });

test('OFF source policy or host blocks before any HTTP, and arbitrary stores/sessions cannot become transport capabilities', async () => {
  const f = budgetStoreFixture();
  await assert.rejects(() => f.createStore({ policy: { ...f.policy, enabled: false } }), { code: 'BUDGET_DISABLED' });
  await assert.rejects(() => f.createStore({ hostConfig: { ...f.hostConfig, enabled: false } }), { code: 'BUDGET_DISABLED' });
  assert.equal(f.requests.length, 0); assert.equal(isBudgetLedgerStore({}), false); assert.equal(isBudgetSession({}), false);
  assert.throws(() => assertBudgetSession({ prepareAttempt() {}, consumeNow() {} }), { code: 'BUDGET_OPAQUE_SESSION_REQUIRED' });
  await assert.rejects(() => createBudgetSession({ store: { owner: {}, policy: f.policy } }), { code: 'BUDGET_SESSION_CONTEXT_INVALID' });
  const { store, session } = await f.create();
  assert.equal(isBudgetLedgerStore(store), true); assert.equal(isBudgetSession(session), true);
  assert.equal(assertBudgetSession(session), session); assert.equal(session.snapshot().globalAccountBudgetVerified, false);
});

test('fixed repository, runtime metadata, workflow definition, initial genesis and source proof fail closed', async () => {
  for (const modify of [
    f => ({ env: { ...f.env, GITHUB_REPOSITORY: 'someone/else' } }),
    f => ({ env: { ...f.env, GITHUB_RUN_ATTEMPT: '2' } }),
    f => ({ hostConfig: { ...f.hostConfig, ledger: { ...f.hostConfig.ledger, branch: 'arbitrary-branch' } } }),
    f => ({ hostConfig: { ...f.hostConfig, activation: { ...f.hostConfig.activation, genesisLedgerSha256: 'f'.repeat(64) } } }),
    f => ({ hostConfig: { ...f.hostConfig, activation: { ...f.hostConfig.activation, initialUsageEvidenceSha256: 'f'.repeat(64) } } })
  ]) { const f = budgetStoreFixture(); await assert.rejects(() => f.createStore(modify(f))); assert.equal(f.counts().puts, 0); }
  for (const [path, mutate] of [
    ['/actions/runs/1000', r => ({ ...r, repository: { full_name: 'someone/else' } })],
    ['/actions/runs/1000', r => ({ ...r, status: 'completed', conclusion: 'success' })],
    ['/actions/workflows/bulk-drafts.yml', r => ({ ...r, id: 456 })],
    ['/compare/', r => ({ ...r, merge_base_commit: { sha: 'f'.repeat(40) } })],
    ['/git/ref/heads/', r => ({ ...r, object: { sha: 'not-a-commit' } })]
  ]) { const f = budgetStoreFixture(); f.patchResponse(path, mutate); await assert.rejects(() => f.createStore()); assert.equal(f.counts().puts, 0); }
});

test('branch protection, exact orphan tree, canonical blob bytes and pinned genesis are independently mandatory', async () => {
  const cases = [
    ['/protection', r => ({ ...r, allow_force_pushes: { enabled: true } }), 'BUDGET_BRANCH_PROTECTION_REQUIRED'],
    ['/protection', r => ({ ...r, enforce_admins: { enabled: false } }), 'BUDGET_BRANCH_PROTECTION_REQUIRED'],
    ['/git/trees/', r => ({ ...r, tree: [...r.tree, { path: '.github/workflows/unreviewed.yml', type: 'blob', sha: 'f'.repeat(40) }] }), 'BUDGET_ORPHAN_LEDGER_TREE_REQUIRED'],
    ['/git/trees/', r => ({ ...r, truncated: true }), 'BUDGET_ORPHAN_LEDGER_TREE_REQUIRED'],
    ['/contents/budget/ledger.json', r => ({ ...r, sha: 'f'.repeat(40) }), 'BUDGET_LEDGER_FILE_UNVERIFIED'],
    ['/contents/budget/ledger.json', r => ({ ...r, size: r.size + 1 }), 'BUDGET_LEDGER_FILE_UNVERIFIED'],
    ['/git/commits/', r => ({ ...r, parents: [{ sha: 'f'.repeat(40) }] }), 'BUDGET_GENESIS_COMMIT_UNVERIFIED']
  ];
  for (const [path, mutate, code] of cases) {
    const f = budgetStoreFixture(); f.patchResponse(path, mutate); await assert.rejects(() => f.createStore(), { code }); assert.equal(f.counts().puts, 0);
  }
});

test('a descendant Git commit cannot roll accounting back or reprice a previous valid grant', async () => {
  const f = budgetStoreFixture(), store = await f.createStore(); await store.reserve(200);
  f.replaceLedger(f.initialLedger);
  await assert.rejects(() => f.createStore());
  const g = budgetStoreFixture(), other = await g.createStore(); await other.reserve(200);
  const reduced = g.ledger(); reduced.reservations[0].maxStarts = 1;
  g.replaceLedger(g.reseal(reduced));
  await assert.rejects(() => g.createStore());
  const h = budgetStoreFixture(), anchored = await h.createStore(); await anchored.reserve(200);
  const previous = h.ledger(), observed = anchored.nowInterval(), notBeforeMs = observed.latestMs + h.policy.clockSafetyMs;
  const forged = reserveBudgetChunk(previous, h.policy, { owner: anchored.owner, chunkId: 'forged-second-revision', maxStarts: 200,
    notBeforeMs, notAfterMs: notBeforeMs + h.policy.maxGrantDurationMs, serverTime: observed }).ledger;
  forged.reservations[0].maxStarts = 1; h.replaceLedger(h.reseal(forged));
  await assert.rejects(() => h.createStore(), { code: 'BUDGET_LEDGER_APPEND_OR_CHAIN_INVALID' });
});

test('exposed policy and activation references cannot mutate the store closure or erase historical liability', async () => {
  const f = budgetStoreFixture(), store = await f.createStore();
  assert.equal(Object.isFrozen(store.policy), true); assert.equal(Object.isFrozen(store.policy.profiles.offroad), true);
  assert.equal(Object.isFrozen(store.config.activation), true);
  assert.throws(() => { store.policy.profiles.offroad.day = 29999; }, TypeError);
  assert.throws(() => { store.config.activation.initialUsageEvidenceSha256 = 'f'.repeat(64); }, TypeError);
  assert.equal(f.ledger().seed.day, 100); assert.equal(f.counts().puts, 0);
  const granted = await store.reserve(200);
  assert.equal(Object.isFrozen(granted.reservation), true); assert.equal(Object.isFrozen(granted.reservation.owner), true);
  assert.throws(() => { granted.reservation.maxStarts = 1; }, TypeError);
  assert.equal(f.ledger().reservations[0].maxStarts, 200);
});

test('full initial unknown liability denies a reservation without initializing or resetting a ledger', async () => {
  const f = budgetStoreFixture({ seedKind: 'full-profile-unknown' }), store = await f.createStore();
  await assert.rejects(() => store.reserve(200), { code: 'BUDGET_ROLLING_CAP_EXHAUSTED' });
  assert.equal(f.counts().puts, 0); assert.equal(f.ledger().sequence, 0); assert.equal(f.ledger().seed.day, 18000);
});

test('competing real factories race through conditional PUT; only one opaque owner receives a grant', async () => {
  const f = budgetStoreFixture(), a = await f.createStore(), b = await f.createStore();
  assert.notEqual(a.owner.processNonce, b.owner.processNonce); f.barrierNextPuts(2);
  const results = await Promise.allSettled([a.reserve(200), b.reserve(200)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.filter(r => r.status === 'rejected').length, 1);
  assert.equal(f.ledger().reservations.length, 1); assert.equal(f.ledger().sequence, 1); assert.equal(f.counts().puts, 2);
  assert.equal(budgetUsage(f.ledger(), f.policy, a.nowInterval()).hour.used, 300);
});

test('lost PUT acknowledgement after commit is reconciled by exact owned grant with no second charge or blind PUT', async () => {
  const f = budgetStoreFixture(), store = await f.createStore(); f.failNext('commit-then-throw');
  const granted = await store.reserve(200);
  assert.equal(granted.reconciledResponse, true); assert.equal(f.counts().puts, 1); assert.equal(f.ledger().sequence, 1);
  assert.equal(f.ledger().reservations.length, 1); assert.equal(budgetUsage(f.ledger(), f.policy, store.nowInterval()).day.used, 300);
});

test('lost PUT acknowledgement with no exact visible commit stops the session permanently and never repeats the PUT', async () => {
  const f = budgetStoreFixture(), store = await f.createStore(); f.failNext('throw-before-commit');
  await assert.rejects(() => store.reserve(200), { code: 'BUDGET_CAS_RECONCILIATION_REQUIRED' });
  await assert.rejects(() => store.reserve(200), { code: 'BUDGET_CAS_RECONCILIATION_REQUIRED' });
  assert.equal(f.counts().puts, 1); assert.equal(f.ledger().reservations.length, 0);
  const finish = await store.finish(); assert.notEqual(finish.pendingChunkId, null); assert.equal(finish.chargesRefunded, 0);
});

test('a failed local reservation journal creates no opaque session and retains the whole committed allowance', async () => {
  const f = budgetStoreFixture(), store = await f.createStore(); let events = 0;
  await assert.rejects(() => f.createSession(store, { record: async () => { events++; throw Error('Synthetic fsync/checkpoint failure'); } }));
  assert.equal(events, 1); assert.equal(f.ledger().reservations.length, 1); assert.equal(f.counts().puts, 1);
  assert.equal(budgetUsage(f.ledger(), f.policy, store.nowInterval()).hour.used, 300);
  assert.equal(budgetUsage(f.ledger(), f.policy, store.nowInterval()).day.used, 300);
});

test('authorization errors never become empty quota or a new grant', async () => {
  const f = budgetStoreFixture(), store = await f.createStore(); f.failNext('unauthorized', { method: 'GET', path: '/actions/runs/' });
  await assert.rejects(() => store.reserve(200), { code: 'BUDGET_GITHUB_REJECTED' });
  assert.equal(f.counts().puts, 0); assert.equal(f.ledger().sequence, 0);
});

test('a real session renews bounded chunks after200 synchronous physical starts with distinct grant IDs and reset ordinals', async () => {
  const f = budgetStoreFixture(), { store, session } = await f.create(); const permits = [], physical = [];
  for (let n = 0; n < 201; n++) {
    const request = attempt(n === 0 || n === 2 ? 'POST' : 'GET'); // token, GET, renewal and retry attempts share accounting.
    await session.prepareAttempt(request); if (n) f.advance(1500);
    permits.push(session.consumeNow(request)); physical.push(f.monotonicNow());
  }
  assert(physical[0] >= 5000); assert(physical.every((t, n) => !n || t - physical[n - 1] >= 1500));
  assert.equal(permits[0].ordinal, 1); assert.equal(permits[199].ordinal, 200); assert.equal(permits[200].ordinal, 1);
  assert.notEqual(permits[199].chunkId, permits[200].chunkId); assert.equal(f.ledger().reservations.length, 2);
  assert.equal(session.snapshot().physicalStarts, 201); assert.equal(budgetUsage(f.ledger(), f.policy, store.nowInterval()).day.used, 500);
  assert.equal(session.snapshot().globalAccountBudgetVerified, false);
});

test('the synchronous gate rejects missing prepare, tight spacing, unlicensed origins and order POSTs without starting a network request', async () => {
  const f = budgetStoreFixture(), { session } = await f.create();
  assert.throws(() => session.consumeNow(attempt()), { code: 'BUDGET_SYNC_ADMISSION_UNAVAILABLE' });
  await session.prepareAttempt(attempt()); session.consumeNow(attempt());
  assert.throws(() => session.consumeNow(attempt()), { code: 'BUDGET_PHYSICAL_SPACING_REQUIRED' });
  for (const request of [{ method: 'GET', url: 'https://other.example/v1/items/123' }, { method: 'POST', url: 'https://api.turn14.com/v1/orders' },
    { method: 'POST', url: 'https://api.turn14.com/v1/token?credential=never' }]) {
    await assert.rejects(() => session.prepareAttempt(request), { code: 'BUDGET_SUPPLIER_ROUTE_REJECTED' });
  }
  assert.equal(session.snapshot().physicalStarts, 1);
});

test('stale clock authority blocks consumption until authenticated renewal; discontinuities and invalid clocks still stop', async () => {
  const f = budgetStoreFixture(), value = await f.create(); f.advance(f.policy.maxGrantDurationMs + 10000);
  assert.throws(()=>value.store.nowInterval(),{code:'BUDGET_CLOCK_ANCHOR_EXPIRED'});
  assert.throws(()=>value.session.consumeNow(attempt()),{code:'BUDGET_CLOCK_ANCHOR_EXPIRED'});
  await value.session.prepareAttempt(attempt());assert.equal(f.ledger().reservations.length,2);
  value.session.consumeNow(attempt());assert.equal(value.session.snapshot().physicalStarts,1);
  const g = budgetStoreFixture(), store = await g.createStore(); g.jumpUtc(60000);
  await assert.rejects(() => store.reserve(200), { code: 'BUDGET_GITHUB_CLOCK_DISCONTINUITY' }); assert.equal(g.counts().puts, 0);
  const h = budgetStoreFixture(); h.patchHeader('age', '30');
  await assert.rejects(() => h.createStore(), { code: 'BUDGET_GITHUB_CLOCK_UNVERIFIED' });
  const i = budgetStoreFixture(), current = await i.create(); i.advance(-1);
  await assert.rejects(() => current.session.prepareAttempt(attempt()), { code: 'BUDGET_MONOTONIC_CLOCK_INVALID' });
});

test('finish retains all charges and does not grant a different process permission to overlap a still-active job', async () => {
  const f = budgetStoreFixture(), { store, session } = await f.create(); await session.prepareAttempt(attempt()); session.consumeNow(attempt());
  const before = f.ledger(), finished = await session.finish();
  assert.equal(finished.closed, true); assert.equal(finished.chargesRefunded, 0); assert.deepEqual(f.ledger(), before);
  assert.equal(budgetUsage(f.ledger(), f.policy, store.nowInterval()).day.used, 300);
  await assert.rejects(() => session.prepareAttempt(attempt()), { code: 'BUDGET_SESSION_CLOSED' });
  const anotherProcess = await f.createStore();
  await assert.rejects(() => anotherProcess.reserve(200), { code: 'BUDGET_ACTIVE_OWNER_CONFLICT' });
});

test('independently observed completed-job metadata can retire its dead owner while preserving every full grant charge', async () => {
  const f = budgetStoreFixture(), original = await f.createStore(); await original.reserve(200); f.advance(20000);
  f.run.status = 'completed'; f.run.conclusion = 'failure'; f.run.updated_at = new Date(TEST_BUDGET_EPOCH + 10000).toISOString();
  f.addPriorRun({ ...f.run, id: 1001, status: 'in_progress', conclusion: null, updated_at: new Date(TEST_BUDGET_EPOCH + 20000).toISOString() });
  const next = await f.createStore({ env: { ...f.env, GITHUB_RUN_ID: '1001' } });
  await next.reserve(200);
  assert.equal(f.ledger().events.length, 1); assert.equal(f.ledger().reservations.length, 2); assert.equal(f.ledger().activeOwner.owner.runId, '1001');
  assert.equal(budgetUsage(f.ledger(), f.policy, next.nowInterval()).day.used, 500);
  assert.equal(f.ledger().events[0].proofSha256, budgetDigest(f.run));
});

test('request classes are selected from authenticated fixed workflow metadata rather than a caller-ready flag', async () => {
  const normal = budgetStoreFixture(), a = await normal.createStore(); assert.equal(a.requestClass, 'normal');
  const discovery = budgetStoreFixture({ workflow: 'bulk-intake.yml' }), b = await discovery.createStore(); assert.equal(b.requestClass, 'discovery');
  const commerce = budgetStoreFixture({ profile: 'commerce' }), c = await commerce.createStore(); assert.equal(c.requestClass, 'normal');
  assert.equal(c.config.scopeMode, 'two-known-repositories-only'); assert.equal(c.config.globalAccountBudgetVerified, false);
  assert.equal(isBudgetLedgerStore({ ...a }), false);
});

test('source-committed configuration and a fresh main pause cannot be replaced by caller readiness or an old grant factory',async()=>{
 const wrong=budgetStoreFixture();wrong.patchResponse('/contents/config/turn14-budget-policy.json',body=>({...body,sha:'f'.repeat(40)}));
 await assert.rejects(wrong.createStore(),{code:'BUDGET_SOURCE_CONFIG_UNVERIFIED'});assert.equal(wrong.counts().puts,0);
 const paused=budgetStoreFixture(),store=await paused.createStore();paused.policy.enabled=false;
 await assert.rejects(store.reserve(20),{code:'BUDGET_DISABLED'});assert.equal(paused.counts().puts,0);
});
