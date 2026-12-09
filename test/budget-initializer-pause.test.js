import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {budgetStoreFixture,TEST_BUDGET_EPOCH as NOW} from './fixtures/budget-store-fixture.mjs';
import {actionsStoreFixture,gitFile} from './fixtures/budget-actions-store-fixture.mjs';
import {budgetDigest} from '../src/turn14/budget-ledger-core.mjs';
import {createBudgetInitializerPause,validateBudgetInitializerPause,persistBudgetInitializerPause,budgetInitializerPauseArtifactName} from '../src/turn14/budget-initializer-pause.mjs';
const clone=x=>structuredClone(x),iso=x=>new Date(x).toISOString(),sha=x=>createHash('sha256').update(x).digest('hex');
function seal(input){const x=clone(input);delete x.sha256;return{...x,sha256:budgetDigest(x)};}
async function privatePause(profile='offroad'){
 const f=budgetStoreFixture({profile}),name=profile==='offroad'?'bulk-drafts.yml':'CommerceCatalog.yml';
 f.env.GITHUB_WORKFLOW_REF=`${f.env.GITHUB_REPOSITORY}/.github/workflows/${name}@refs/heads/main`;
 f.hostConfig.authorityMode='immutable-actions-highwater-v1';f.hostConfig.activation.initialAnchoredStateSha256='a'.repeat(64);f.hostConfig.activation.initialHistoricalDebtSha256='b'.repeat(64);
 for(const [k,v]of Object.entries({'x-ratelimit-limit':'5000','x-ratelimit-remaining':'0','x-ratelimit-reset':String((NOW+3600000)/1000),'x-ratelimit-resource':'core'}))f.patchHeader(k,v);
 let error;try{await f.createStore({fetcher:async(...args)=>({...await f.fetcher(...args),ok:false,status:403})});}catch(e){error=e;}
 assert.equal(error?.code,'BUDGET_GITHUB_RATE_PAUSED');const scope={profile,repository:f.env.GITHUB_REPOSITORY},record=createBudgetInitializerPause(error,scope);
 return{f,error,scope,record};
}
async function authenticated(t){
 const p=await privatePause(),a=await actionsStoreFixture();t.after(()=>a.cleanup());
 const r={...a.run,id:Number(p.record.owner.runId),head_sha:p.record.owner.headSha,status:'completed',conclusion:'failure',created_at:iso(NOW-30000),updated_at:iso(NOW+10000)};
 const h=a.headerFor(r);h.sourcePolicy=gitFile('config/turn14-budget-policy.json',p.f.policy);h.sourceHost=gitFile('config/turn14-budget-host.json',p.f.hostConfig);
 const j=h.jobs.jobs[0];j.status='completed';j.conclusion='failure';j.completed_at=r.updated_at;
 for(let n=0;n<j.steps.length;n++){j.steps[n].started_at=iso(NOW-30000+n*5000);j.steps[n].completed_at=iso(NOW-26000+n*5000);}
 j.steps.at(-1).started_at=iso(NOW-5000);j.steps.at(-1).completed_at=iso(NOW+2000);
 const upload='Retain immutable GitHub initializer pause evidence';
 const workflow=Buffer.from(h.workflowSource.content,'base64').toString()+`      - name: ${upload}\n        uses: actions/upload-artifact@v4\n        if: always()\n        with:\n          name: ${budgetInitializerPauseArtifactName('offroad',p.record.owner.runId)}\n          path: artifacts/request-budget/github-control-pause.json\n`;
 h.workflowSource=gitFile(r.path,workflow);h.workflowExpectedSha256=sha(workflow);
 j.steps.push({name:upload,number:7,status:'completed',conclusion:'success',started_at:iso(NOW+3000),completed_at:iso(NOW+4000)});
 const options={header:h,policy:p.f.policy,config:p.f.hostConfig,profile:'offroad',expectedRunId:p.record.owner.runId,now:new Date(NOW+20000)};
 return{...p,h,options};
}
function fakeDisk({failure=null,existing=null}={}){
 const events=[],files=new Map();let final=null;
 const missing=()=>Object.assign(Error('missing'),{code:'ENOENT'}),io={
  async mkdir(p,o){events.push(['mkdir',p,o]);},async realpath(p){return p;},
  async lstat(p){if(p.endsWith('github-control-pause.json')){if(existing!==null)return{isDirectory:()=>false,isSymbolicLink:()=>false,mode:0o600};throw missing();}return{isDirectory:()=>true,isSymbolicLink:()=>false,mode:0o700};},
  async open(p,flag,mode){events.push(['open',p,flag,mode]);if(flag==='wx'){if(files.has(p))throw Object.assign(Error('exists'),{code:'EEXIST'});files.set(p,'');}
   return{async writeFile(s){events.push(['write',p]);files.set(p,s);},async sync(){events.push(['sync',p]);if(failure==='sync'&&p.endsWith('.tmp'))throw Error('disk failed');},async close(){events.push(['close',p]);}};},
  async link(from,to){events.push(['link',from,to]);if(failure==='race'){files.set(to,'EARLIER UNCERTAIN WITNESS');throw Object.assign(Error('exists'),{code:'EEXIST'});}if(files.has(to))throw Object.assign(Error('exists'),{code:'EEXIST'});files.set(to,files.get(from));final=to;},
  async unlink(p){events.push(['unlink',p]);files.delete(p);}
 };
 return{io,events,files,get final(){return final;}};
}

