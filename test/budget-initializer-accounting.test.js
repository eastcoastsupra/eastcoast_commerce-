import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {budgetDigest} from '../src/turn14/budget-ledger-core.mjs';
import {actionsStoreFixture,NOW,gitFile} from './fixtures/budget-actions-store-fixture.mjs';
import {createBudgetLedgerStore} from '../src/turn14/budget-ledger-store.mjs';
import {createBudgetInitializerPause,budgetInitializerPauseArtifactName} from '../src/turn14/budget-initializer-pause.mjs';
import {isBudgetArtifactAck,isBudgetArtifactReceipt} from '../src/turn14/budget-artifact-runtime.mjs';
const copy=x=>structuredClone(x),digest=x=>createHash('sha256').update(x).digest('hex');
async function fixture(t,{priorGrant=false}={}){
 const f=await actionsStoreFixture();t.after(()=>f.cleanup());let error;
 try{await createBudgetLedgerStore({policy:f.policy,profile:'offroad',hostConfig:f.hostConfig,
  env:{...f.env,GITHUB_WORKFLOW_REF:`${f.repository}/${f.run.path}@refs/heads/main`},monotonicNow:()=>0,
  fetcher:async()=>({ok:false,status:403,headers:{get:key=>({date:new Date(NOW+2000).toUTCString(),age:'0','x-ratelimit-resource':'core','x-ratelimit-limit':'5000','x-ratelimit-remaining':'0','x-ratelimit-reset':String((NOW+3600000)/1000)})[key]??null},body:{cancel:async()=>{}}})});}catch(e){error=e;}
 const record=createBudgetInitializerPause(error,{profile:'offroad',repository:f.repository});assert.equal(record.budgetLedgerReconciliationRequired,false);
 if(priorGrant){const s=await f.create();await s.reserve(2);}
 f.advance(7000);f.finishRun('success');const h=f.headerFor(f.run),provider=h.jobs.jobs[0].steps.at(-1);
 Object.assign(provider,{started_at:new Date(NOW+1000).toISOString(),completed_at:new Date(NOW+4000).toISOString()});
 Object.assign(h.jobs.jobs[0],{started_at:new Date(NOW).toISOString(),completed_at:f.run.updated_at,status:'completed',conclusion:'success'});
 const original=Buffer.from(h.workflowSource.content,'base64').toString(),workflow=original+`      - name: Retain immutable GitHub initializer pause evidence\n        uses: actions/upload-artifact@v4\n        if: always()\n        with:\n          name: eci-t14-offroad-initializer-pause-\${{ github.run_id }}\n          path: artifacts/request-budget/github-control-pause.json\n          if-no-files-found: ignore\n          retention-days: 90\n`;
 h.workflowSource=gitFile(f.run.path,workflow);h.workflowExpectedSha256=digest(workflow);
 h.jobs.jobs[0].steps.push({name:'Retain immutable GitHub initializer pause evidence',number:7,status:'completed',conclusion:'success',started_at:new Date(NOW+5000).toISOString(),completed_at:new Date(NOW+6000).toISOString()});
 f.headers.set(String(f.run.id),h);
 const name=budgetInitializerPauseArtifactName('offroad',String(f.run.id)),a=f.commit(name,'github-control-pause.json',JSON.stringify(record)+'\n');f.advance(6000);
 return{f,record,artifact:a,header:h};
}
test('a raw terminal private initializer pause admits the first genuine genesis and a new full-charged grant, without replaying the failed run',async t=>{
 const {f,record}=await fixture(t);assert.equal(f.state().ledger.reservations.length,0);f.nextRun();const store=await f.create(),r=await store.reserve(2);
 assert.equal(r.reservation.owner.runId,'1001');assert.equal(r.reservation.maxStarts,2);assert.equal(f.state().ledger.reservations.length,1);
 assert.equal(f.state().ledger.reservations.some(r=>r.owner.runId===record.owner.runId),false);assert.deepEqual(f.sdkCalls.map(x=>x.name.split('-')[3]),['genesis','intent','grant']);
});
test('the dedicated reader checks exact immutable pause ZIP but returns no grant acknowledgement',async t=>{
 const {f,artifact}=await fixture(t);f.nextRun();await f.create();const receipt=await f.runtime.readInitializerPause({runId:'1000',artifactId:String(artifact.id)});
 assert.equal(isBudgetArtifactReceipt(receipt),true);assert.equal(isBudgetArtifactAck(receipt),false);assert.deepEqual(Object.keys(receipt.files),['github-control-pause.json']);
 await assert.rejects(f.runtime.readInitializerPause({runId:'1000',artifactId:'99999'}));
});
test('missing/deleted/invalid or unacknowledged witness never converts an ordinary accounting gap into zero',async t=>{
 for(const [name,mutate] of [['deleted',x=>{x.f.artifacts.splice(x.f.artifacts.indexOf(x.artifact),1);}],['expired',x=>{x.artifact.expired=true;}],['wrong file',x=>{x.f.archives.set(x.artifact.id,Buffer.from('not a ZIP'));}],['missing upload ACK',x=>{x.header.jobs.jobs[0].steps.at(-1).conclusion='failure';}],['bad proof digest',x=>{const v=copy(x.record);v.rateProof.sha256='0'.repeat(64);x.f.artifacts.splice(x.f.artifacts.indexOf(x.artifact),1);x.f.commit(x.artifact.name,'github-control-pause.json',JSON.stringify(v));}]]){
  await t.test(name,async t=>{const x=await fixture(t);mutate(x);x.f.nextRun();const s=await x.f.create();await assert.rejects(s.reserve(2));assert.equal(x.f.state().ledger.reservations.length,0);assert.equal(x.f.sdkCalls.length,0);});
 }
});
test('a zero session witness cannot erase any other nonce admission in the same terminal run',async t=>{
 const {f}=await fixture(t,{priorGrant:true}),before=copy(f.state()),calls=f.sdkCalls.length;f.nextRun();const s=await f.create();
 await assert.rejects(s.reserve(2),{code:'BUDGET_ACTIONS_INITIALIZER_PAUSE_CONFLICT'});assert.deepEqual(f.state(),before);assert.equal(f.sdkCalls.length,calls);
});
test('an uncertain initializer witness without its required INTENT never becomes zero or authorizes genesis',async t=>{
 const {f,record,artifact}=await fixture(t),body={...record,budgetLedgerReconciliationRequired:true};delete body.sha256;body.sha256=budgetDigest(body);
 f.artifacts.splice(f.artifacts.indexOf(artifact),1);f.commit(artifact.name,'github-control-pause.json',JSON.stringify(body)+'\n');f.nextRun();const s=await f.create();
 await assert.rejects(s.reserve(2),{code:'BUDGET_ACTIONS_PRODUCER_ACCOUNTING_MISSING'});assert.equal(f.sdkCalls.length,0);assert.equal(f.state().ledger.reservations.length,0);
});
