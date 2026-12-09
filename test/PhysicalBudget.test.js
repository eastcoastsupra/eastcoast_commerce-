import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { Turn14Client } from '../src/turn14/client.js';
import { createSupplierRequestLane } from '../src/turn14/request-lane.js';
import { startSupplierPhysicalAttempt, isCommerceBudgetAdmissionStop } from '../src/turn14/physical-budget.js';
import { reviewCommerceBudgetHost, initializeCommerceBudgetHost, createCommerceBudgetSession, commerceInitialBudgetDefer } from '../src/turn14/commerce-budget-host.js';
import { fetchCommerceCatalog } from '../src/turn14/commerceCatalog.js';
import { readItemAvailability } from '../src/turn14/availability.js';
import { readItemContent, readItemFitment } from '../src/turn14/content.js';
import { budgetFixture } from './fixtures/CommerceBudgetFixture.js';

function clients(f, session, fetcher, count = 1, retries = 0) {
  const lane = createSupplierRequestLane({ now: f.now, sleep: f.sleep });
  return Array.from({ length: count }, () => new Turn14Client({ clientId: 'synthetic', clientSecret: 'synthetic', baseUrl: 'https://api.turn14.com',
    httpRuntime: { fetcher, requestLane: lane, budgetSession: session, retries, retryBaseMs: 0, now: f.now, sleep: f.sleep } }));
}
const token = () => Response.json({ access_token: 'synthetic-token', expires_in: 86400 });
const stop = error => { assert.equal(error.code, 'COMMERCE_BUDGET_ADMISSION_STOP'); assert(isCommerceBudgetAdmissionStop(error)); assert(!(error instanceof TypeError)); return true; };

test('source host remains OFF, independent toggles reject, and opaque sessions cannot be forged', async () => {
  const [policy, hostConfig] = await Promise.all(['policy','host'].map(async kind=>JSON.parse(await readFile(new URL(`../config/turn14-budget-${kind}.json`,import.meta.url),'utf8'))));
  assert.equal(policy.enabled,false);assert.equal(hostConfig.enabled,false);assert.equal(await initializeCommerceBudgetHost(),null);
  assert.equal(reviewCommerceBudgetHost({policy,hostConfig}).budgetEnforced,false);
  assert.throws(()=>reviewCommerceBudgetHost({policy,hostConfig:{...hostConfig,enabled:true}}),{code:'COMMERCE_BUDGET_HOST_INVALID'});
  assert.throws(()=>new Turn14Client({clientId:'synthetic',clientSecret:'synthetic',baseUrl:'https://api.turn14.com',httpRuntime:{budgetSession:{prepareAttempt(){},consumeNow(){}}}}),{code:'BUDGET_OPAQUE_SESSION_REQUIRED'});
});

test('OAuth, retries and401replay consume actual CAS-backed allowance and never expose credential bodies to budget events', async () => {
  const f=budgetFixture(), session=await f.session(20), starts=[];let tokens=0, gets=0;
  const [client]=clients(f,session,async(url,options)=>{
    starts.push({at:f.time,url});assert.equal(options.redirect,'error');
    if(url.endsWith('/token'))return ++tokens===1?new Response(null,{status:503}):token();
    gets++;return gets===1?new Response(null,{status:401}):gets===2?new Response(null,{status:503}):Response.json({data:[]});
  },1,1);
  await client.get('/v1/brands');assert.equal(starts.length,6);assert.equal(session.snapshot().physicalStarts,6);
  assert(starts.every((r,i)=>i===0||r.at-starts[i-1].at>=1500));assert.equal(f.ledger.reservations.length,1);
  assert.equal(f.ledger.reservations[0].maxStarts,20);assert(!JSON.stringify(f.events).includes('synthetic-token'));assert(!JSON.stringify(f.events).includes('client_secret'));
});

test('a full catalog can renew bounded200-start chunks without resetting the shared physical ordinal', async () => {
  const f=budgetFixture(), session=await f.session(), starts=[];
  const [client]=clients(f,session,async url=>{starts.push(f.time);return url.endsWith('/token')?token():Response.json({data:[]});});
  for(let i=0;i<205;i++)await client.get('/v1/brands');
  assert.equal(starts.length,206);assert.equal(session.snapshot().physicalStarts,206);assert.equal(f.ledger.reservations.length,2);
  assert(f.ledger.reservations.every(r=>r.maxStarts===200));assert.equal(f.ledger.reservations.reduce((n,r)=>n+r.maxStarts,0),400);
  assert(starts.every((at,i)=>i===0||at-starts[i-1]>=1500));assert.equal(session.snapshot().chargesRefunded,0);
});

test('two clients and concurrent page reads share one authenticated session and remain paced', async () => {
  const f=budgetFixture(), session=await f.session(20), starts=[];
  const both=clients(f,session,async url=>{starts.push(f.time);return url.endsWith('/token')?token():Response.json({data:[]});},2);
  await Promise.all(Array.from({length:12},(_,i)=>both[i%2].get('/v1/brands')));
  assert.equal(starts.length,14);assert.equal(session.snapshot().physicalStarts,14);assert(starts.every((at,i)=>i===0||at-starts[i-1]>=1500));assert.equal(f.ledger.reservations.length,1);
});

