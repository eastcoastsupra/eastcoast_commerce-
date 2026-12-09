import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { actionsStoreFixture, NOW } from './fixtures/budget-actions-store-fixture.mjs';
import { budgetDigest, reserveBudgetChunk } from '../src/turn14/budget-ledger-core.mjs';
import { wrapAnchoredBudgetAppend, createBudgetAnchorIntent, createAnchoredBudgetState } from '../src/turn14/budget-anchor-core.mjs';
import { isBudgetArtifactAck } from '../src/turn14/budget-artifact-runtime.mjs';
import { verifyActionsBudgetProducerHeader } from '../src/turn14/budget-actions-store.mjs';
async function fixture(t,options){const f=await actionsStoreFixture(options);t.after(()=>f.cleanup());return f;}
const rejects=(p,code)=>assert.rejects(p,e=>e.code===code);

test('Actions budget host requires immutable INTENT ACK before one CAS and GRANT ACK before any returned reservation',async t=>{
  const f=await fixture(t),store=await f.create(),result=await store.reserve(200);
  assert.equal(isBudgetArtifactAck(result.grantAck),true);assert.equal(result.reservation.maxStarts,200);assert.equal(result.reservation.owner.processNonce,'c'.repeat(32));
  assert.equal(f.state().anchorRevision,1);assert.equal(f.state().ledger.reservations.length,1);assert.equal(result.ledgerSha256,f.state().ledger.sha256);assert.equal(result.anchoredStateSha256,f.state().sha256);
  assert.deepEqual(f.sdkCalls.map(c=>c.name.split('-')[3]),['genesis','intent','grant']);assert.equal(f.calls.filter(c=>c.method==='PUT').length,1);
  const intent=JSON.parse(f.sdkCalls[1].bytes),grant=JSON.parse(f.sdkCalls[2].bytes);assert.equal(grant.payload.intentSha256,intent.payload.sha256);assert.equal(grant.payload.consumableReservation.maxStarts,200);
  assert.equal(grant.history.pendingProducerRuns[0].runId,'1000');assert.equal(Object.keys(grant.history.workflowWatermarks).length,18);assert.equal(grant.history.unresolvedIntents.length,0);
  assert.equal((await store.finish()).chargesRefunded,0);
});

test('one process renews a second unique reservation without reusing the first grant',async t=>{
  const f=await fixture(t),store=await f.create(),a=await store.reserve(200),b=await store.reserve(1);
  assert.notEqual(a.reservation.chunkId,b.reservation.chunkId);assert.equal(f.state().ledger.reservations.length,2);assert.equal(f.state().anchorRevision,2);
  assert.equal(f.sdkCalls.length,5);assert.equal(b.reservation.maxStarts,1);
});

test('lost exact CAS acknowledgement reconciles once, while absent CAS never exposes a grant and stays charged as an INTENT',async t=>{
  await t.test('committed CAS',async t=>{const f=await fixture(t),store=await f.create();f.failCas('after');const r=await store.reserve(2);assert.equal(r.reconciledResponse,true);assert.equal(f.calls.filter(c=>c.method==='PUT').length,1);assert.equal(isBudgetArtifactAck(r.grantAck),true);});
  await t.test('absent CAS',async t=>{const f=await fixture(t),store=await f.create();f.failCas('before');await rejects(store.reserve(2),'BUDGET_ACTIONS_CAS_UNCERTAIN');assert.equal(f.state().anchorRevision,0);assert.equal(f.sdkCalls.length,2);await rejects(store.reserve(2),'BUDGET_ACTIONS_CAS_UNCERTAIN');assert.equal(f.calls.filter(c=>c.method==='PUT').length,1);});
});

test('rollback after an immutable grant cannot reopen old quota, and missing expected predecessor does not become a genesis reset',async t=>{
  const f=await fixture(t),store=await f.create();await store.reserve(2);f.setState(f.initial);await rejects(store.reserve(2),'BUDGET_ANCHOR_BRANCH_ROLLBACK');assert.equal(f.calls.filter(c=>c.method==='PUT').length,1);
});

