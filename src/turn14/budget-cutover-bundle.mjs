import {createHash} from 'node:crypto';
import {budgetDigest,budgetPolicySha256,validateBudgetPolicy,createBudgetLedger,BUDGET_PROFILES} from './budget-ledger-core.mjs';
import {createInitialHistoricalDebt,createAnchoredBudgetState,anchoredBudgetUsage} from './budget-anchor-core.mjs';
const DAY=86400000,copy=x=>structuredClone(x),object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const id=x=>typeof x==='string'&&/^[1-9]\d{0,19}$/u.test(x),sha=x=>typeof x==='string'&&/^[a-f0-9]{40}$/u.test(x),hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/u.test(x);
const int=x=>Number.isSafeInteger(x)&&x>=0,positive=x=>int(x)&&x>0,fail=code=>{throw Object.assign(new Error(code),{code});};
const safe=(...x)=>{const n=x.reduce((a,b)=>a+b,0);if(!int(n))fail('BUDGET_CUTOVER_OVERFLOW');return n;};
const digest=b=>createHash('sha256').update(b).digest('hex');
const fields=(x,keys)=>{if(!object(x)||Object.keys(x).sort().join(',')!==[...keys].sort().join(','))fail('BUDGET_CUTOVER_SCHEMA_INVALID');};
const time=x=>{const t=typeof x==='string'?Date.parse(x):NaN;if(!int(t))fail('BUDGET_CUTOVER_TIME_INVALID');return t;};
function clock(c,policy){fields(c,['earliestMs','latestMs']);if(!int(c.earliestMs)||!int(c.latestMs)||c.latestMs<c.earliestMs||c.latestMs-c.earliestMs>policy.maxClockIntervalMs)fail('BUDGET_CUTOVER_CLOCK_INVALID');return c;}
export function cutoverCensus(pages){
 if(!Array.isArray(pages)||pages.length<1||pages.length>100)fail('BUDGET_CUTOVER_CENSUS_INCOMPLETE');
 let total=null;const rows=[],seen=new Set();
 for(let i=0;i<pages.length;i++){const page=pages[i];if(!object(page)||!Array.isArray(page.workflow_runs)||!int(page.total_count)||page.total_count>10000||
  total!==null&&total!==page.total_count||page.workflow_runs.length>100||i<pages.length-1&&page.workflow_runs.length!==100)fail('BUDGET_CUTOVER_CENSUS_INCOMPLETE');total=page.total_count;
  for(const row of page.workflow_runs){if(!id(String(row?.id))||seen.has(String(row.id)))fail('BUDGET_CUTOVER_CENSUS_INCOMPLETE');seen.add(String(row.id));rows.push(row);}}
 if(rows.length!==total)fail('BUDGET_CUTOVER_CENSUS_INCOMPLETE');return rows;
}
const identity=r=>({id:r.id,run_attempt:r.run_attempt,run_number:r.run_number,workflow_id:r.workflow_id,path:r.path,head_sha:r.head_sha,head_branch:r.head_branch,
 repository:r.repository?.full_name,status:r.status,conclusion:r.conclusion,created_at:r.created_at,updated_at:r.updated_at});
function validateRun(r,repository){if(r?.repository?.full_name!==repository||!id(String(r.id))||!sha(r.head_sha)||!positive(r.run_attempt)||!positive(r.run_number)||!positive(r.workflow_id)||
 !/^\.github\/workflows\/[A-Za-z0-9_-]+\.ya?ml$/u.test(r.path??'')||time(r.updated_at)<time(r.created_at))fail('BUDGET_CUTOVER_RUN_INVALID');}
