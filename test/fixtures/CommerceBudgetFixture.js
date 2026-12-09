import { budgetStoreFixture } from './budget-store-fixture.mjs';

export function budgetFixture({ hour = 1500, losePut = null } = {}) {
  // A nearly-full real profile leaves exactly one two-start grant. No
  // production limit or policy flag is weakened to force a denial fixture.
  const nearFull = hour === 3, seed = nearFull ? 1498 : 1;
  const f = budgetStoreFixture({ profile: 'commerce', seedHour: seed, seedDay: seed });
  const events = [];
  if (losePut) f.failNext(losePut === 'committed' ? 'commit-then-throw' : 'throw-before-commit');
  return { ...f, events, now: f.monotonicNow, calls: f.requests,
    get ledger() { return f.ledger(); }, get puts() { return f.counts().puts; }, get time() { return f.monotonicNow(); },
    async session(maxStartsPerChunk = 200, overrides = {}) {
      const store = await f.createStore({ env: { ...f.env, ...overrides } });
      return f.createSession(store, { maxStartsPerChunk, record: async value => events.push(structuredClone(value)) });
    } };
}
