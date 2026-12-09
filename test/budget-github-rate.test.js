import test from 'node:test';
import assert from 'node:assert/strict';
import {githubRatePause,githubRatePauseEvidence,validateGithubRateProof} from '../src/turn14/budget-github-rate.mjs';
import {budgetBootstrapPauseEvidence} from '../src/turn14/budget-ledger-store.mjs';
import {budgetStoreFixture,TEST_BUDGET_EPOCH} from './fixtures/budget-store-fixture.mjs';
const NOW=TEST_BUDGET_EPOCH,clock={earliestMs:NOW,latestMs:NOW+2000},path='/repos/eastcoastsupra/East-Coast-Offroad/actions/runs/1000';
const response=(status,headers)=>({status,headers:{get:name=>headers[name]??null}});
function f(){const value=budgetStoreFixture();value.env.GITHUB_WORKFLOW_REF=`${value.env.GITHUB_REPOSITORY}/.github/workflows/bulk-drafts.yml@refs/heads/main`;return value;}
test('authenticated REST exhaustion and Retry-After yield exact sanitized delayed proofs, never caller error flags',()=>{
 const r=response(403,{'x-ratelimit-limit':'1000','x-ratelimit-remaining':'0','x-ratelimit-reset':String((NOW+3600000)/1000),'x-ratelimit-resource':'core'}),e=githubRatePause(r,{method:'GET',path,serverClock:clock});
 const p=githubRatePauseEvidence(e);assert.equal(p.reason,'exhausted');assert.equal(p.retryNotBeforeMs,NOW+3600000+5000);assert.deepEqual(validateGithubRateProof(p),p);assert.equal(githubRatePauseEvidence(new Error(e.message)),null);
 const secondary=githubRatePause(response(429,{'retry-after':'120'}),{method:'POST',path,serverClock:clock});assert.equal(githubRatePauseEvidence(secondary).resource,'secondary');assert.equal(githubRatePauseEvidence(secondary).retryNotBeforeMs,NOW+127000);
});
test('proactive headroom is explicit and malformed, unrelated or non-rate responses never become harmless pauses',()=>{
 const headers={'x-ratelimit-limit':'1000','x-ratelimit-remaining':'199','x-ratelimit-reset':String((NOW+3600000)/1000),'x-ratelimit-resource':'core'};
 assert.equal(githubRatePause(response(200,headers),{method:'GET',path,serverClock:clock}),null);
 assert.equal(githubRatePauseEvidence(githubRatePause(response(200,headers),{method:'GET',path,serverClock:clock,reserveRemaining:200})).reason,'pre-provider-headroom');
 for(const args of [{path:'/repos/Braman/other/actions/runs/1'},{path:'/repos/eastcoastsupra/East-Coast-Offroad/../else'},{method:'DELETE'},{reserveRemaining:500}])assert.equal(githubRatePause(response(403,headers),{method:'GET',path,serverClock:clock,...args}),null);
 assert.equal(githubRatePause(response(403,{}),{method:'GET',path,serverClock:clock}),null);
 assert.equal(githubRatePause(response(429,{'retry-after':'-1'}),{method:'GET',path,serverClock:clock}),null);
 assert.throws(()=>validateGithubRateProof({...githubRatePauseEvidence(githubRatePause(response(429,{'retry-after':'120'}),{method:'GET',path,serverClock:clock})),retryNotBeforeMs:NOW}),{code:'BUDGET_GITHUB_RATE_PROOF_INVALID'});
});
test('a real first metadata denial binds private bootstrap provenance without constructing a store or reserving T14',async()=>{
 const fixture=f();for(const [k,v]of Object.entries({'x-ratelimit-limit':'1000','x-ratelimit-remaining':'0','x-ratelimit-reset':String((NOW+3600000)/1000),'x-ratelimit-resource':'core'}))fixture.patchHeader(k,v);
 let caught;try{await fixture.createStore({fetcher:async(...args)=>({...await fixture.fetcher(...args),ok:false,status:403})});}catch(error){caught=error;}
 const p=budgetBootstrapPauseEvidence(caught);assert.equal(p.noPriorGrantedCapacity,true);assert.equal(p.ledgerMutationMayHaveOccurred,false);assert.equal(p.provenance.workflowPath,'.github/workflows/bulk-drafts.yml');assert.equal(fixture.ledger().reservations.length,0);assert.equal(fixture.counts().puts,0);
 assert.equal(budgetBootstrapPauseEvidence(Object.assign(new Error('fake'),{code:caught.code})),null);
});
test('private bootstrap proof cannot label a later denied renewal zero-provider after any acknowledged capacity',async()=>{
 const fixture=f();let exhausted=false;const store=await fixture.createStore({fetcher:async(...args)=>{const r=await fixture.fetcher(...args);return exhausted?{...r,ok:false,status:429}:r;}});await store.reserve(2);
 for(const [k,v]of Object.entries({'x-ratelimit-limit':'1000','x-ratelimit-remaining':'0','x-ratelimit-reset':String((NOW+3600000)/1000),'x-ratelimit-resource':'core'}))fixture.patchHeader(k,v);exhausted=true;
 let caught;try{await store.reserve(1);}catch(error){caught=error;}const p=budgetBootstrapPauseEvidence(caught);assert.equal(p.noPriorGrantedCapacity,false);assert.equal(fixture.ledger().reservations.length,1);
});