test('raw producer runtime and exact Jobs setup are positive authority requirements',async t=>{
  const f=await fixture(t),h=f.headerFor(f.run),options={profile:'offroad',policy:f.policy,config:f.hostConfig};
  assert.ok(verifyActionsBudgetProducerHeader(h,options));
  const changed=structuredClone(h);changed.jobs.jobs[0].steps.splice(2,1);assert.throws(()=>verifyActionsBudgetProducerHeader(changed,options),{code:'BUDGET_ACTIONS_JOBS_INVALID'});
  const keyword=structuredClone(h);keyword.jobs.jobs[0].steps[4].name='Some artifact runtime';assert.throws(()=>verifyActionsBudgetProducerHeader(keyword,options),{code:'BUDGET_ACTIONS_JOBS_INVALID'});
  const runtime=structuredClone(h);runtime.runtimeFiles['src/turn14/budget-actions-store.mjs'].expectedSha256='0'.repeat(64);assert.throws(()=>verifyActionsBudgetProducerHeader(runtime,options),{code:'BUDGET_ACTIONS_RUNTIME_INVALID'});
  const source=structuredClone(h);source.sourcePolicy={...f.policy};assert.throws(()=>verifyActionsBudgetProducerHeader(source,options),{code:'BUDGET_ACTIONS_SOURCE_FILE_INVALID'});
});

test('unknown INTENT and CAS-before-GRANT interruptions require actual terminal metadata, then recover full N once without replay',async t=>{
  for(const mode of ['before','grant'])await t.test(mode,async t=>{
    const f=await fixture(t),store=await f.create();if(mode==='before')f.failCas('before');else f.failAtUpload(3,'before');
    await assert.rejects(store.reserve(200));assert.equal(f.sdkCalls.filter(c=>c.name.includes('-intent-')).length,1);
    f.finishRun('failure');f.advance(61000);f.nextRun();f.setNonce('d'.repeat(32));const resumed=await f.create(),result=await resumed.reserve(1);
    assert.equal(result.reservation.owner.runId,'1001');assert.equal(f.state().ledger.reservations.reduce((n,r)=>n+r.maxStarts,0),201);
    assert.equal(f.state().ledger.reservations.filter(r=>r.owner.runId==='1000').length,1);assert.ok(f.state().anchorRevision>=3);
    assert.equal(f.sdkCalls.filter(c=>c.name.includes('-checkpoint-')).length,1);assert.equal(f.sdkCalls.filter(c=>c.name.includes('-intent-1000-')).length,1);
  });
});

test('unfinished unknown intent holds a new process even after a lease clock would otherwise expire',async t=>{
  const f=await fixture(t),store=await f.create();f.failCas('before');await assert.rejects(store.reserve(200));f.advance(600000);f.nextRun();f.setNonce('d'.repeat(32));
  const next=await f.create();await rejects(next.reserve(1),'BUDGET_ACTIONS_OTHER_PRODUCER_ACTIVE');assert.equal(f.state().ledger.reservations.length,0);assert.equal(f.calls.filter(c=>c.method==='PUT').length,1);
});

test('quota denial is positively checkpointed with zero new capacity, not mistaken for a high-water grant',async t=>{
  const f=await fixture(t,{seedHour:2500,seedDay:2500}),store=await f.create();await rejects(store.reserve(200),'BUDGET_ROLLING_CAP_EXHAUSTED');
  assert.equal(f.calls.filter(c=>c.method==='PUT').length,0);assert.deepEqual(f.sdkCalls.map(c=>c.name.split('-')[3]),['genesis','checkpoint']);
  const denial=JSON.parse(f.sdkCalls[1].bytes);assert.equal(denial.purpose,'hosted-budget-no-capacity');assert.equal(denial.payload.noPriorGrantedCapacity,true);assert.equal(denial.payload.consumableReservation,null);
  f.finishRun('success');f.advance(3600000+61000);f.nextRun();f.setNonce('d'.repeat(32));const next=await f.create(),r=await next.reserve(1);
  assert.equal(r.reservation.maxStarts,1);assert.equal(f.state().anchorRevision,1);assert.equal(f.state().ledger.reservations.length,1);assert.equal(f.state().ledger.seed.hour,2500);
});

test('expired terminal liability compacts without rewriting original seed or clocks before a later job receives capacity',async t=>{
  const f=await fixture(t),store=await f.create();await store.reserve(200);const original=f.state();f.finishRun('cancelled');f.advance(86400000+600000);f.nextRun();f.setNonce('d'.repeat(32));
  const next=await f.create(),r=await next.reserve(1);assert.equal(r.reservation.owner.runId,'1001');assert.equal(f.state().ledger.reservations.length,1);assert.equal(f.state().compactionGeneration,1);
  assert.deepEqual(f.state().ledger.seed,original.ledger.seed);assert.equal(f.state().ledger.genesisSha256,original.ledger.genesisSha256);assert.equal(f.state().ledger.createdAtMs,original.ledger.createdAtMs);
  assert.equal(f.sdkCalls.filter(c=>c.name.includes('-checkpoint-')).length,2);
});