test('lost acknowledged CAS is reconciled exactly; uncertain absent CAS creates no session or network retry', async () => {
  const committed=budgetFixture({losePut:'committed'}), s=await committed.session(2);assert.equal(committed.puts,1);assert.equal(s.snapshot().reservations[0].responseReconciled,true);
  const absent=budgetFixture({losePut:'not-committed'});await assert.rejects(absent.session(2),{code:'BUDGET_CAS_RECONCILIATION_REQUIRED'});assert.equal(absent.puts,1);assert.equal(absent.ledger.reservations.length,0);
});

test('renewal denial is global, cached and never downgraded to failed-brand updates or HTTP retries', async () => {
  const f=budgetFixture({hour:3,day:100}), session=await f.session(2);let starts=0;
  const [client]=clients(f,session,async url=>{starts++;return url.endsWith('/token')?token():Response.json({data:[{id:'1',attributes:{name:'Synthetic'}}]});},1,3);
  await assert.rejects(fetchCommerceCatalog(client,{minRequestIntervalMs:250,runtime:{now:f.now,sleep:f.sleep}}),stop);
  assert.equal(starts,2);const ghCalls=f.calls.length;
  await assert.rejects(client.get('/v1/brands'),stop);assert.equal(starts,2);assert.equal(f.calls.length,ghCalls);
  for(const read of [()=>readItemContent(client,{itemId:'1'}),()=>readItemFitment(client,{itemId:'1'}),()=>readItemAvailability(client,{itemId:'1',unitsPerSku:1,restrictions:{warehouse_availability:[{location_id:'01',can_place_order:true}]}})])await assert.rejects(read(),stop);
  assert.equal(starts,2);assert.equal(f.ledger.reservations.length,1);
});

test('a second provider process cannot reuse a live first-process lease or its ordinal, even within one Actions run', async () => {
  const f=budgetFixture(), first=await f.session(2);await assert.rejects(f.session(2),{code:'BUDGET_ACTIVE_OWNER_CONFLICT'});
  assert.equal(f.ledger.reservations.length,1);assert.equal(first.snapshot().physicalStarts,0);assert.equal(f.ledger.reservations[0].maxStarts,2);
});

test('concurrent waiters crossing a grant boundary re-enter admission before any fetch without double consumption', async () => {
  const f=budgetFixture(), session=await f.session(), starts=[];
  const both=clients(f,session,async url=>{starts.push(f.time);return url.endsWith('/token')?token():Response.json({data:[]});},2);
  for(let i=0;i<195;i++)await both[0].get('/v1/brands');
  await Promise.all(Array.from({length:8},(_,i)=>both[i%2].get('/v1/brands')));
  assert.equal(starts.length,205);assert.equal(session.snapshot().physicalStarts,205);
  assert.equal(f.ledger.reservations.length,2);assert(starts.every((at,i)=>i===0||at-starts[i-1]>=1500));
  assert(f.ledger.reservations.every(r=>r.maxStarts===200));
});

test('the three existing direct documentation URLs consume the same session; arbitrary origins never fetch', async () => {
  const f=budgetFixture(), session=await f.session(10), lane=createSupplierRequestLane({now:f.now,sleep:f.sleep});let fetched=0;
  for(const url of ['https://api.turn14.com/','https://turn14.com/api_settings.php','https://www.turn14.com/options.php']){
    await startSupplierPhysicalAttempt({lane,budgetSession:session},{method:'GET',url},()=>{fetched++;return Response.json({});});
  }
  assert.equal(fetched,3);assert.equal(session.snapshot().physicalStarts,3);
  await assert.rejects(startSupplierPhysicalAttempt({lane,budgetSession:session},{method:'GET',url:'https://example.invalid/'},()=>{fetched++;}),stop);
  assert.equal(fetched,3);assert.equal(session.snapshot().physicalStarts,3);
});


test('initial safe deferral requires private actual-store denial proof and cannot be forged by an error-shaped flag',async()=>{
  assert.equal(commerceInitialBudgetDefer(Object.assign(new Error('fake'),{code:'BUDGET_ROLLING_CAP_EXHAUSTED',window:'hour',retryNotBeforeMs:1})),null);
  const f=budgetFixture({hour:3}),store=await f.createStore();let denied;
  await assert.rejects(createCommerceBudgetSession({store,owner:store.owner,maxStartsPerChunk:200,monotonicNow:f.now,sleep:f.sleep}),error=>{denied=error;return error.code==='BUDGET_ROLLING_CAP_EXHAUSTED';});
  const proof=commerceInitialBudgetDefer(denied);assert.equal(proof.code,'BUDGET_ROLLING_CAP_EXHAUSTED');assert.equal(proof.window,'hour');assert(Number.isSafeInteger(proof.retryNotBeforeMs));assert.equal(f.ledger.reservations.length,0);
});