test('a genuine private first-metadata pause creates an exact immutable record; caller flags and standalone rate errors cannot create it',async()=>{
 const p=await privatePause();assert.equal(p.record.physicalStarts,0);assert.equal(p.record.providersConstructed,false);assert.equal(p.record.writerEntered,false);
 assert.equal(p.record.noPriorGrantedCapacity,true);assert.equal(p.record.budgetLedgerReconciliationRequired,false);assert.equal(p.record.budgetAdmission,null);
 assert.equal(p.f.counts().puts,0);assert.equal(p.f.ledger().reservations.length,0);assert(Object.isFrozen(p.record.rateProof));
 assert.equal(createBudgetInitializerPause(Object.assign(new Error(p.error.message),{code:p.error.code}),p.scope),null);
 assert.equal(createBudgetInitializerPause({code:p.error.code,budgetBootstrapPauseEvidence:p.record},p.scope),null);
 assert.throws(()=>createBudgetInitializerPause(p.error,{profile:'commerce',repository:'eastcoastsupra/eastcoast_commerce-'}),/SCOPE_INVALID/u);
 assert.equal(JSON.stringify(p.record).includes('synthetic-github-token'),false);
 assert.equal(budgetInitializerPauseArtifactName('offroad','1000'),'eci-t14-offroad-initializer-pause-1000');
});

test('raw terminal source/Jobs/owner/config and positive dedicated upload authenticate zero before provider construction',async t=>{
 const p=await authenticated(t),v=validateBudgetInitializerPause(p.record,p.options);
 assert.equal(v.classification,'zero-provider-before-initializer');assert.equal(v.zeroProviderProof,true);assert.equal(v.budgetLedgerReconciliationRequired,false);
 assert.equal(v.recordSha256,p.record.sha256);assert.equal(v.artifactName,'eci-t14-offroad-initializer-pause-1000');assert.equal(v.owner.processNonce,p.record.owner.processNonce);
});