test('deleted immediate predecessor, accounting-free old producer, and fake runtime each stop before a new grant',async t=>{
  await t.test('predecessor',async t=>{const f=await fixture(t),store=await f.create();await store.reserve(1);const root=f.artifacts.find(a=>a.name.includes('-genesis-'));f.artifacts.splice(f.artifacts.indexOf(root),1);
    await rejects(store.reserve(1),'BUDGET_ACTIONS_EXPECTED_ANCHOR_MISSING');assert.equal(f.state().ledger.reservations.length,1);});
  await t.test('missing accounting',async t=>{const f=await fixture(t);f.historical('900',{head_sha:f.run.head_sha,run_number:9,created_at:'2026-12-09T12:00:00Z'});
    const store=await f.create();await rejects(store.reserve(1),'BUDGET_ACTIONS_PRODUCER_ACCOUNTING_MISSING');assert.equal(f.sdkCalls.length,0);});
  await t.test('caller-shaped runtime',async t=>{const f=await fixture(t);await rejects(f.create({artifactRuntime:{upload:async()=>({ready:true})}}),'BUDGET_ACTIONS_FACTORY_INVALID');assert.equal(f.calls.length,0);});
});

test('already acknowledged accounting checkpoints do not become unknown INTENT debt on renewal',async t=>{
  const f=await fixture(t),first=await f.create();await first.reserve(2);f.finishRun();f.advance(86400000+600000);f.nextRun();f.setNonce('d'.repeat(32));
  const next=await f.create();await next.reserve(2);const count=f.state().ledger.reservations.length;const second=await next.reserve(1);
  assert.equal(second.reservation.maxStarts,1);assert.equal(f.state().ledger.reservations.length,count+1);assert.equal(f.state().ledger.reservations.filter(r=>r.owner.runId==='1000').length,0);
});

test('whole-job skipped is positive zero-provider proof; an incomplete Jobs response is never equivalent',async t=>{
  const f=await fixture(t),h=f.headerFor(f.run),opts={profile:'offroad',policy:f.policy,config:f.hostConfig,allowPending:true};
  h.run.status='completed';h.run.conclusion='success';Object.assign(h.jobs.jobs[0],{status:'completed',conclusion:'skipped',steps:[]});
  assert.equal(verifyActionsBudgetProducerHeader(h,opts).accountingPhase,'provider-not-started');
  h.jobs.jobs[0].conclusion='failure';assert.throws(()=>verifyActionsBudgetProducerHeader(h,opts),{code:'BUDGET_ACTIONS_JOBS_INVALID'});
});

test('more than1,000 unrelated artifacts cannot hide an authenticated newer anchor found by complete producer history',async t=>{
  const f=await fixture(t),store=await f.create();await store.reserve(2);
  const unrelated=Array.from({length:1005},(_,n)=>({id:90000+n,name:`unrelated-existing-business-artifact-${n}`,expired:false,workflow_run:{id:999999,head_sha:'f'.repeat(40)}}));f.artifacts.unshift(...unrelated);
  const next=await store.reserve(1);assert.equal(next.reservation.maxStarts,1);assert.equal(f.state().anchorRevision,2);assert.equal(f.state().ledger.reservations.length,2);
});

test('source pins, unexpected Jobs, and a current job that completed all stop before another reservation',async t=>{
  const f=await fixture(t),h=f.headerFor(f.run),opts={profile:'offroad',policy:f.policy,config:f.hostConfig};
  const entry=Object.keys(h.entrySources)[0],changed=structuredClone(h);changed.entrySources[entry]=f.gitFile(entry,"import { initializeOffroadBudget } from '../host.mjs';\nfetch('https://api.turn14.com/v1/items');\nawait initializeOffroadBudget();\n");
  assert.throws(()=>verifyActionsBudgetProducerHeader(changed,opts),{code:'BUDGET_ACTIONS_BOOTSTRAP_SOURCE_INVALID'});
  const jobs=structuredClone(h);jobs.jobs.jobs[0].steps.push({name:'Unregistered provider',number:7,status:'completed',conclusion:'success'});assert.throws(()=>verifyActionsBudgetProducerHeader(jobs,opts),{code:'BUDGET_ACTIONS_JOBS_INVALID'});
  const store=await f.create();await store.reserve(1);f.finishRun('cancelled');await rejects(store.reserve(1),'BUDGET_ACTIONS_CURRENT_PRODUCER_NOT_ACTIVE');assert.equal(f.state().ledger.reservations.length,1);
});