function decodeSource(file,path){if(file?.type!=='file'||file.path!==path||file.encoding!=='base64'||!sha(file.sha)||typeof file.content!=='string'||!positive(file.size)||file.size>1000000)fail('BUDGET_CUTOVER_SOURCE_INVALID');
 const encoded=file.content.replace(/\s/gu,''),bytes=Buffer.from(encoded,'base64');if(bytes.toString('base64')!==encoded||bytes.length!==file.size||
 createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')!==file.sha)fail('BUDGET_CUTOVER_SOURCE_INVALID');return digest(bytes);}
function contractFor(contracts,run,repository){
 if(!Array.isArray(contracts)||contracts.length>10000)fail('BUDGET_CUTOVER_CONTRACTS_INVALID');
 const matches=contracts.filter(c=>c.repository===repository&&c.headSha===run.head_sha&&c.workflowPath===run.path);if(matches.length!==1)fail('BUDGET_CUTOVER_SOURCE_REVIEW_REQUIRED');const c=matches[0];
 fields(c,['repository','headSha','workflowPath','reference','sourceFileSha256','jobs']);if(typeof c.reference!=='string'||!c.reference.trim()||!object(c.sourceFileSha256)||!hash(c.sourceFileSha256[run.path])||!Array.isArray(c.jobs)||!c.jobs.length)fail('BUDGET_CUTOVER_CONTRACTS_INVALID');
 for(const [p,h]of Object.entries(c.sourceFileSha256))if(!(p==='fitment-discovery/probe.mjs'||/^(?:src|scripts|\.github\/workflows)\/[A-Za-z0-9_./-]+\.(?:mjs|js|yml|yaml)$/u.test(p))||p.split('/').includes('..')||!hash(h))fail('BUDGET_CUTOVER_CONTRACTS_INVALID');
 if(new Set(c.jobs.map(j=>j.name)).size!==c.jobs.length)fail('BUDGET_CUTOVER_CONTRACTS_INVALID');
 for(const j of c.jobs){fields(j,['name','providerSteps']);if(typeof j.name!=='string'||!j.name||!Array.isArray(j.providerSteps)||new Set(j.providerSteps.map(s=>s.name)).size!==j.providerSteps.length)fail('BUDGET_CUTOVER_CONTRACTS_INVALID');
  for(const s of j.providerSteps){fields(s,['name','minimumPhysicalSpacingMs','streams','maxStarts','capEvidence']);if(typeof s.name!=='string'||!s.name||s.minimumPhysicalSpacingMs!==1500||!positive(s.streams)||s.streams>8||s.maxStarts!==null&&(!positive(s.maxStarts)||s.maxStarts>1000000))fail('BUDGET_CUTOVER_CONTRACTS_INVALID');if(s.maxStarts===null){if(s.capEvidence!==null)fail('BUDGET_CUTOVER_CAP_PROOF_REQUIRED');}else{fields(s.capEvidence,['scope','sha256','reference']);if(s.capEvidence.scope!=='whole-provider-step-all-physical-attempts'||!hash(s.capEvidence.sha256)||typeof s.capEvidence.reference!=='string'||!s.capEvidence.reference.trim())fail('BUDGET_CUTOVER_CAP_PROOF_REQUIRED');}}}
 return c;
}

function verifyPriorInventory(input,profile,repository,current,cutover,policy){
 fields(input,['schemaVersion','purpose','profile','repository','reference','sources']);
 if(input.schemaVersion!==1||input.purpose!=='turn14-prior-known-run-inventory'||input.profile!==profile||input.repository!==repository||typeof input.reference!=='string'||!input.reference.trim()||!Array.isArray(input.sources)||!input.sources.length||input.sources.length>100)fail('BUDGET_CUTOVER_PRIOR_INVENTORY_REQUIRED');
 const now=new Map(current.map(r=>[String(r.id),r])),seen=new Set();let checked=0;
 for(const source of input.sources){fields(source,['sha256','rawJson','reference']);if(!hash(source.sha256)||typeof source.rawJson!=='string'||Buffer.byteLength(source.rawJson)>64000000||digest(Buffer.from(source.rawJson))!==source.sha256||typeof source.reference!=='string'||!source.reference.trim())fail('BUDGET_CUTOVER_PRIOR_INVENTORY_INVALID');
  let body;try{body=JSON.parse(source.rawJson);}catch{fail('BUDGET_CUTOVER_PRIOR_INVENTORY_INVALID');}
  const rows=Array.isArray(body)?body:Array.isArray(body.runs)?body.runs:Array.isArray(body.workflow_runs)?body.workflow_runs:null;
  if(!rows||rows.length>10000||!Array.isArray(body)&&(!int(body.total_count)||rows.length!==body.total_count))fail('BUDGET_CUTOVER_PRIOR_INVENTORY_INVALID');
  for(const raw of rows){const r={...raw,id:raw.id??raw.databaseId,head_sha:raw.head_sha??raw.headSha,updated_at:raw.updated_at??raw.updatedAt,created_at:raw.created_at??raw.createdAt};if(!id(String(r.id))||!sha(r.head_sha)||!Number.isFinite(Date.parse(r.updated_at))||!Number.isFinite(Date.parse(r.created_at)))fail('BUDGET_CUTOVER_PRIOR_INVENTORY_INVALID');
   if(r.status==='completed'&&safe(time(r.updated_at),DAY,policy.clockSafetyMs)<cutover.earliestMs)continue;
   const actual=now.get(String(r.id));if(!actual||actual.head_sha!==r.head_sha||r.path!==undefined&&actual.path!==r.path||time(actual.updated_at)<time(r.updated_at))fail('BUDGET_CUTOVER_KNOWN_RUN_MISSING');if(!seen.has(String(r.id))){seen.add(String(r.id));checked++;}
  }
 }return{knownRunIdsChecked:checked,sourceDigests:input.sources.map(x=>x.sha256),unseenDeletionsProvenAbsent:false};
}

/** OFFLINE construction only. Raw complete census/Jobs/source responses and
 * separately reviewed exact source contracts must cover every relevant run.
 * The root must review these bytes before pinning the emitted initial state. */
export function buildBudgetCutoverBundle({profile,policy:inputPolicy,evidence,reviewedContracts,historicalInventory,residual,reference}={}){
 const policy=validateBudgetPolicy(inputPolicy),repository=BUDGET_PROFILES[profile];if(!repository||typeof reference!=='string'||!reference.trim())fail('BUDGET_CUTOVER_SCOPE_INVALID');
 fields(evidence,['schemaVersion','purpose','profile','repository','startedClock','cutoverClock','captureFinishedClock','censusBefore','censusAfter','runs']);
 if(evidence.schemaVersion!==1||evidence.purpose!=='turn14-read-only-cutover-capture'||evidence.profile!==profile||evidence.repository!==repository||!Array.isArray(evidence.runs))fail('BUDGET_CUTOVER_SCOPE_INVALID');
 const start=clock(evidence.startedClock,policy),cutover=clock(evidence.cutoverClock,policy),finished=clock(evidence.captureFinishedClock,policy);if(budgetDigest(start)!==budgetDigest(cutover)||finished.earliestMs<cutover.earliestMs||finished.latestMs-cutover.earliestMs>1800000)fail('BUDGET_CUTOVER_CAPTURE_STALE');
 const before=cutoverCensus(evidence.censusBefore),after=cutoverCensus(evidence.censusAfter);
 if(budgetDigest(before.map(identity).sort((a,b)=>a.id-b.id))!==budgetDigest(after.map(identity).sort((a,b)=>a.id-b.id)))fail('BUDGET_CUTOVER_CENSUS_CHANGED');
 const priorCoverage=verifyPriorInventory(historicalInventory,profile,repository,before,cutover,policy);
 const relevant=before.filter(r=>{validateRun(r,repository);return r.status!=='completed'||safe(time(r.updated_at),policy.clockSafetyMs,DAY)>=start.earliestMs;});
 const proofs=new Map();for(const p of evidence.runs){if(!id(String(p?.run?.id))||proofs.has(String(p.run.id)))fail('BUDGET_CUTOVER_PROOF_COVERAGE_INVALID');proofs.set(String(p.run.id),p);}
 if(proofs.size!==relevant.length||relevant.some(r=>!proofs.has(String(r.id))))fail('BUDGET_CUTOVER_PROOF_COVERAGE_INVALID');
 fields(residual,['schemaVersion','purpose','profile','repository','kind','hour','day','reference']);if(residual.schemaVersion!==1||residual.purpose!=='reviewed-nonzero-known-usage-residual'||residual.profile!==profile||residual.repository!==repository||!positive(residual.hour)||!positive(residual.day)||residual.hour>residual.day||!['historical-upper-bound','full-profile-unknown'].includes(residual.kind)||typeof residual.reference!=='string'||!residual.reference.trim())fail('BUDGET_CUTOVER_RESIDUAL_REQUIRED');
 const buckets=[],coverage=[];
 for(const row of relevant){const p=proofs.get(String(row.id));fields(p,['run','definition','jobs','sourceFiles']);if(budgetDigest(identity(p.run))!==budgetDigest(identity(row)))fail('BUDGET_CUTOVER_RUN_CHANGED');const r=p.run;
  if(r.run_attempt!==1||r.status!=='completed'||!['success','failure','cancelled','timed_out','skipped'].includes(r.conclusion))fail('BUDGET_CUTOVER_WORKER_NOT_DRAINED');
  if(p.definition?.id!==r.workflow_id||p.definition.path!==r.path||typeof p.definition.name!=='string'||!p.definition.name)fail('BUDGET_CUTOVER_DEFINITION_INVALID');
  const c=contractFor(reviewedContracts,r,repository);if(!object(p.sourceFiles)||Object.keys(p.sourceFiles).sort().join(',')!==Object.keys(c.sourceFileSha256).sort().join(','))fail('BUDGET_CUTOVER_SOURCE_INVALID');
  for(const [path,expected]of Object.entries(c.sourceFileSha256))if(decodeSource(p.sourceFiles[path],path)!==expected)fail('BUDGET_CUTOVER_SOURCE_INVALID');
  const jobs=p.jobs;if(!Array.isArray(jobs?.jobs)||jobs.total_count!==jobs.jobs.length||!jobs.jobs.length||jobs.jobs.length>20||new Set(jobs.jobs.map(j=>j.id)).size!==jobs.jobs.length||jobs.jobs.length!==c.jobs.length||jobs.jobs.map(j=>j.name).sort().join(',')!==c.jobs.map(j=>j.name).sort().join(','))fail('BUDGET_CUTOVER_JOBS_INCOMPLETE');
  for(const j of jobs.jobs){const jc=c.jobs.find(x=>x.name===j.name);if(!jc||!id(String(j.id))||j.run_id!==r.id||j.head_sha!==r.head_sha||j.run_attempt!==1||j.status!=='completed'||!['success','failure','cancelled','timed_out','skipped'].includes(j.conclusion)||!Array.isArray(j.steps))fail('BUDGET_CUTOVER_JOB_INVALID');
   if(j.conclusion==='skipped'&&j.steps.length===0){coverage.push({runId:String(r.id),jobId:String(j.id),upperBound:0,basis:'actual-whole-job-skipped'});continue;}
   const jobStart=time(j.started_at),jobEnd=time(j.completed_at),end=safe(Math.max(jobEnd,time(r.updated_at)),policy.clockSafetyMs);if(jobEnd<jobStart||end>cutover.earliestMs)fail('BUDGET_CUTOVER_TERMINAL_CLOCK_UNCERTAIN');
   let previous=0;for(const s of j.steps)if(!positive(s.number)||s.number<=previous||s.status!=='completed')fail('BUDGET_CUTOVER_JOBS_INCOMPLETE');else previous=s.number;
   let amount=0;for(const step of jc.providerSteps){const found=j.steps.filter(s=>s.name===step.name);if(found.length!==1)fail('BUDGET_CUTOVER_JOBS_INCOMPLETE');const s=found[0];if(s.conclusion==='skipped')continue;
    if(!['success','failure','cancelled','timed_out'].includes(s.conclusion))fail('BUDGET_CUTOVER_JOB_INVALID');const from=time(s.started_at),to=time(s.completed_at);if(from<jobStart||to<from||to>jobEnd)fail('BUDGET_CUTOVER_TIME_INVALID');
    const paced=(Math.floor(safe(to-from,2*policy.clockSafetyMs)/step.minimumPhysicalSpacingMs)+1)*step.streams;if(!int(paced))fail('BUDGET_CUTOVER_OVERFLOW');amount=safe(amount,step.maxStarts===null?paced:Math.min(paced,step.maxStarts));}
   coverage.push({runId:String(r.id),jobId:String(j.id),upperBound:amount,basis:'reviewed-exact-source-plus-actual-terminal-provider-step-clock'});
   if(amount)buckets.push({key:`${r.id}:${j.id}:1`,runId:String(r.id),jobId:String(j.id),headSha:r.head_sha,runAttempt:1,workflowPath:r.path,amount,latestPossibleStartMs:end,evidenceSha256:budgetDigest({run:r,job:j,contract:c,sourceFiles:p.sourceFiles})});
  }
 }
 const evidenceSha256=budgetDigest({evidence,reviewedContracts,historicalInventory,residual}),seed={kind:residual.kind,reference:residual.reference,sourceSha256:evidenceSha256,latestPossibleStartMs:cutover.latestMs,hour:residual.hour,day:residual.day};
 const ledger=createBudgetLedger(policy,{profile,seed,serverTime:cutover}),debt=createInitialHistoricalDebt({schemaVersion:1,purpose:'turn14-initial-historical-debt',profile,repository,policySha256:budgetPolicySha256(policy),cutover,residualSeedSha256:budgetDigest(seed),evidenceSha256,buckets},ledger,policy);
 const state=createAnchoredBudgetState(ledger,policy,{initialHistoricalDebt:debt});
 return{schemaVersion:1,purpose:'review-only-turn14-initial-budget-bundle',enabled:false,providerCalls:0,repositoryWrites:0,profile,repository,reference,evidenceSha256,
  cutoverEvidenceSha256:budgetDigest({cutover,censusAfter:evidence.censusAfter}),ledger,state,initialHistoricalDebt:debt,usageAtCutover:anchoredBudgetUsage(state,policy,cutover),coverage,priorCoverage,
  activationProposal:{policySha256:budgetPolicySha256(policy),genesisLedgerSha256:ledger.genesisSha256,initialAnchoredStateSha256:state.sha256,initialHistoricalDebtSha256:debt.sha256,initialUsageEvidenceSha256:evidenceSha256,
   cutoverEvidenceSha256:budgetDigest({cutover,censusAfter:evidence.censusAfter}),notBeforeMs:cutover.earliestMs,reviewedReference:reference}};
}

/** Fixed-repository GET capture. No T14 token, supplier request, branch write,
 * Actions dispatch, 'ready' flag or zero-history initialization exists here. */
export async function captureBudgetCutover({profile,policy:inputPolicy,reviewedContracts,token,fetcher=globalThis.fetch,monotonicNow=()=>performance.now()}={}){
 const policy=validateBudgetPolicy(inputPolicy),repository=BUDGET_PROFILES[profile];if(!repository||typeof token!=='string'||!token||typeof fetcher!=='function')fail('BUDGET_CUTOVER_ACCESS_REQUIRED');
 let observed=null,lastMono=-1;const base=`/repos/${repository}`;
 async function get(path){if(!path.startsWith(`${base}/`)||/[\r\n#]/u.test(path))fail('BUDGET_CUTOVER_ROUTE_REJECTED');const a=monotonicNow();if(!Number.isFinite(a)||a<lastMono)fail('BUDGET_CUTOVER_CLOCK_INVALID');let response;
  try{response=await fetcher('https://api.github.com'+path,{method:'GET',headers:{authorization:`Bearer ${token}`,accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'},redirect:'error',signal:AbortSignal.timeout(30000)});}catch{fail('BUDGET_CUTOVER_GITHUB_UNAVAILABLE');}
  const b=monotonicNow(),date=Date.parse(response?.headers?.get?.('date'));if(!response?.ok||!Number.isFinite(b)||b<a||!Number.isFinite(date)||b-a>policy.maxClockIntervalMs-2000||Number(response.headers.get('age')??0)!==0)fail('BUDGET_CUTOVER_CLOCK_INVALID');
  const next={earliestMs:date-1000,latestMs:date+1000+Math.ceil(b-a)};clock(next,policy);if(observed&&(next.latestMs<observed.earliestMs||next.earliestMs>observed.latestMs+(b-lastMono)+policy.clockSafetyMs))fail('BUDGET_CUTOVER_CLOCK_INVALID');observed=next;lastMono=b;
  try{return await response.json();}catch{fail('BUDGET_CUTOVER_GITHUB_UNAVAILABLE');}}
 async function census(){const pages=[];for(let n=1;n<=100;n++){const p=await get(`${base}/actions/runs?per_page=100&page=${n}`);pages.push(p);const count=pages.reduce((a,b)=>a+(Array.isArray(b.workflow_runs)?b.workflow_runs.length:0),0);if(count===p.total_count){cutoverCensus(pages);return pages;}if(!Array.isArray(p.workflow_runs)||p.workflow_runs.length!==100)fail('BUDGET_CUTOVER_CENSUS_INCOMPLETE');}fail('BUDGET_CUTOVER_CENSUS_INCOMPLETE');}
 await get(`${base}/git/ref/heads/main`);const startedClock=copy(observed),cutoverClock=copy(observed);
 const before=await census(),rows=cutoverCensus(before),runs=[],files=new Map(),definitions=new Map();
 for(const row of rows){validateRun(row,repository);if(row.status==='completed'&&safe(time(row.updated_at),policy.clockSafetyMs,DAY)<startedClock.earliestMs)continue;
  const r=await get(`${base}/actions/runs/${row.id}`);if(budgetDigest(identity(row))!==budgetDigest(identity(r)))fail('BUDGET_CUTOVER_RUN_CHANGED');if(r.status!=='completed')fail('BUDGET_CUTOVER_WORKER_NOT_DRAINED');
  const c=contractFor(reviewedContracts,r,repository);if(!definitions.has(r.workflow_id))definitions.set(r.workflow_id,await get(`${base}/actions/workflows/${r.workflow_id}`));
  const rawJobs=[];let total=null;for(let n=1;n<=20;n++){const p=await get(`${base}/actions/runs/${r.id}/jobs?filter=all&per_page=100&page=${n}`);if(!Array.isArray(p.jobs)||!int(p.total_count)||total!==null&&total!==p.total_count)fail('BUDGET_CUTOVER_JOBS_INCOMPLETE');total=p.total_count;rawJobs.push(...p.jobs);if(rawJobs.length===total)break;if(p.jobs.length!==100||n===20)fail('BUDGET_CUTOVER_JOBS_INCOMPLETE');}
  const sourceFiles={};for(const path of Object.keys(c.sourceFileSha256)){const key=`${r.head_sha}:${path}`;if(!files.has(key))files.set(key,await get(`${base}/contents/${path}?ref=${r.head_sha}`));sourceFiles[path]=copy(files.get(key));}
  runs.push({run:r,definition:copy(definitions.get(r.workflow_id)),jobs:{total_count:total,jobs:rawJobs},sourceFiles});
 }
 const after=await census(),captureFinishedClock=copy(observed);return{schemaVersion:1,purpose:'turn14-read-only-cutover-capture',profile,repository,startedClock,cutoverClock,captureFinishedClock,censusBefore:before,censusAfter:after,runs};
}
