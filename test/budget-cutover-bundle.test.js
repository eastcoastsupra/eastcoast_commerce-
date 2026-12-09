import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,mkdtemp,writeFile,readdir,stat,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {buildBudgetCutoverBundle,captureBudgetCutover} from '../src/turn14/budget-cutover-bundle.mjs';
import {anchoredBudgetUsage} from '../src/turn14/budget-anchor-core.mjs';
const execute=promisify(execFile),NOW=Date.parse('2026-12-09T14:00:00Z'),REPO='eastcoastsupra/East-Coast-Offroad',HEAD='a'.repeat(40),PATH='.github/workflows/bulk-drafts.yml';
const policy=JSON.parse(await readFile('config/turn14-budget-policy.json','utf8')),copy=x=>structuredClone(x),iso=x=>new Date(x).toISOString();
const sha=x=>createHash('sha256').update(x).digest('hex');
const gitFile=(path,text)=>{const b=Buffer.from(text);return{type:'file',path,encoding:'base64',content:b.toString('base64'),size:b.length,sha:createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex')};};
function fixture(){
 const run={id:100,run_attempt:1,run_number:5,workflow_id:7,path:PATH,head_sha:HEAD,head_branch:'main',repository:{full_name:REPO},created_at:iso(NOW-100000),updated_at:iso(NOW-15000),status:'completed',conclusion:'success'};
 const sources={[PATH]:gitFile(PATH,'name: reviewed synthetic provider\n'), 'src/turn14/client.mjs':gitFile('src/turn14/client.mjs','// Reviewed synthetic fixed1.5s lane and hard72starts.\n')};
 const contract={repository:REPO,headSha:HEAD,workflowPath:PATH,reference:'SYNTHETIC offline exact-source review, no live authority',sourceFileSha256:Object.fromEntries(Object.entries(sources).map(([p,f])=>[p,sha(Buffer.from(f.content,'base64'))])),jobs:[{name:'stage',providerSteps:[{name:'known provider',minimumPhysicalSpacingMs:1500,streams:1,maxStarts:null,capEvidence:null}]}]};
 const job={id:900,run_id:100,run_attempt:1,head_sha:HEAD,name:'stage',status:'completed',conclusion:'success',started_at:iso(NOW-60000),completed_at:iso(NOW-20000),steps:[{number:1,name:'Set up job',status:'completed',conclusion:'success'},{number:2,name:'known provider',status:'completed',conclusion:'success',started_at:iso(NOW-60000),completed_at:iso(NOW-20000)}]};
 const proof={run,definition:{id:7,path:PATH,name:'reviewed synthetic provider',state:'active'},jobs:{total_count:1,jobs:[job]},sourceFiles:sources};
 const page={total_count:1,workflow_runs:[run]},evidence={schemaVersion:1,purpose:'turn14-read-only-cutover-capture',profile:'offroad',repository:REPO,startedClock:{earliestMs:NOW,latestMs:NOW+1000},cutoverClock:{earliestMs:NOW,latestMs:NOW+1000},captureFinishedClock:{earliestMs:NOW+1000,latestMs:NOW+2000},censusBefore:[copy(page)],censusAfter:[copy(page)],runs:[proof]};
 const residual={schemaVersion:1,purpose:'reviewed-nonzero-known-usage-residual',profile:'offroad',repository:REPO,kind:'historical-upper-bound',hour:1,day:1,reference:'SYNTHETIC explicit conservative positive residual; not an observed API call'};
 const inventory={schemaVersion:1,purpose:'turn14-prior-known-run-inventory',profile:'offroad',repository:REPO,reference:'SYNTHETIC previously captured known-run inventory',sources:[]};
 const updateInventory=()=>{const rawJson=JSON.stringify({total_count:1,runs:[copy(run)]});inventory.sources=[{sha256:sha(rawJson),rawJson,reference:'SYNTHETIC raw earlier inventory bytes'}];};updateInventory();
 const f={run,job,contract,evidence,residual,inventory,args:()=>({profile:'offroad',policy,evidence,reviewedContracts:[contract],historicalInventory:inventory,residual,reference:'SYNTHETIC root review pending'}),sync(){evidence.censusBefore[0].workflow_runs=[copy(run)];evidence.censusAfter[0].workflow_runs=[copy(run)];updateInventory();},build(){return buildBudgetCutoverBundle(f.args());}};return f;
}
test('fresh complete raw census/source/Jobs creates age-preserving initial JSON with a nonzero residual and OFF proposal',()=>{
 const f=fixture(),b=f.build();assert.equal(b.enabled,false);assert.equal(b.providerCalls,0);assert.equal(b.repositoryWrites,0);assert.equal(b.initialHistoricalDebt.buckets.length,1);
 const bucket=b.initialHistoricalDebt.buckets[0];assert.equal(bucket.amount,34);assert.equal(bucket.latestPossibleStartMs,NOW-10000);assert.equal(bucket.key,'100:900:1');
 assert.equal(b.state.ledger.seed.day,1);assert.equal(b.usageAtCutover.day.used,35);assert.equal(b.activationProposal.notBeforeMs,NOW);assert.equal(b.initialHistoricalDebt.evidenceSha256,b.activationProposal.initialUsageEvidenceSha256);
 assert.equal(b.state.initialHistoricalDebt.sha256,b.activationProposal.initialHistoricalDebtSha256);
});
test('a known historical bucket expires at its own original end, while residual and immutable receipt do not reset',()=>{
 const f=fixture(),shift=86400000-18000;f.run.created_at=iso(NOW-shift-100000);f.run.updated_at=iso(NOW-shift-15000);f.job.started_at=iso(NOW-shift-60000);f.job.completed_at=iso(NOW-shift-20000);
 Object.assign(f.job.steps[1],{started_at:f.job.started_at,completed_at:f.job.completed_at});f.sync();const b=f.build(),before=copy(b.state);
 assert.equal(anchoredBudgetUsage(b.state,policy,{earliestMs:NOW+13001,latestMs:NOW+14001}).day.used,1);assert.deepEqual(b.state,before);assert.equal(b.state.ledger.seed.latestPossibleStartMs,NOW+1000);
});
test('changed, incomplete or omitted actual census/proofs never become zero debt or a prepared bundle',()=>{
 for(const mutate of [f=>f.evidence.censusAfter[0].total_count++,f=>f.evidence.censusAfter[0].workflow_runs[0].updated_at=iso(NOW),f=>f.evidence.runs=[],f=>f.evidence.runs.push(copy(f.evidence.runs[0])),f=>f.evidence.censusBefore[0].workflow_runs.push(copy(f.run))]){const f=fixture();mutate(f);assert.throws(()=>f.build());}
});
test('active, rerun, future/incomplete terminal Jobs and missing exact source review hold',()=>{
 for(const mutate of [f=>{f.run.status='in_progress';f.run.conclusion=null;f.sync();},f=>{f.run.run_attempt=2;f.sync();},f=>f.job.completed_at=null,f=>f.job.steps.pop(),f=>f.contract.headSha='b'.repeat(40),f=>f.contract.sourceFileSha256[PATH]='0'.repeat(64),f=>{f.run.updated_at=iso(NOW-1000);f.sync();},f=>f.job.run_id=999,f=>f.contract.jobs.push({name:'missing supplier job',providerSteps:[]})]){const f=fixture();mutate(f);assert.throws(()=>f.build());}
 for(const value of [0,null,-1]){const f=fixture();f.residual.day=value;assert.throws(()=>f.build(),{code:'BUDGET_CUTOVER_RESIDUAL_REQUIRED'});}
});
test('a source-reviewed skipped provider is zero only with its actual complete terminal Jobs evidence',()=>{
 const f=fixture();f.job.steps[1].conclusion='skipped';const b=f.build();assert.equal(b.initialHistoricalDebt.buckets.length,0);assert.equal(b.usageAtCutover.day.used,1);
 f.job.steps.pop();assert.throws(()=>f.build(),{code:'BUDGET_CUTOVER_JOBS_INCOMPLETE'});
});
test('old completed reruns outside the rolling window do not invent current debt; relevant reruns still hold',()=>{
 const f=fixture(),old={...copy(f.run),id:99,run_attempt:2,created_at:iso(NOW-3*86400000),updated_at:iso(NOW-2*86400000)};
 for(const census of [f.evidence.censusBefore,f.evidence.censusAfter]){census[0].total_count=2;census[0].workflow_runs.push(old);}assert.equal(f.build().coverage.length,1);
});
test('capture makes only fixed-repository GETs, repeats the complete census, and cannot mutate or call T14',async()=>{
 const f=fixture(),calls=[],fetcher=async(url,options)=>{const u=new URL(url);assert.equal(u.origin,'https://api.github.com');assert.ok(u.pathname.startsWith(`/repos/${REPO}/`));assert.equal(options.method,'GET');assert.equal(options.redirect,'error');calls.push(u.pathname+u.search);let body;
  if(u.pathname.endsWith('/git/ref/heads/main'))body={object:{sha:HEAD}};else if(u.pathname.endsWith('/actions/runs'))body=f.evidence.censusBefore[0];else if(u.pathname.endsWith('/actions/runs/100'))body=f.run;else if(u.pathname.endsWith('/actions/workflows/7'))body=f.evidence.runs[0].definition;
  else if(u.pathname.endsWith('/actions/runs/100/jobs'))body=f.evidence.runs[0].jobs;else if(u.pathname.includes('/contents/'))body=f.evidence.runs[0].sourceFiles[u.pathname.split('/contents/')[1]];else throw Error('Unexpected fake route');
  return{ok:true,headers:{get:key=>key==='date'?iso(NOW):key==='age'?'0':null},json:async()=>copy(body)};};
 const captured=await captureBudgetCutover({profile:'offroad',policy,reviewedContracts:[f.contract],token:'SYNTHETIC_DO_NOT_LOG',fetcher,monotonicNow:()=>0});
 const b=buildBudgetCutoverBundle({...f.args(),evidence:captured});assert.equal(b.coverage.length,1);assert.equal(calls.filter(x=>x.includes('/actions/runs?')).length,2);assert.ok(!JSON.stringify(captured).includes('SYNTHETIC_DO_NOT_LOG'));
});
test('offline CLI emits a flat private bundle outside checkout with no active controls, secrets or network',async t=>{
 const root=await mkdtemp(join(tmpdir(),'eci-cutover-cli-'));t.after(()=>rm(root,{recursive:true,force:true}));const f=fixture();
 for(const [name,value]of Object.entries({evidence:f.evidence,contracts:[f.contract],inventory:f.inventory,residual:f.residual}))await writeFile(join(root,`${name}.json`),JSON.stringify(value));
 const output=join(root,'prepared'),r=await execute(process.execPath,['scripts/prepare-budget-cutover.mjs','--profile','offroad','--contracts',join(root,'contracts.json'),'--historical-inventory',join(root,'inventory.json'),'--residual',join(root,'residual.json'),'--reference','Synthetic offline review','--output',output,'--evidence',join(root,'evidence.json')],{cwd:resolve('.'),env:{...process.env,GITHUB_TOKEN:'SYNTHETIC_MUST_NOT_ESCAPE'}});
 assert.equal(JSON.parse(r.stdout).enabled,false);assert.equal((await stat(output)).mode&0o777,0o700);assert.equal((await stat(join(output,'ledger.json'))).mode&0o777,0o600);
 assert.deepEqual((await readdir(output)).sort(),['activation-proposal.json','bundle.json','capture.json','initial-debt.json','ledger.json','original-residual-accounting.json','prior-known-run-inventory.json','report.json','residual.json','reviewed-source-contracts.json']);
 for(const name of await readdir(output))assert.ok(!(await readFile(join(output,name),'utf8')).includes('SYNTHETIC_MUST_NOT_ESCAPE'));
});


test('known relevant IDs deleted before both scans hold and a numeric cap needs explicit whole-step proof',()=>{
 const f=fixture(),missing={...copy(f.run),id:101};const rawJson=JSON.stringify({total_count:2,runs:[f.run,missing]});f.inventory.sources=[{sha256:sha(rawJson),rawJson,reference:'SYNTHETIC previously known ID101'}];
 assert.throws(()=>f.build(),{code:'BUDGET_CUTOVER_KNOWN_RUN_MISSING'});
 const c=fixture();c.contract.jobs[0].providerSteps[0].maxStarts=2;assert.throws(()=>c.build());
 c.contract.jobs[0].providerSteps[0].capEvidence={scope:'per-client-only',sha256:'f'.repeat(64),reference:'Not a whole-step proof'};assert.throws(()=>c.build(),{code:'BUDGET_CUTOVER_CAP_PROOF_REQUIRED'});
});

test('cutover is frozen before multipage enumeration so a late unseen insertion is never placed before activation',async()=>{
 const f=fixture(),old=Array.from({length:100},(_,n)=>({...copy(f.run),id:1000+n,run_number:100+n,created_at:iso(NOW-3*86400000),updated_at:iso(NOW-2*86400000)}));
 const rows=[f.run,...old];let calls=0;const fetcher=async(url,options)=>{const u=new URL(url);assert.equal(options.method,'GET');let body;calls++;
  if(u.pathname.endsWith('/git/ref/heads/main'))body={object:{sha:HEAD}};else if(u.pathname.endsWith('/actions/runs')){const page=Number(u.searchParams.get('page'));body={total_count:rows.length,workflow_runs:rows.slice((page-1)*100,page*100)};}
  else if(u.pathname.endsWith('/actions/runs/100'))body=f.run;else if(u.pathname.endsWith('/actions/workflows/7'))body=f.evidence.runs[0].definition;else if(u.pathname.endsWith('/actions/runs/100/jobs'))body=f.evidence.runs[0].jobs;else body=f.evidence.runs[0].sourceFiles[u.pathname.split('/contents/')[1]];
  return{ok:true,headers:{get:key=>key==='date'?iso(NOW+calls*1000):key==='age'?'0':null},json:async()=>copy(body)};};
 const e=await captureBudgetCutover({profile:'offroad',policy,reviewedContracts:[f.contract],token:'SYNTHETIC',fetcher,monotonicNow:()=>0});
 assert.equal(e.cutoverClock.earliestMs,NOW);assert.ok(e.captureFinishedClock.earliestMs>e.cutoverClock.earliestMs);
 const b=buildBudgetCutoverBundle({...f.args(),evidence:e});assert.equal(b.activationProposal.notBeforeMs,NOW);assert.ok(NOW+5000>=b.activationProposal.notBeforeMs,'late inserted producer stays post-boundary for mandatory runtime scan');
});


test('an expired inventory observation never hides a later relevant observation of the same deleted run',()=>{
 const f=fixture(),recent={...copy(f.run),id:101},old={...copy(recent),created_at:iso(NOW-4*86400000),updated_at:iso(NOW-3*86400000)};
 f.inventory.sources=[old,recent].map((run,n)=>{const rawJson=JSON.stringify({total_count:1,runs:[run]});return{sha256:sha(rawJson),rawJson,reference:`SYNTHETIC ordered snapshot${n}`};});
 assert.throws(()=>f.build(),{code:'BUDGET_CUTOVER_KNOWN_RUN_MISSING'});
});