test('an old retried run below the watermark and a deleted watermark boundary are never silently skipped',async t=>{
  await t.test('old retry',async t=>{const f=await fixture(t);f.historical('900',{head_sha:f.run.head_sha,run_number:9,created_at:'2026-12-08T12:00:00Z',updated_at:'2026-12-08T12:01:00Z'});const store=await f.create();await store.reserve(1);
    f.runs.get('900').run_attempt=2;await rejects(store.reserve(1),'BUDGET_ACTIONS_PRODUCER_HEADER_INVALID');assert.equal(f.state().ledger.reservations.length,1);});
  await t.test('deleted watermark',async t=>{const f=await fixture(t),path='.github/workflows/curated-refresh.yml',d=f.definitions.get(path);f.historical('900',{head_sha:f.run.head_sha,path,workflow_id:d.id,run_number:9,created_at:'2026-12-08T12:00:00Z',updated_at:'2026-12-08T12:01:00Z'});
    const store=await f.create();await store.reserve(1);f.runs.delete('900');await rejects(store.reserve(1),'BUDGET_ACTIONS_WORKFLOW_WATERMARK_MISSING');assert.equal(f.state().ledger.reservations.length,1);});
});

test('genesis-only interrupted upload is not zero-use proof, and a deleted latest grant recovers its surviving intent fully',async t=>{
  await t.test('genesis only',async t=>{const f=await fixture(t),store=await f.create();f.failAtUpload(2,'before');await assert.rejects(store.reserve(2));f.finishRun('failure');f.advance(61000);f.nextRun();f.setNonce('d'.repeat(32));
    const next=await f.create();await rejects(next.reserve(1),'BUDGET_ACTIONS_PRODUCER_ACCOUNTING_MISSING');assert.equal(f.state().ledger.reservations.length,0);});
  await t.test('surviving intent',async t=>{const f=await fixture(t),store=await f.create();await store.reserve(200);const grant=f.artifacts.find(a=>a.name.includes('-grant-'));f.artifacts.splice(f.artifacts.indexOf(grant),1);
    f.finishRun('failure');f.advance(61000);f.nextRun();f.setNonce('d'.repeat(32));const next=await f.create();await next.reserve(1);
    assert.equal(f.state().ledger.reservations.reduce((n,r)=>n+r.maxStarts,0),201);assert.ok(f.state().anchorRevision>1);});
});

test('a no-capacity marker cannot erase an authenticated same-process unknown INTENT',async t=>{
  const f=await fixture(t,{seedHour:2500,seedDay:2500}),store=await f.create();await rejects(store.reserve(200),'BUDGET_ROLLING_CAP_EXHAUSTED');
  const denial=JSON.parse(f.sdkCalls[1].bytes),owner={runId:'1000',headSha:f.run.head_sha,runAttempt:1,processNonce:'c'.repeat(32)},at={earliestMs:NOW,latestMs:NOW+1000},chunkId=`r1000-${owner.processNonce}-1`;
  const reduced=reserveBudgetChunk(f.initial.ledger,f.policy,{owner,chunkId,maxStarts:1,requestClass:'normal',serverTime:at,notBeforeMs:at.latestMs+f.policy.clockSafetyMs,notAfterMs:at.latestMs+f.policy.clockSafetyMs+f.policy.maxGrantDurationMs});
  const after=wrapAnchoredBudgetAppend(f.initial,reduced.ledger,f.policy),payload=createBudgetAnchorIntent({before:f.initial,after,policy:f.policy,owner,chunkId,serverTime:at});
  const wrapper={...denial,purpose:'hosted-budget-intent',stateKind:'intent',payload};delete wrapper.sha256;wrapper.sha256=budgetDigest(wrapper);f.commit(payload.artifactName,'intent.json',JSON.stringify(wrapper)+'\n');
  f.finishRun('failure');f.advance(61000);f.nextRun();f.setNonce('d'.repeat(32));const next=await f.create();await rejects(next.reserve(1),'BUDGET_ACTIONS_DENIAL_INVALID');assert.equal(f.state().ledger.reservations.length,0);
});

