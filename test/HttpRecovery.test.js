import test from 'node:test';
import assert from 'node:assert/strict';
import { requestJson } from '../src/lib/http.js';
import { Turn14Client } from '../src/turn14/client.js';
import { createSupplierRequestLane } from '../src/turn14/request-lane.js';

async function retryCase(header, expected, { status = 429, now = Date.parse('2026-12-09T00:00:00Z') } = {}) {
  let calls = 0; const waits = [];
  await requestJson('https://synthetic.invalid/read', {}, {
    retries: 1, retryBaseMs: 1000, random: () => 0, now: () => now,
    sleep: async ms => { waits.push(ms); },
    fetcher: async () => ++calls === 1
      ? new Response(null, { status, headers: header === null ? {} : { 'retry-after': header } })
      : Response.json({ ok: true })
  });
  assert.deepEqual(waits, expected);
  assert.equal(calls, 2);
}

test('429/5xx without Retry-After back off; malformed or negative values do not disable backoff', async () => {
  for (const header of [null, '', '-1', 'nonsense']) await retryCase(header, [1000]);
  await retryCase(null, [1000], { status: 503 });
});

test('Retry-After seconds and HTTP-date preserve supplier cooldowns longer than local cap', async () => {
  await retryCase('3600', [3600000]);
  await retryCase('Wed, 09 Dec 2026 01:00:00 GMT', [3600000]);
  await retryCase('0', []);
  await retryCase('Wed, 09 Dec 2026 00:00:00 GMT', []);
  await retryCase('3000000', [2147483647, 852516353]);
});

test('unrepresentably long supplier cooldowns stop instead of retrying earlier', async () => {
  let calls = 0;
  await assert.rejects(requestJson('https://synthetic.invalid/read', {}, {
    retries: 1,
    fetcher: async () => { calls++; return new Response(null, { status: 429, headers: { 'retry-after': '99999999999999999999999' } }); }
  }), /supported waiting range/u);
  assert.equal(calls, 1);
});

test('finished attempt timeout is cleared before retry wait; transport failures also back off', async () => {
  const signals = []; let calls = 0;
  await requestJson('https://synthetic.invalid/read', {}, {
    timeoutMs: 5, retries: 1, retryBaseMs: 1000, random: () => 0,
    fetcher: async (_, options) => {
      signals.push(options.signal);
      if (++calls === 1) throw new TypeError('synthetic network failure');
      return Response.json({ ok: true });
    },
    sleep: async ms => {
      assert.equal(ms, 1000);
      await new Promise(resolve => setTimeout(resolve, 15));
      assert.equal(signals[0].aborted, false);
    }
  });
  assert.equal(calls, 2);
});

test('retries zero never replays a mutation after rate limit or transport error', async () => {
  for (const failure of [() => new Response(null, { status: 429 }), () => { throw new TypeError('synthetic'); }]) {
    let calls = 0;
    await assert.rejects(requestJson('https://synthetic.invalid/write', { method: 'PATCH' }, {
      retries: 0, fetcher: async () => { calls++; return failure(); }
    }));
    assert.equal(calls, 1);
  }
});

function clientFixture(fetcher) {
  let now = 0; const starts = [];
  const lane = createSupplierRequestLane({ now: () => now, sleep: async ms => { now += ms; } });
  const client = new Turn14Client({ clientId: 'synthetic', clientSecret: 'synthetic', baseUrl: 'https://api.turn14.com',
    httpRuntime: { retries: 0, requestLane: lane, now: () => now,
      fetcher: async (url, options) => { starts.push(now); return fetcher(url, options); }
    } });
  return { client, starts, setNow: value => { now = value; } };
}

test('concurrent GETs coalesce token acquisition; expiry renews before another supplier GET', async () => {
  let tokenCalls = 0;
  const f = clientFixture(async url => url.endsWith('/token')
    ? Response.json({ access_token: `synthetic-${++tokenCalls}`, expires_in: 3600 }) : Response.json({ data: [] }));
  await Promise.all([f.client.get('/v1/brands'), f.client.get('/v1/brands')]);
  assert.equal(tokenCalls, 1);
  f.setNow(3600000);
  await f.client.get('/v1/brands');
  assert.equal(tokenCalls, 2);
  assert.ok(f.starts.every((at, i) => i === 0 || at - f.starts[i - 1] >= 1500));
});

test('401 renews and replays GET only once, using the paced lane; 403 never renews', async () => {
  for (const denied of [401, 403]) {
    let tokens = 0, reads = 0;
    const f = clientFixture(async url => {
      if (url.endsWith('/token')) return Response.json({ access_token: `synthetic-${++tokens}`, expires_in: 3600 });
      reads++; return new Response(null, { status: denied });
    });
    await assert.rejects(f.client.get('/v1/brands'), error => error.status === denied);
    assert.equal(tokens, denied === 401 ? 2 : 1);
    assert.equal(reads, denied === 401 ? 2 : 1);
    assert.ok(f.starts.every((at, i) => i === 0 || at - f.starts[i - 1] >= 1500));
  }
});

test('renewed credentials recover a rejected token and are reused by following GETs', async () => {
  let tokens = 0;
  const f = clientFixture(async (url, options) => url.endsWith('/token')
    ? Response.json({ access_token: `synthetic-${++tokens}`, expires_in: 3600 })
    : options.headers.authorization === 'Bearer synthetic-1' ? new Response(null, { status: 401 }) : Response.json({ data: [] }));
  await f.client.get('/v1/brands');
  await f.client.get('/v1/brands');
  assert.equal(tokens, 2);
});

test('concurrent 401s share one renewal instead of invalidating the renewed token', async () => {
  let tokens = 0;
  const f = clientFixture(async (url, options) => url.endsWith('/token')
    ? Response.json({ access_token: `synthetic-${++tokens}`, expires_in: 3600 })
    : options.headers.authorization === 'Bearer synthetic-1' ? new Response(null, { status: 401 }) : Response.json({ data: [] }));
  await Promise.all([f.client.get('/v1/brands'), f.client.get('/v1/brands')]);
  assert.equal(tokens, 2);
});

test('invalid token expiries fail without GET and a failed token response does not poison later renewal', async () => {
  for (const expiry of [0, -1, null, '', true, 'invalid', 1e100]) {
    let calls = 0;
    const f = clientFixture(async url => {
      assert.ok(url.endsWith('/token'));
      return Response.json({ access_token: 'synthetic', expires_in: ++calls === 1 ? expiry : 3600 });
    });
    await assert.rejects(f.client.getAccessToken(), /invalid token or expiry/u);
    assert.equal(await f.client.getAccessToken(), 'synthetic');
    assert.equal(calls, 2);
  }
});