test('append, recovery and compaction exposure preserve their actual operation grammar and remain full-liability-only, never a zero waiver',async t=>{
 const p=await authenticated(t),o=p.record.owner;
 for(const operation of ['append','recovery','compaction']){
  const chunkId=operation==='append'?`r${o.runId}-${o.processNonce}-2`:`${operation==='recovery'?'recover':'compact'}-${o.runId}-2`;
  const r=seal({...p.record,budgetLedgerReconciliationRequired:true,budgetAdmission:{operation,chunkId,anchorRevision:2,owner:o,maxStarts:operation==='append'?72:0,stateSha256:'c'.repeat(64),intentSha256:'d'.repeat(64),intentArtifactName:`eci-t14-offroad-intent-${o.runId}-${o.processNonce}-r2`}});
  const v=validateBudgetInitializerPause(r,p.options);assert.equal(v.zeroProviderProof,false);assert.equal(v.classification,'full-liability-only');assert.deepEqual(v.budgetAdmission,r.budgetAdmission);
  assert.throws(()=>validateBudgetInitializerPause(seal({...r,budgetLedgerReconciliationRequired:false}),p.options),/ADMISSION_INVALID/u);
 }
 assert.equal(validateBudgetInitializerPause(seal({...p.record,budgetLedgerReconciliationRequired:true}),p.options).zeroProviderProof,false);
});

test('resealed wrong owner/scope/hash/context or nonterminal, incomplete or failed dedicated upload cannot waive accounting',async t=>{
 const p=await authenticated(t);
 for(const change of [r=>({...r,physicalStarts:1}),r=>({...r,providersConstructed:true}),r=>({...r,noPriorGrantedCapacity:false}),r=>({...r,policySha256:'0'.repeat(64)}),r=>({...r,owner:{...r.owner,runId:'999'}}),r=>({...r,rateProof:{...r.rateProof,retryNotBeforeMs:0}})])assert.throws(()=>validateBudgetInitializerPause(seal(change(clone(p.record))),p.options));
 for(const change of [h=>h.run.status='in_progress',h=>h.run.run_attempt=2,h=>h.jobs.jobs[0].steps.at(-1).conclusion='skipped',h=>h.jobs.jobs[0].steps.pop(),h=>h.jobs.jobs[0].steps[5].started_at=iso(NOW+9000),h=>h.sourcePolicy.sha='0'.repeat(40),h=>h.jobs.jobs[0].head_sha='0'.repeat(40)]){
  const h=clone(p.h);change(h);assert.throws(()=>validateBudgetInitializerPause(p.record,{...p.options,header:h}));
 }
});

test('fixed private destinations are atomically published only after fsync and never overwrite an earlier or concurrently appearing witness',async()=>{
 for(const profile of ['offroad','commerce']){
  const p=await privatePause(profile),d=fakeDisk(),written=await persistBudgetInitializerPause(p.error,p.scope,{fileSystem:d.io});
  assert.equal(written.sha256,p.record.sha256);assert.ok(d.final.endsWith(profile==='offroad'?'/artifacts/request-budget/github-control-pause.json':'/reports/budget/github-control-pause.json'));
  assert.deepEqual(JSON.parse(d.files.get(d.final)),p.record);const link=d.events.findIndex(e=>e[0]==='link'),sync=d.events.findIndex(e=>e[0]==='sync');assert.ok(sync<link);
  const opened=d.events.find(e=>e[0]==='open'&&e[2]==='wx');assert.equal(opened[3],0o600);assert.equal(d.events[0][2].mode,0o700);
 }
 const p=await privatePause();for(const failure of ['sync','race']){const d=fakeDisk({failure});await assert.rejects(persistBudgetInitializerPause(p.error,p.scope,{fileSystem:d.io}),/PERSISTENCE_UNCERTAIN/u);if(failure==='race')assert.ok([...d.files.values()].includes('EARLIER UNCERTAIN WITNESS'));}
 const existing=fakeDisk({existing:'EARLIER'});await assert.rejects(persistBudgetInitializerPause(p.error,p.scope,{fileSystem:existing.io}),/ALREADY_PRESENT/u);assert.equal(existing.events.some(e=>e[0]==='link'),false);
 const forged=fakeDisk();assert.equal(await persistBudgetInitializerPause(new Error('fake'),p.scope,{fileSystem:forged.io}),null);assert.equal(forged.events.length,0);
});
