import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {artifactRuntimeFixture} from './fixtures/budget-artifact-runtime-fixture.mjs';
import {gitFile} from './fixtures/budget-actions-store-fixture.mjs';
import {BUDGET_PROVIDER_ENTRIES,BUDGET_RUNTIME_FILES} from '../src/turn14/budget-producer-source.mjs';
import {verifyActionsBudgetProducerHeader,budgetWorkflowStepSections} from '../src/turn14/budget-actions-store.mjs';
const path='.github/workflows/ImportCanary.yml',sha=x=>createHash('sha256').update(x).digest('hex');
const text=(await readFile(path,'utf8')).replace(/\r\n/gu,'\n'),setupName='Prepare immutable physical budget artifact runtime';
const providers=['Inspect safe supplier media counters','Import at most two verified products per store without repricing existing products'];
const section=name=>{const start=text.indexOf(`      - name: ${name}\n`),end=text.indexOf('\n      - ',start+1);assert(start>=0);return text.slice(start,end<0?undefined:end);};

test('the exact two-process workflow permits its unchanged provider commands only with positively emitted OFF output',()=>{
 const setup=section(setupName);assert.match(setup,/id: request_budget_runtime/u);
 const code=setup.split("node --input-type=module <<'NODE'\n")[1].split('\n          NODE')[0].split('\n').map(l=>l.slice(10)).join('\n').replace(/^import .*;\n/gmu,'');
 const run=new Function('readFileSync','appendFileSync','spawnSync','join','process',code);
 for(const enabled of [false,true]){const outputs=[],installs=[];run(()=>JSON.stringify({enabled}),(...x)=>outputs.push(x),(...x)=>{installs.push(x);return{status:0};},(...x)=>x.join('/'),{env:{GITHUB_OUTPUT:'/synthetic/output',RUNNER_TEMP:'/synthetic/temp'}});
  assert.deepEqual(outputs,[['/synthetic/output',`enabled=${enabled}\n`]]);assert.equal(installs.length,Number(enabled));
 }
 for(const name of providers){assert.match(section(name),/if: steps\.request_budget_runtime\.outputs\.enabled == 'false'/u);assert.match(section(name),/uses: actions\/github-script@v7/u);}
 assert.equal((text.match(/if: steps\.request_budget_runtime\.outputs\.enabled == 'false'/gu)??[]).length,2);
 assert.match(section('Explain source-disabled two-process canary'),/if: always\(\) && steps\.request_budget_runtime\.outputs\.enabled == 'true'/u);
 assert.match(section('Explain source-disabled two-process canary'),/starts no supplier or Wix provider/u);
 assert.throws(()=>run(()=>'{"enabled":true}',()=>{},()=>({status:0}),(...x)=>x.join('/'),{env:{}}),/BUDGET_CANARY_OUTPUT_REQUIRED/u);
 assert.throws(()=>run(p=>JSON.stringify({enabled:p.includes('policy')}),()=>{},()=>({status:0}),(...x)=>x.join('/'),{env:{GITHUB_OUTPUT:'/synthetic/output'}}),/BUDGET_SOURCE_FLAG_MISMATCH/u);
});
async function skippedHeader(t){
 const f=await artifactRuntimeFixture({profile:'commerce'});t.after(()=>f.cleanup());const name='Turn 14 Pounds Import Canary';
 Object.assign(f.run,{path,name,display_title:name,status:'completed',conclusion:'success'});Object.assign(f.definition,{path,name});
 Object.assign(f.hostConfig,{authorityMode:'immutable-actions-highwater-v1',ledger:{branch:'eci-turn14-budget-commerce-v1',path:'budget/ledger.json'}});
 const runtimeFiles={};for(const p of [...BUDGET_RUNTIME_FILES.shared,...BUDGET_RUNTIME_FILES.commerce]){const body=await readFile(p,'utf8');runtimeFiles[p]={file:gitFile(p,body),expectedSha256:sha(body)};}
 const entrySources={},entryExpectedSha256={};for(const p of BUDGET_PROVIDER_ENTRIES.commerce['ImportCanary.yml']){const body=await readFile(p,'utf8');entrySources[p]=gitFile(p,body);entryExpectedSha256[p]=sha(body);}
 const names=['Set up job','Run actions/checkout@v4','Run actions/setup-node@v4','Validate pounds, image metadata, and regression tests',setupName,...providers,'Explain source-disabled two-process canary','Run actions/upload-artifact@v4','Retain physical request budget evidence','Retain immutable GitHub initializer pause evidence'];
 return{f,header:{run:f.run,definition:f.definition,sourcePolicy:gitFile('config/turn14-budget-policy.json',f.policy),sourceHost:gitFile('config/turn14-budget-host.json',f.hostConfig),runtimeFiles,entrySources,entryExpectedSha256,workflowSource:gitFile(path,text),workflowExpectedSha256:sha(text),jobs:{total_count:1,jobs:[{id:1999,run_id:f.run.id,run_attempt:1,head_sha:f.run.head_sha,status:'completed',conclusion:'success',steps:names.map((name,n)=>({name,number:n+1,status:'completed',conclusion:providers.includes(name)?'skipped':'success'}))}]}}};
}
test('raw ON source and complete actual skipped-provider Jobs compute zero accounting; partial or executed canary never does',async t=>{
 const {f,header}=await skippedHeader(t),options={profile:'commerce',policy:f.policy,config:f.hostConfig,allowPending:true};
 assert.equal(header.accountingPhase,undefined);assert.equal(verifyActionsBudgetProducerHeader(header,options).accountingPhase,'provider-not-started');
 for(const mutate of [h=>h.jobs.jobs[0].steps.find(s=>s.name===providers[0]).conclusion='success',h=>h.jobs.jobs[0].steps=h.jobs.jobs[0].steps.filter(s=>s.name!==providers[1]),h=>h.jobs.jobs[0].steps.find(s=>s.name===providers[0]).status='in_progress',h=>h.jobs.jobs[0].head_sha='0'.repeat(40),h=>h.sourceHost.sha='0'.repeat(40)]){const h=structuredClone(header);mutate(h);assert.throws(()=>verifyActionsBudgetProducerHeader(h,options));}
});
test('only one literal job steps block supplies sections; trigger lists and later job properties cannot become providers',()=>{
 const steps=budgetWorkflowStepSections(text);assert.equal(steps.length,10);assert(steps.every(s=>!s.includes('shipping-pounds-20261103')));
 const footer='\n    outputs:\n      - name: Fake footer provider\n';assert.equal(budgetWorkflowStepSections(text+footer).length,steps.length);
 for(const bad of [text.replace('    steps:','    steps: &unsupported'),text+'\n  other:\n    steps:\n      - run: false\n',text.replace('    steps:','    stepz:')])assert.throws(()=>budgetWorkflowStepSections(bad));
});