test('a missing run number after a trusted watermark holds instead of being hidden by a main-branch filter',async t=>{
  const f=await fixture(t),store=await f.create();await store.reserve(1);
  f.historical('1002',{head_sha:f.run.head_sha,run_number:12,created_at:'2026-12-09T12:01:00Z'});
  await rejects(store.reserve(1),'BUDGET_ACTIONS_WORKFLOW_RUN_GAP');assert.equal(f.state().ledger.reservations.length,1);
});

test('exact pinned bootstrap source may have reviewed static imports before its budget import, as the real Commerce scripts do',async t=>{
  const f=await fixture(t),h=f.headerFor(f.run),options={profile:'offroad',policy:f.policy,config:f.hostConfig};
  for(const [path,file]of Object.entries(h.entrySources)){
    const source="import { readFile } from 'node:fs/promises';\n"+Buffer.from(file.content,'base64').toString('utf8');
    h.entrySources[path]=f.gitFile(path,source);h.entryExpectedSha256[path]=createHash('sha256').update(source).digest('hex');
  }
  h.entrySource=Object.values(h.entrySources)[0];assert.ok(verifyActionsBudgetProducerHeader(h,options));
  const changed=structuredClone(h);changed.entrySources[Object.keys(h.entrySources)[0]]=f.gitFile(Object.keys(h.entrySources)[0],"await fetch('https://api.turn14.com/v1/items');\n"+Buffer.from(h.entrySource.content,'base64').toString('utf8'));
  assert.throws(()=>verifyActionsBudgetProducerHeader(changed,options),{code:'BUDGET_ACTIONS_BOOTSTRAP_SOURCE_INVALID'});
});


test('a pre-cutover-created worker that completes after cutover must authenticate instead of escaping the historical seed',async t=>{
 const f=await fixture(t),old=f.historical('900',{head_sha:f.run.head_sha,run_number:9,created_at:'2026-12-08T12:00:00Z',updated_at:'2026-12-09T12:01:00Z'});
 const header=f.headerFor(old);header.sourcePolicy=f.gitFile('config/turn14-budget-policy.json',{...f.policy,enabled:false});f.headers.set('900',header);
 const store=await f.create();await rejects(store.reserve(1),'BUDGET_ACTIONS_PRODUCER_SOURCE_POLICY_INVALID');
 assert.equal(f.state().ledger.reservations.length,0);assert.equal(f.sdkCalls.length,0);
});


test('enabled Actions admission rejects a missing receipt pin or legacy null-overlay state before granting capacity',async t=>{
 await t.test('missing pin',async t=>{const f=await fixture(t);f.hostConfig.activation.initialHistoricalDebtSha256=null;await rejects(f.create(),'BUDGET_ACTIONS_FACTORY_INVALID');assert.equal(f.sdkCalls.length,0);});
 await t.test('null overlay',async t=>{const f=await fixture(t),legacy=createAnchoredBudgetState(f.initial.ledger,f.policy);f.setState(legacy);f.hostConfig.activation.initialAnchoredStateSha256=legacy.sha256;await rejects(f.create(),'BUDGET_ACTIONS_INITIAL_DEBT_REQUIRED');assert.equal(f.sdkCalls.length,0);});
});

test('a positively proved post-cutover skipped producer cannot strand first genesis, while a caller phase flag proves nothing',async t=>{
 for(const skipped of [true,false])await t.test(skipped?'actual skipped providers':'untrusted phase field',async t=>{
  const f=await fixture(t);f.run.created_at=new Date(NOW).toISOString();f.finishRun('success');const h=f.headerFor(f.run);
  Object.assign(h.jobs.jobs[0],{status:'completed',conclusion:'success'});h.accountingPhase='provider-not-started';
  if(skipped)h.jobs.jobs[0].steps.at(-1).conclusion='skipped';f.headers.set(String(f.run.id),h);f.advance(6000);f.nextRun();const s=await f.create();
  if(skipped){const r=await s.reserve(2);assert.equal(r.reservation.owner.runId,'1001');assert.equal(f.state().ledger.reservations.length,1);}
  else{await assert.rejects(s.reserve(2),{code:'BUDGET_ACTIONS_PRODUCER_ACCOUNTING_MISSING'});assert.equal(f.state().ledger.reservations.length,0);assert.equal(f.sdkCalls.length,0);}
 });
});
