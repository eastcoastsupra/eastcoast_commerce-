import { createHash } from 'node:crypto';
import { isBudgetArtifactRuntime, isBudgetArtifactAck } from './budget-artifact-runtime.mjs';
import { BUDGET_PROVIDER_ENTRIES, BUDGET_RUNTIME_FILES, validateBudgetSourceTree, decodeBudgetTreeSourceFile } from './budget-producer-source.mjs';
import { validateBudgetInitializerPause, budgetInitializerPauseArtifactName } from './budget-initializer-pause.mjs';
import { budgetDigest, budgetPolicySha256, validateBudgetPolicy, recordBudgetOwnerTerminal } from './budget-ledger-core.mjs';
import { validateAnchoredBudgetState, reserveAnchoredBudgetChunk, createBudgetAnchorIntent, validateBudgetAnchorIntent,
  createBudgetGrantAnchor, validateBudgetGrantAnchor, assertBudgetAnchorAuthority, recoverBudgetAnchorIntents,
  compactAnchoredBudgetState, budgetAnchorArtifactName } from './budget-anchor-core.mjs';

const PROFILES=Object.freeze({offroad:'eastcoastsupra/East-Coast-Offroad',commerce:'eastcoastsupra/eastcoast_commerce-'});
export const ACTIONS_BUDGET_PROVIDER_WORKFLOWS=Object.freeze({
  offroad:Object.freeze(['bulk-intake.yml','bulk-drafts.yml','bulk-publication.yml','bulk-refresh.yml','curated-drafts.yml','curated-publication.yml','curated-refresh.yml',
    'brand-index-diagnostic.yml','gorhino-media-diagnostic.yml','inventory-pair-diagnostic.yml','inventory-recovery.yml','legacy-daily-inventory.yml','legacy-eight-facts.yml',
    'legacy-inventory-supplement.yml','live-connection.yml','market-candidates.yml','selected-inventory.yml','supplier-warning-diagnostic.yml']),
  commerce:Object.freeze(['CommerceCatalog.yml','ConnectionAudit.yml','CatalogDiscovery.yml','CommerceRecovery.yml','ImportCanary.yml','ImportMediaCheck.yml','turn14-map-dry-run.yml'])
});
const object=v=>v!==null&&typeof v==='object'&&!Array.isArray(v),integer=v=>Number.isSafeInteger(v)&&v>=0;
const id=v=>typeof v==='string'&&/^[1-9]\d{0,19}$/u.test(v),sha=v=>typeof v==='string'&&/^[a-f0-9]{40}$/u.test(v),hash=v=>typeof v==='string'&&/^[a-f0-9]{64}$/u.test(v);
const clone=v=>structuredClone(v),same=(a,b)=>budgetDigest(a)===budgetDigest(b);
const freeze=v=>{if(v&&typeof v==='object'){Object.values(v).forEach(freeze);Object.freeze(v);}return v;};
const defaultFail=(code,details={})=>{throw Object.assign(new Error(code),{code,...details});};
const rawSha=bytes=>createHash('sha256').update(bytes).digest('hex');
/** Only the single literal job's steps are executable provider sections.
 * Trigger branch/path lists use the same indentation and are not job steps. */
export function budgetWorkflowStepSections(workflow){
  if(typeof workflow!=='string'||Buffer.byteLength(workflow)>1000000)defaultFail('BUDGET_ACTIONS_WORKFLOW_STEP_INVALID');
  const markers=[...workflow.matchAll(/^    steps:[ \t]*\r?$/gmu)];
  if(markers.length!==1)defaultFail('BUDGET_ACTIONS_WORKFLOW_STEP_INVALID');
  const tail=workflow.slice(markers[0].index+markers[0][0].length),next=/^ {0,4}[^\s#]/mu.exec(tail),body=next?tail.slice(0,next.index):tail;
  const sections=body.split(/(?=^      - )/mu).slice(1);
  if(!sections.length)defaultFail('BUDGET_ACTIONS_WORKFLOW_STEP_INVALID');return sections;
}
const stateKindFile=Object.freeze({genesis:'anchor.json',intent:'intent.json',grant:'grant.json',checkpoint:'checkpoint.json'});
const sourceBytes=(file,fail)=>{
  if(file?.type!=='file'||file.encoding!=='base64'||!sha(file.sha)||!integer(file.size)||file.size<1||file.size>2000000||typeof file.content!=='string')fail('BUDGET_ACTIONS_SOURCE_FILE_INVALID');
  let bytes;try{const encoded=file.content.replace(/\s/gu,'');bytes=Buffer.from(encoded,'base64');if(bytes.toString('base64')!==encoded)fail('BUDGET_ACTIONS_SOURCE_FILE_INVALID');
    const blob=createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');if(bytes.length!==file.size||blob!==file.sha)fail('BUDGET_ACTIONS_SOURCE_FILE_INVALID');
    new TextDecoder('utf-8',{fatal:true}).decode(bytes);
  }catch{fail('BUDGET_ACTIONS_SOURCE_FILE_INVALID');}return bytes;
};
function sourceJson(value,fail){try{return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(sourceBytes(value,fail)));}catch{fail('BUDGET_ACTIONS_SOURCE_FILE_INVALID');}}
function ownerValue(value,fail){
  if(!object(value)||!id(value.runId)||!sha(value.headSha)||value.runAttempt!==1||!/^[a-f0-9]{32}$/u.test(value.processNonce??''))fail('BUDGET_ACTIONS_OWNER_INVALID');return clone(value);
}
function artifactName(kind,profile,owner,revision){
  return `eci-t14-${profile}-${kind}-${owner.runId}-${owner.processNonce}-r${revision}`;
}
const refFor=record=>({runId:String(record.artifact.workflow_run.id),artifactId:String(record.artifact.id),name:record.artifact.name,fileSha256:record.fileSha256});
function reference(value,fail){
  if(value===null)return null;
  if(!object(value)||!id(value.runId)||!id(value.artifactId)||typeof value.name!=='string'||value.name.length>200||!hash(value.fileSha256))fail('BUDGET_ACTIONS_ANCHOR_REFERENCE_INVALID');return clone(value);
}
function provenance(run,definition,owner,repository){return{repository,ref:'refs/heads/main',workflowPath:run.path,workflowName:definition.name,
  runId:String(run.id),runAttempt:1,headSha:run.head_sha,processNonce:owner.processNonce};}
function decodeRaw(receipt,filename,run,name,fail){
  const a=receipt?.artifact,files=receipt?.files;
  if(!a||!Number.isSafeInteger(a.id)||a.id<1||a.expired!==false||a.name!==name||String(a.workflow_run?.id)!==String(run.id)||a.workflow_run?.head_sha!==run.head_sha||
    !object(files)||Object.keys(files).join(',')!==filename)fail('BUDGET_ACTIONS_ARTIFACT_MEMBERSHIP_INVALID');
  const value=files[filename];let bytes;
  if(typeof value==='string')bytes=Buffer.from(value);else if(Buffer.isBuffer(value)||value instanceof Uint8Array)bytes=Buffer.from(value);else fail('BUDGET_ACTIONS_ARTIFACT_BYTES_INVALID');
  if(bytes.length<1||bytes.length>2000000)fail('BUDGET_ACTIONS_ARTIFACT_BYTES_INVALID');
  const actual=rawSha(bytes),expected=typeof receipt.fileSha256==='string'?receipt.fileSha256:receipt.fileSha256?.[filename];
  if(expected!==undefined&&expected!==actual)fail('BUDGET_ACTIONS_ARTIFACT_HASH_MISMATCH');
  let body;try{const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(!Buffer.from(text).equals(bytes))fail('BUDGET_ACTIONS_ARTIFACT_BYTES_INVALID');body=JSON.parse(text);}catch{fail('BUDGET_ACTIONS_ARTIFACT_BYTES_INVALID');}
  return{body,artifact:clone(a),fileSha256:actual,bytes:bytes.toString('utf8'),run:clone(run)};
}
function validateHistory(input,paths,fail){
  if(!object(input)||!object(input.workflowWatermarks)||Object.keys(input.workflowWatermarks).sort().join(',')!==[...paths].sort().join(',')||
    !Array.isArray(input.pendingProducerRuns)||input.pendingProducerRuns.length>1000||!Array.isArray(input.unresolvedIntents)||input.unresolvedIntents.length>1000||
    !Array.isArray(input.terminalProofs)||input.terminalProofs.length>10000)fail('BUDGET_ACTIONS_HISTORY_INVALID');
  for(const path of paths){const w=input.workflowWatermarks[path];if(!object(w)||!Number.isSafeInteger(w.workflowId)||w.workflowId<1||!integer(w.checkedThroughRunNumber))fail('BUDGET_ACTIONS_HISTORY_INVALID');}
  const seen=new Set();for(const row of input.pendingProducerRuns){if(!object(row)||!id(row.runId)||!paths.includes(row.workflowPath)||!Number.isSafeInteger(row.runNumber)||row.runNumber<1||!sha(row.headSha)||row.runAttempt!==1||seen.has(row.runId))fail('BUDGET_ACTIONS_HISTORY_INVALID');seen.add(row.runId);}
  return clone(input);
}

/** Rechecks raw source evidence; no metadataVerified/ready boolean is accepted.
 * The outer factory obtains these fixed-path GitHub responses and compiled
 * expected hashes, and only it can register the resulting opaque store. */
export function verifyActionsBudgetProducerHeader(header,{profile,policy,config,owner=null,allowPending=false,fail=defaultFail}={}){
  const verified=extra=>{const value=clone(header);delete value.accountingPhase;delete value.providerNames;return freeze({...value,...extra});};
  const repository=PROFILES[profile],paths=ACTIONS_BUDGET_PROVIDER_WORKFLOWS[profile]?.map(p=>`.github/workflows/${p}`),r=header?.run,d=header?.definition;
  if(!repository||!r||!id(String(r.id))||r.repository?.full_name!==repository||r.head_branch!=='main'||r.run_attempt!==1||!paths.includes(r.path)||!sha(r.head_sha)||
    !['workflow_dispatch','schedule','push'].includes(r.event)||!Number.isSafeInteger(r.run_number)||r.run_number<1||!Number.isFinite(Date.parse(r.created_at))||
    !d||d.id!==r.workflow_id||d.path!==r.path||typeof d.name!=='string'||!d.name||d.state!=='active')fail('BUDGET_ACTIONS_PRODUCER_HEADER_INVALID');
  if(owner&&(String(r.id)!==owner.runId||r.head_sha!==owner.headSha||owner.runAttempt!==r.run_attempt))fail('BUDGET_ACTIONS_PRODUCER_OWNER_MISMATCH');
  if(!['in_progress','completed','queued','pending','waiting','requested'].includes(r.status)||r.status==='completed'&&!['success','failure','cancelled','timed_out','skipped','neutral','action_required'].includes(r.conclusion))fail('BUDGET_ACTIONS_PRODUCER_STATUS_INVALID');
  if(header.sourcePolicy?.path!=='config/turn14-budget-policy.json'||header.sourceHost?.path!=='config/turn14-budget-host.json')fail('BUDGET_ACTIONS_SOURCE_FILE_INVALID');
  const p=sourceJson(header.sourcePolicy,fail),h=sourceJson(header.sourceHost,fail);
  if(validateBudgetPolicy(p).enabled!==true||budgetPolicySha256(p)!==budgetPolicySha256(policy)||h.enabled!==true||h.profile!==profile||
    h.authorityMode!=='immutable-actions-highwater-v1'||h.scopeMode!=='two-known-repositories-only'||h.globalAccountBudgetVerified!==false||h.externalTraffic!=='unverified'||
    !same(h.ledger,config.ledger)||!same(h.activation,config.activation))fail('BUDGET_ACTIONS_PRODUCER_SOURCE_POLICY_INVALID');
  const tree=header.sourceTree;
  if(tree!==undefined){try{validateBudgetSourceTree(tree,{headSha:r.head_sha,repository});}catch{fail('BUDGET_ACTIONS_SOURCE_TREE_INVALID');}}
  const criticalBytes=(file,path,expectedSha256,code)=>{
    if(tree!==undefined){try{return decodeBudgetTreeSourceFile(file,path,{sourceTree:tree,headSha:r.head_sha,repository,expectedSha256}).bytes;}catch{fail(code);}}
    // Explicit backward raw-Contents evidence. New loaders never emit this for
    // code, and typed tree bytes cannot downgrade when their proof is missing.
    if(file?.path!==path||!hash(expectedSha256))fail(code);const bytes=sourceBytes(file,fail);if(rawSha(bytes)!==expectedSha256)fail(code);return bytes;
  };
  const requiredRuntime=[...BUDGET_RUNTIME_FILES.shared,...BUDGET_RUNTIME_FILES[profile]];
  if(!object(header.runtimeFiles)||Object.keys(header.runtimeFiles).sort().join(',')!==[...requiredRuntime].sort().join(','))fail('BUDGET_ACTIONS_RUNTIME_REQUIRED');
  for(const [path,row]of Object.entries(header.runtimeFiles))criticalBytes(row?.file,path,row?.expectedSha256,'BUDGET_ACTIONS_RUNTIME_INVALID');
  const entries=BUDGET_PROVIDER_ENTRIES[profile][r.path.split('/').at(-1)],entrySources=header.entrySources;
  if(!object(entrySources)||Object.keys(entrySources).sort().join(',')!==[...entries].sort().join(',')||!object(header.entryExpectedSha256)||Object.keys(header.entryExpectedSha256).sort().join(',')!==[...entries].sort().join(','))fail('BUDGET_ACTIONS_BOOTSTRAP_SOURCE_INVALID');
  for(const path of entries){const entry=new TextDecoder('utf-8',{fatal:true}).decode(criticalBytes(entrySources[path],path,header.entryExpectedSha256[path],'BUDGET_ACTIONS_BOOTSTRAP_SOURCE_INVALID'));
    const initialize=profile==='offroad'?'initializeOffroadBudget':'initializeCommerceBudgetHost';
    if(!entry.split(/\r?\n/u).some(line=>line.startsWith(`import { ${initialize}`))||!entry.includes(`await ${initialize}(`))fail('BUDGET_ACTIONS_BOOTSTRAP_SOURCE_INVALID');}
  const workflow=new TextDecoder('utf-8',{fatal:true}).decode(criticalBytes(header.workflowSource,r.path,header.workflowExpectedSha256,'BUDGET_ACTIONS_BOOTSTRAP_SOURCE_INVALID'));
  const sections=budgetWorkflowStepSections(workflow),named=section=>/^      - name: ([^\n]+)$/mu.exec(section)?.[1].trim();
  const sdk=sections.filter(s=>named(s)==='Prepare immutable physical budget artifact runtime');
  if(sdk.length!==1||!sdk[0].includes('@actions/artifact@2.3.2'))fail('BUDGET_ACTIONS_BOOTSTRAP_SOURCE_INVALID');
  const validation=sections.filter(s=>/\bnpm run validate\b/u.test(s));
  if(validation.length!==1||sections.indexOf(validation[0])>=sections.indexOf(sdk[0]))fail('BUDGET_ACTIONS_BOOTSTRAP_SOURCE_INVALID');
  const validationName=named(validation[0])??'Run npm run validate',providerNames=[];
  for(const path of entries){const providers=sections.filter(s=>s.includes(path));
    if(providers.length!==1||!named(providers[0])||!providers[0].includes('actions/github-script@v7')||sections.indexOf(providers[0])<=sections.indexOf(sdk[0]))fail('BUDGET_ACTIONS_BOOTSTRAP_SOURCE_INVALID');
    providerNames.push(named(providers[0]));}
  const jobs=header.jobs;
  if(allowPending&&['queued','pending','waiting','requested'].includes(r.status)&&r.conclusion===null&&jobs?.total_count===0&&Array.isArray(jobs.jobs)&&jobs.jobs.length===0)return verified({providerNames});
  if(jobs?.total_count!==1||jobs.jobs?.length!==1)fail('BUDGET_ACTIONS_JOBS_INVALID');
  const job=jobs.jobs[0];if(job.run_id!==r.id||job.run_attempt!==1||job.head_sha!==r.head_sha||!Array.isArray(job.steps)||new Set(job.steps.map(s=>s.number)).size!==job.steps.length)fail('BUDGET_ACTIONS_JOBS_INVALID');
  const sourceStepNames=sections.map(section=>{
    if(named(section))return named(section);
    const uses=/^      - uses: ([^\n]+)$/mu.exec(section)?.[1];if(uses)return`Run ${uses.trim()}`;
    const shell=/^      - run: ([^\n]+)$/mu.exec(section)?.[1];if(shell&&shell!=='|')return`Run ${shell.trim()}`;
    if(shell==='|'){const first=/^        ([^\n]+)$/mu.exec(section)?.[1];if(first)return`Run ${first.trim()}`;}
    fail('BUDGET_ACTIONS_WORKFLOW_STEP_INVALID');
  });
  let stepCursor=-1,lastNumber=0;const cleanup=new Set(['Complete job',...sourceStepNames.filter(n=>n.startsWith('Run actions/')).map(n=>`Post ${n}`)]);let cleaning=false;
  for(const step of job.steps){
    if(!Number.isSafeInteger(step.number)||step.number<=lastNumber)fail('BUDGET_ACTIONS_JOBS_INVALID');lastNumber=step.number;
    if(step.name==='Set up job'){if(stepCursor!==-1||step.number!==1)fail('BUDGET_ACTIONS_JOBS_INVALID');continue;}
    if(cleanup.has(step.name)){cleaning=true;continue;}
    if(cleaning)fail('BUDGET_ACTIONS_JOBS_INVALID');const next=sourceStepNames.indexOf(step.name,stepCursor+1);if(next<0)fail('BUDGET_ACTIONS_JOBS_INVALID');stepCursor=next;
  }
  if(allowPending&&r.status==='completed'&&job.status==='completed'){
    if(job.conclusion==='skipped'&&job.steps.length===0)return verified({accountingPhase:'provider-not-started'});
    const ordered=['Set up job','Run actions/checkout@v4','Run actions/setup-node@v4',validationName,'Prepare immutable physical budget artifact runtime',...new Set(providerNames)];
    let n=0;const complete=ordered.every(name=>{const rows=job.steps.filter(s=>s.name===name);if(rows.length!==1||rows[0].status!=='completed'||!['success','failure','cancelled','skipped'].includes(rows[0].conclusion)||!Number.isSafeInteger(rows[0].number)||rows[0].number<=n)return false;n=rows[0].number;return true;});
    if(complete&&providerNames.every(name=>job.steps.find(s=>s.name===name).conclusion==='skipped'))return verified({accountingPhase:'provider-not-started'});
  }
  const setup=['Set up job','Run actions/checkout@v4','Run actions/setup-node@v4',validationName,'Prepare immutable physical budget artifact runtime'];let previous=0;
  for(const name of setup){const found=job.steps.filter(s=>s.name===name);if(found.length!==1||found[0].conclusion!=='success'||found[0].status!=='completed'||!Number.isSafeInteger(found[0].number)||found[0].number<=previous)fail('BUDGET_ACTIONS_JOBS_INVALID');previous=found[0].number;}
  for(const name of [...new Set(providerNames)]){const found=job.steps.filter(s=>s.name===name);if(found.length!==1||found[0].number<=previous||!['in_progress','completed'].includes(found[0].status)||found[0].conclusion==='skipped')fail('BUDGET_ACTIONS_JOBS_INVALID');previous=found[0].number;}
  if(entries.length>1)fail('BUDGET_ACTIONS_MULTI_PROCESS_NOT_ADMITTED');
  return verified();
}

const sealed=value=>{const result=clone(value);delete result.sha256;return{...result,sha256:budgetDigest(result)};};
const hostedPurpose={genesis:'hosted-budget-genesis',intent:'hosted-budget-intent',grant:'hosted-budget-grant',checkpoint:'hosted-budget-checkpoint'};
function pinnedState(input,policy,profile,config,fail){
  const state=validateAnchoredBudgetState(input,policy,{expectedLedgerGenesisSha256:config.activation.genesisLedgerSha256}),debt=state.initialHistoricalDebt;
  if(!debt||!hash(config.activation.initialHistoricalDebtSha256)||debt.sha256!==config.activation.initialHistoricalDebtSha256||
    debt.evidenceSha256!==config.activation.initialUsageEvidenceSha256||state.ledger.seed.sourceSha256!==debt.evidenceSha256||
    state.ledger.profile!==profile||config.activation.notBeforeMs!==debt.cutover.earliestMs)fail('BUDGET_ACTIONS_INITIAL_DEBT_REQUIRED');
  return state;
}
function validateHosted(record,{policy,profile,config,paths,fail}){
  const w=record.body,p=w?.provenance;
  if(!object(w)||Object.keys(w).sort().join(',')!==['schemaVersion','purpose','stateKind','provenance','payload','history','previousAnchorRef','sha256'].sort().join(',')||
    w.schemaVersion!==1||!Object.hasOwn(stateKindFile,w.stateKind)||!hash(w.sha256)||sealed(w).sha256!==w.sha256||
    !(w.purpose===hostedPurpose[w.stateKind]||w.stateKind==='checkpoint'&&w.purpose==='hosted-budget-no-capacity')||
    !p||p.repository!==PROFILES[profile]||p.ref!=='refs/heads/main'||p.runId!==String(record.run.id)||p.runAttempt!==1||p.headSha!==record.run.head_sha||p.workflowPath!==record.run.path||
    !/^[a-f0-9]{32}$/u.test(p.processNonce??''))fail('BUDGET_ACTIONS_HOSTED_RECORD_INVALID');
  const owner={runId:p.runId,headSha:p.headSha,runAttempt:1,processNonce:p.processNonce};
  reference(w.previousAnchorRef,fail);validateHistory(w.history,paths,fail);
  let revision;
  if(w.stateKind==='genesis'){
    const state=pinnedState(w.payload,policy,profile,config,fail);
    if(state.anchorRevision!==0||state.sha256!==config.activation.initialAnchoredStateSha256||w.previousAnchorRef!==null)fail('BUDGET_ACTIONS_GENESIS_INVALID');revision=0;
  }else if(w.purpose==='hosted-budget-no-capacity'){
    const d=w.payload,state=pinnedState(d?.state,policy,profile,config,fail);
    if(state.ledger.profile!==profile||w.previousAnchorRef===null)fail('BUDGET_ACTIONS_DENIAL_INVALID');
    if(!same(d.owner,owner)||!integer(d.requestedStarts)||d.requestedStarts<1||d.requestedStarts>policy.maxChunkStarts||!['normal','discovery'].includes(d.requestClass)||
      d.scope!=='process-no-additional-capacity'||d.requestClass!==(profile==='offroad'&&record.run.path==='.github/workflows/bulk-intake.yml'?'discovery':'normal')||d.consumableReservation!==null||typeof d.noPriorGrantedCapacity!=='boolean'||!['hour','day'].includes(d.window)||!integer(d.used)||!integer(d.limit)||!integer(d.fullLimit)||!integer(d.retryNotBeforeMs))fail('BUDGET_ACTIONS_DENIAL_INVALID');
    const at=d.observedAt;let denial;
    try{reserveAnchoredBudgetChunk(state,policy,{owner,chunkId:`r${owner.runId}-${owner.processNonce}-${state.anchorRevision+1}`,maxStarts:d.requestedStarts,requestClass:d.requestClass,serverTime:at,
      notBeforeMs:at.latestMs+policy.clockSafetyMs,notAfterMs:at.latestMs+policy.clockSafetyMs+policy.maxGrantDurationMs});}catch(error){denial=error;}
    if(denial?.code!=='BUDGET_ROLLING_CAP_EXHAUSTED'||['window','used','limit','fullLimit','retryNotBeforeMs'].some(k=>denial[k]!==d[k])||
      d.noPriorGrantedCapacity!==!state.ledger.reservations.some(r=>same(r.owner,owner)))fail('BUDGET_ACTIONS_DENIAL_INVALID');revision=state.anchorRevision+1;
  }else{
    const value=w.stateKind==='intent'?validateBudgetAnchorIntent(w.payload,policy):validateBudgetGrantAnchor(w.payload,policy);
    pinnedState(w.stateKind==='intent'?value.beforeState:value.state,policy,profile,config,fail);if(w.stateKind==='intent')pinnedState(value.afterState,policy,profile,config,fail);
    if(!same(value.owner,owner)||value.genesisStateSha256!==config.activation.initialAnchoredStateSha256||value.profile!==profile)fail('BUDGET_ACTIONS_PAYLOAD_SCOPE_INVALID');
    revision=w.stateKind==='intent'?value.afterState.anchorRevision:value.anchorRevision;
    if(w.stateKind!=='intent'&&(value.consumableReservation!==null)!==(w.stateKind==='grant'))fail('BUDGET_ACTIONS_PAYLOAD_SCOPE_INVALID');
  }
  if(record.artifact.name!==artifactName(w.stateKind,profile,owner,revision))fail('BUDGET_ACTIONS_ARTIFACT_NAME_INVALID');
  return w;
}

/** Actions is the immutable high-water authority; the unprotected technical
 * branch is only a SHA-CAS cache. This implementation never registers itself
 * as a request capability, and no boolean supplied by a caller grants starts. */
export async function createAnchoredBudgetStoreImplementation({policy:inputPolicy,profile,config,scope,owner:inputOwner,run,definition,api,clock,
  artifactRuntime,loadProducerHeader,verifyCurrentPolicy,requestClass,onBudgetIntent=null,fail=defaultFail}={}){
  const policy=validateBudgetPolicy(inputPolicy),owner=ownerValue(inputOwner,fail),repository=PROFILES[profile];
  if(policy.enabled!==true||config?.enabled!==true||config.authorityMode!=='immutable-actions-highwater-v1'||!hash(config.activation?.initialAnchoredStateSha256)||
    !hash(config.activation.genesisLedgerSha256)||!hash(config.activation.initialHistoricalDebtSha256)||scope?.repository!==repository||scope.branch!==config.ledger?.branch||typeof api!=='function'||
    typeof clock?.nowInterval!=='function'||!isBudgetArtifactRuntime(artifactRuntime)||typeof loadProducerHeader!=='function'||typeof verifyCurrentPolicy!=='function'||
    !['normal','discovery'].includes(requestClass))fail('BUDGET_ACTIONS_FACTORY_INVALID');
  const paths=ACTIONS_BUDGET_PROVIDER_WORKFLOWS[profile].map(p=>`.github/workflows/${p}`),headers=new Map(),definitions=new Map();
  const base=`/repos/${repository}`,filePath=`${base}/contents/${config.ledger.path}`,genesisSha=config.activation.initialAnchoredStateSha256;
  let stopped=null,busy=false,issued=0,initialLedgerSha256=null;
  async function header(runId,{allowPending=true}={}){
    if(headers.get(runId)?.run.status==='completed')return headers.get(runId);
    const value=verifyActionsBudgetProducerHeader(await loadProducerHeader(runId),{profile,policy,config,owner:runId===owner.runId?owner:null,allowPending,fail});
    headers.set(runId,value);return value;
  }
  const ownHeader=await header(owner.runId,{allowPending:false});
  if(ownHeader.run.status!=='in_progress'||ownHeader.run.conclusion!==null||['id','head_sha','path','workflow_id','run_attempt','run_number'].some(k=>ownHeader.run[k]!==run[k])||!same(ownHeader.definition,definition)||requestClass!==(profile==='offroad'&&run.path==='.github/workflows/bulk-intake.yml'?'discovery':'normal'))fail('BUDGET_ACTIONS_CURRENT_PRODUCER_INVALID');
  async function freshPolicy(){
    const current=await header(owner.runId,{allowPending:false});if(current.run.status!=='in_progress'||current.run.conclusion!==null)fail('BUDGET_ACTIONS_CURRENT_PRODUCER_NOT_ACTIVE');
    const raw=await verifyCurrentPolicy();if(raw?.policyFile?.path!=='config/turn14-budget-policy.json'||raw?.hostFile?.path!=='config/turn14-budget-host.json')fail('BUDGET_ACTIONS_SOURCE_FILE_INVALID');
    const p=sourceJson(raw.policyFile,fail),h=sourceJson(raw.hostFile,fail);
    if(p.enabled!==true||budgetPolicySha256(p)!==budgetPolicySha256(policy)||h.enabled!==true||h.profile!==profile||h.authorityMode!=='immutable-actions-highwater-v1'||
      !same(h.activation,config.activation)||!same(h.ledger,config.ledger))fail('BUDGET_ACTIONS_CURRENT_POLICY_CHANGED');
  }
  async function branch(){
    const file=await api(`${filePath}?ref=${scope.branch}`),state=pinnedState(sourceJson(file,fail),policy,profile,config,fail);
    if(file.path!==config.ledger.path||state.ledger.profile!==profile)fail('BUDGET_ACTIONS_BRANCH_INVALID');return{file,state};
  }
  async function list(path,key,maxPages=100){
    const rows=[],seen=new Set();let total=null;
    for(let page=1;page<=maxPages;page++){
      const value=await api(`${path}${path.includes('?')?'&':'?'}per_page=100&page=${page}`),part=value?.[key];
      if(!integer(value?.total_count)||!Array.isArray(part)||part.length>100||total!==null&&value.total_count!==total)fail('BUDGET_ACTIONS_HISTORY_INCOMPLETE');
      total=value.total_count;
      for(const row of part){if(!id(String(row?.id))||seen.has(String(row.id)))fail('BUDGET_ACTIONS_HISTORY_INCOMPLETE');seen.add(String(row.id));rows.push(row);}
      if(rows.length===total)return rows;
      if(rows.length>total||part.length<100)fail('BUDGET_ACTIONS_HISTORY_INCOMPLETE');
    }fail('BUDGET_ACTIONS_HISTORY_LIMIT');
  }
  async function artifactCandidates(){
    const rows=[],seen=new Set();let total=null;
    for(let page=1;page<=10;page++){
      const value=await api(`${base}/actions/artifacts?per_page=100&page=${page}`),part=value?.artifacts;
      if(!integer(value?.total_count)||!Array.isArray(part)||part.length>100||total!==null&&value.total_count!==total)fail('BUDGET_ACTIONS_HISTORY_INCOMPLETE');total=value.total_count;
      for(const row of part){if(!id(String(row?.id))||seen.has(String(row.id)))fail('BUDGET_ACTIONS_HISTORY_INCOMPLETE');seen.add(String(row.id));rows.push(row);}
      if(rows.length===total)return rows;if(rows.length>total||part.length<100)fail('BUDGET_ACTIONS_HISTORY_INCOMPLETE');
    }
    // A bounded prefix only finds a candidate. The complete authenticated
    // provider-watermark/pending scan below establishes authority.
    return rows;
  }
  async function readArtifact(metadata){
    const match=new RegExp(`^eci-t14-${profile}-(genesis|intent|grant|checkpoint)-([1-9]\\d{0,19})-([a-f0-9]{32})-r(0|[1-9]\\d*)$`,'u').exec(metadata.name??'');
    if(!match||metadata.expired!==false||String(metadata.workflow_run?.id)!==match[2])fail('BUDGET_ACTIONS_ARTIFACT_METADATA_INVALID');
    const h=await header(match[2],{allowPending:false});if(h.run.status!=='completed'&&match[2]!==owner.runId)fail('BUDGET_ACTIONS_OTHER_PRODUCER_ACTIVE');const filename=stateKindFile[match[1]],receipt=await artifactRuntime.read({runId:match[2],name:metadata.name,artifactId:String(metadata.id),fileNames:[filename]}),record=decodeRaw(receipt,filename,h.run,metadata.name,fail);
    if(String(record.artifact.id)!==String(metadata.id))fail('BUDGET_ACTIONS_ARTIFACT_METADATA_INVALID');
    validateHosted(record,{policy,profile,config,paths,fail});
    if(record.body.purpose==='hosted-budget-no-capacity'){
      const ref=record.body.previousAnchorRef;
      if(ref.name===record.artifact.name||ref.name.includes('-intent-'))fail('BUDGET_ACTIONS_DENIAL_INVALID');
      let previousMetadata;try{previousMetadata=await api(`${base}/actions/artifacts/${ref.artifactId}`);}catch{fail('BUDGET_ACTIONS_EXPECTED_ANCHOR_MISSING');}
      if(previousMetadata.name!==ref.name||String(previousMetadata.workflow_run?.id)!==ref.runId)fail('BUDGET_ACTIONS_EXPECTED_ANCHOR_MISSING');
      const ph=await header(ref.runId,{allowPending:false}),pk=/-genesis-/u.test(ref.name)?'genesis':/-grant-/u.test(ref.name)?'grant':'checkpoint';
      const raw=await artifactRuntime.read({runId:ref.runId,name:ref.name,artifactId:ref.artifactId,fileNames:[stateKindFile[pk]]}),previous=decodeRaw(raw,stateKindFile[pk],ph.run,ref.name,fail);
      const pw=validateHosted(previous,{policy,profile,config,paths,fail}),state=pw.stateKind==='genesis'?pw.payload:pw.payload.state;
      if(previous.fileSha256!==ref.fileSha256||pw.purpose==='hosted-budget-no-capacity'||state?.sha256!==record.body.payload.state.sha256)fail('BUDGET_ACTIONS_DENIAL_INVALID');
    }return record;
  }
  async function readRef(ref){
    reference(ref,fail);let metadata;try{metadata=await api(`${base}/actions/artifacts/${ref.artifactId}`);}catch{fail('BUDGET_ACTIONS_EXPECTED_ANCHOR_MISSING');}
    if(metadata.name!==ref.name||String(metadata.workflow_run?.id)!==ref.runId)fail('BUDGET_ACTIONS_EXPECTED_ANCHOR_MISSING');
    const value=await readArtifact(metadata);if(value.fileSha256!==ref.fileSha256)fail('BUDGET_ACTIONS_EXPECTED_ANCHOR_MISSING');return value;
  }
  function terminal(h){
    const r=h.run;if(r.status!=='completed'||!['success','failure','cancelled','timed_out'].includes(r.conclusion))return null;
    const end=Math.max(Date.parse(r.updated_at),...h.jobs.jobs.map(j=>Date.parse(j.completed_at??r.updated_at)));
    if(!integer(end)||end>clock.nowInterval().earliestMs-policy.clockSafetyMs)fail('BUDGET_ACTIONS_TERMINAL_CLOCK_UNCERTAIN');
    return{proof:{repository,runId:String(r.id),runAttempt:1,headSha:r.head_sha,status:'completed',conclusion:r.conclusion,completedAtMs:end,proofSha256:budgetDigest(r)},run:clone(r)};
  }
  function carried(history){
    const intents=[];for(const witness of history.unresolvedIntents){
      if(!object(witness)||!object(witness.provenance)||!hash(witness.payloadSha256)||budgetDigest(witness.payload)!==witness.payloadSha256)fail('BUDGET_ACTIONS_CARRIED_INTENT_INVALID');
      reference(witness.reference,fail);const value=validateBudgetAnchorIntent(witness.payload,policy);
      if(value.genesisStateSha256!==genesisSha||value.profile!==profile||witness.provenance.runId!==value.owner.runId||witness.provenance.headSha!==value.owner.headSha||witness.provenance.processNonce!==value.owner.processNonce)fail('BUDGET_ACTIONS_CARRIED_INTENT_INVALID');intents.push(value);
    }
    const terminals=[];for(const witness of history.terminalProofs){const p=witness?.proof,r=witness?.run;
      if(!p||!r||p.repository!==repository||p.runId!==String(r.id)||p.runAttempt!==1||r.run_attempt!==1||p.headSha!==r.head_sha||r.repository?.full_name!==repository||r.head_branch!=='main'||r.status!=='completed'||p.status!=='completed'||p.conclusion!==r.conclusion||p.proofSha256!==budgetDigest(r)||!integer(p.completedAtMs))fail('BUDGET_ACTIONS_CARRIED_TERMINAL_INVALID');terminals.push(clone(witness));}
    return{intents,terminals};
  }
  async function discover(preferred=null,depth=0){
    if(depth>4)fail('BUDGET_ACTIONS_HIGH_WATER_UNSTABLE');await freshPolicy();const observed=await branch();if(initialLedgerSha256===null)initialLedgerSha256=observed.state.ledger.sha256;
    const artifacts=preferred?[]:await artifactCandidates(),matching=artifacts.filter(a=>a.name?.startsWith(`eci-t14-${profile}-`));
    const candidates=matching.filter(a=>/^eci-t14-[a-z]+-(?:grant|checkpoint)-/u.test(a.name)).sort((a,b)=>Number(b.name.split('-r').at(-1))-Number(a.name.split('-r').at(-1)));
    let latest=preferred?await readRef(refFor(preferred)):null;for(const metadata of candidates){if(latest&&Number(metadata.name.split('-r').at(-1))<latest.body.payload.anchorRevision)break;const value=await readArtifact(metadata);if(value.body.purpose==='hosted-budget-no-capacity')continue;
      if(!latest)latest=value;else if(value.body.payload.anchorRevision===latest.body.payload.anchorRevision&&!same(value.body.payload,latest.body.payload))fail('BUDGET_ACTIONS_AMBIGUOUS_HIGH_WATER');
      else if(value.body.payload.anchorRevision<latest.body.payload.anchorRevision)break;
    }
    let genesis=null,history;
    if(latest){
      history=validateHistory(latest.body.history,paths,fail);carried(history);
      if(latest.body.previousAnchorRef===null)fail('BUDGET_ACTIONS_EXPECTED_ANCHOR_MISSING');
      const previous=await readRef(latest.body.previousAnchorRef),p=previous.body;
      if(p.purpose==='hosted-budget-no-capacity'||!['genesis','grant','checkpoint'].includes(p.stateKind)||
        (p.stateKind==='genesis'?latest.body.payload.previousAnchorSha256!==null:latest.body.payload.previousAnchorSha256!==p.payload.sha256))fail('BUDGET_ACTIONS_PREDECESSOR_MISMATCH');
    }else{
      const roots=matching.filter(a=>a.name?.includes('-genesis-'));
      if(roots.length>1)fail('BUDGET_ACTIONS_AMBIGUOUS_GENESIS');if(roots.length)genesis=await readArtifact(roots[0]);
      history={workflowWatermarks:{},pendingProducerRuns:[],unresolvedIntents:[],terminalProofs:[]};
    }
    const carriedRows=latest?carried(history):{intents:[],terminals:[]},allIntents=new Map(carriedRows.intents.map(i=>[i.sha256,i])),witnesses=new Map((history.unresolvedIntents??[]).map(w=>[w.payload.sha256,w]));
    const discoveredAnchors=[],terminalRows=new Map(carriedRows.terminals.map(t=>[`${t.proof.runId}:${t.proof.headSha}`,t])),runs=new Map(),resolvedIntents=new Set(latest?[latest.body.payload.intentSha256]:[]),zeroProviderRuns=new Set(),zeroPauseArtifacts=new Set();
    for(const path of paths){
      const name=path.split('/').at(-1);if(!definitions.has(path))definitions.set(path,await api(`${base}/actions/workflows/${name}`));
      const d=definitions.get(path),old=history.workflowWatermarks[path];if(d.path!==path||!Number.isSafeInteger(d.id)||d.id<1||d.state!=='active'||old&&old.workflowId!==d.id)fail('BUDGET_ACTIONS_HISTORY_DEFINITION_CHANGED');
      const rows=await list(`${base}/actions/workflows/${name}/runs`,'workflow_runs');
      if(old?.checkedThroughRunNumber>0&&!rows.some(r=>r.run_number===old.checkedThroughRunNumber))fail('BUDGET_ACTIONS_WORKFLOW_WATERMARK_MISSING');let maximum=old?.checkedThroughRunNumber??0;
      for(const r of rows){if(r.workflow_id!==d.id||r.path!==path||!Number.isSafeInteger(r.run_number)||r.run_number<1||!Number.isFinite(Date.parse(r.created_at))||!Number.isFinite(Date.parse(r.updated_at)))fail('BUDGET_ACTIONS_HISTORY_RUN_INVALID');
        maximum=Math.max(maximum,r.run_number);
        if((r.run_number>(old?.checkedThroughRunNumber??0)||r.status!=='completed'||r.run_attempt!==1)&&(Date.parse(r.created_at)>=config.activation.notBeforeMs||Date.parse(r.updated_at)>=config.activation.notBeforeMs||r.status!=='completed'||r.run_attempt!==1))runs.set(String(r.id),r);}
      if(old&&maximum-old.checkedThroughRunNumber!==new Set(rows.filter(r=>r.run_number>old.checkedThroughRunNumber).map(r=>r.run_number)).size)fail('BUDGET_ACTIONS_WORKFLOW_RUN_GAP');
      history.workflowWatermarks[path]={workflowId:d.id,checkedThroughRunNumber:maximum};
    }
    for(const pending of history.pendingProducerRuns){const r=await api(`${base}/actions/runs/${pending.runId}`);
      if(String(r.id)!==pending.runId||r.run_number!==pending.runNumber||r.path!==pending.workflowPath||r.head_sha!==pending.headSha||r.run_attempt!==1)fail('BUDGET_ACTIONS_PENDING_RUN_CHANGED');runs.set(pending.runId,r);}
    runs.set(owner.runId,run);history.pendingProducerRuns=[];
    for(const r of runs.values()){
      const h=await header(String(r.id)),unfinished=r.status!=='completed'||String(r.id)===owner.runId;
      if(unfinished)history.pendingProducerRuns.push({runId:String(r.id),workflowPath:r.path,runNumber:r.run_number,headSha:r.head_sha,runAttempt:1});
      if(['queued','pending','waiting','requested'].includes(h.run.status))continue;
      const metadata=await list(`${base}/actions/runs/${r.id}/artifacts`,'artifacts',2),pauseName=budgetInitializerPauseArtifactName(profile,String(r.id)),pauses=metadata.filter(a=>a.name===pauseName),owned=metadata.filter(a=>a.name?.startsWith(`eci-t14-${profile}-`)&&a.name!==pauseName),records=[];
      if(pauses.length>1)fail('BUDGET_ACTIONS_INITIALIZER_PAUSE_AMBIGUOUS');
      let initializerPause=null;
      if(pauses.length){
        if(typeof artifactRuntime.readInitializerPause!=='function')fail('BUDGET_ACTIONS_INITIALIZER_PAUSE_UNVERIFIED');
        const receipt=await artifactRuntime.readInitializerPause({runId:String(r.id),artifactId:String(pauses[0].id)});
        if(receipt.artifact.id!==pauses[0].id||receipt.artifact.name!==pauseName||Object.keys(receipt.files??{}).join(',')!=='github-control-pause.json')fail('BUDGET_ACTIONS_INITIALIZER_PAUSE_UNVERIFIED');
        let value;try{value=JSON.parse(receipt.files['github-control-pause.json']);}catch{fail('BUDGET_ACTIONS_INITIALIZER_PAUSE_UNVERIFIED');}
        initializerPause=validateBudgetInitializerPause(value,{header:h,policy,config,profile,expectedRunId:String(r.id),now:new Date(clock.nowInterval().latestMs)});
      }
      for(const a of owned)records.push(await readArtifact(a));
      if(h.accountingPhase==='provider-not-started'&&owned.length)fail('BUDGET_ACTIONS_SKIPPED_PRODUCER_HAS_ARTIFACTS');
      if(h.accountingPhase==='provider-not-started')zeroProviderRuns.add(String(r.id));
      if(initializerPause?.classification==='zero-provider-before-initializer'){
        // This is a whole-run zero proof only if no process in that run ever
        // reached an INTENT, GRANT or accounting checkpoint. A genuine zero
        // session for one nonce cannot erase another nonce's liability.
        if(records.some(q=>q.body.stateKind!=='genesis'||q.body.provenance.processNonce!==initializerPause.owner.processNonce))fail('BUDGET_ACTIONS_INITIALIZER_PAUSE_CONFLICT');
        zeroProviderRuns.add(String(r.id));zeroPauseArtifacts.add(String(pauses[0].id));
      }
      if(!records.some(q=>q.body.stateKind==='intent'||q.body.stateKind==='grant'||q.body.purpose==='hosted-budget-no-capacity')&&String(r.id)!==owner.runId&&h.accountingPhase!=='provider-not-started'&&!zeroProviderRuns.has(String(r.id)))fail('BUDGET_ACTIONS_PRODUCER_ACCOUNTING_MISSING');
      for(const record of records){const w=record.body;
        if(w.stateKind==='intent'){const value=w.payload;allIntents.set(value.sha256,value);witnesses.set(value.sha256,{reference:refFor(record),payload:clone(value),payloadSha256:budgetDigest(value),provenance:clone(w.provenance)});}
        else if(w.purpose==='hosted-budget-no-capacity'){
          if(w.payload.noPriorGrantedCapacity&&records.some(q=>['intent','grant'].includes(q.body.stateKind)&&q.body.provenance.processNonce===w.provenance.processNonce))fail('BUDGET_ACTIONS_DENIAL_INVALID');
        }else if(w.stateKind==='grant'||w.stateKind==='checkpoint'){resolvedIntents.add(w.payload.intentSha256);discoveredAnchors.push(record);}
        else if(w.stateKind==='genesis'){if(genesis&&genesis.fileSha256!==record.fileSha256)fail('BUDGET_ACTIONS_AMBIGUOUS_GENESIS');genesis=record;}
      }
      const t=terminal(h);if(t)terminalRows.set(`${t.proof.runId}:${t.proof.headSha}`,t);
    }
    const found=[...(latest?[latest]:[]),...discoveredAnchors].sort((a,b)=>b.body.payload.anchorRevision-a.body.payload.anchorRevision);
    if(found.length){const best=found[0];for(const row of found.filter(r=>r.body.payload.anchorRevision===best.body.payload.anchorRevision))if(!same(row.body.payload,best.body.payload))fail('BUDGET_ACTIONS_AMBIGUOUS_HIGH_WATER');
      if(!latest||best.body.payload.anchorRevision>latest.body.payload.anchorRevision)return discover(best,depth+1);
    }
    if(!latest&&observed.state.anchorRevision!==0&&!allIntents.size)fail('BUDGET_ACTIONS_EXPECTED_ANCHOR_MISSING');
    if(!latest&&!genesis){
      if(matching.some(a=>!zeroPauseArtifacts.has(String(a.id)))||allIntents.size||observed.state.anchorRevision!==0||observed.state.sha256!==genesisSha)fail('BUDGET_ACTIONS_GENESIS_WITH_PRIOR_PRODUCERS');
      const other=[...runs.values()].filter(r=>String(r.id)!==owner.runId&&Date.parse(r.created_at)>=config.activation.notBeforeMs&&!zeroProviderRuns.has(String(r.id)));if(other.length)fail('BUDGET_ACTIONS_GENESIS_WITH_PRIOR_PRODUCERS');
      const wrapper=sealed({schemaVersion:1,purpose:hostedPurpose.genesis,stateKind:'genesis',provenance:provenance(run,definition,owner,repository),payload:observed.state,history,
        previousAnchorRef:null});
      const ack=await upload(wrapper,artifactName('genesis',profile,owner,0));genesis=decodeRaw(ack,'anchor.json',run,ack.artifact.name,fail);
    }
    const authority=assertBudgetAnchorAuthority({state:observed.state,latestGrant:latest?.body.payload??null,genesisStateSha256:genesisSha,
      intents:[...allIntents.values()].filter(i=>!resolvedIntents.has(i.sha256)),policy,serverTime:clock.nowInterval()});
    history.unresolvedIntents=authority.unresolvedIntents.map(i=>witnesses.get(i.sha256)??fail('BUDGET_ACTIONS_UNRESOLVED_WITNESS_MISSING'));
    const needed=new Set([...observed.state.ledger.reservations.map(r=>`${r.owner.runId}:${r.owner.headSha}`),...authority.unresolvedIntents.map(i=>`${i.owner.runId}:${i.owner.headSha}`)]);
    history.terminalProofs=[...terminalRows.entries()].filter(([key])=>needed.has(key)).map(([,t])=>t);
    history.pendingProducerRuns.sort((a,b)=>a.workflowPath.localeCompare(b.workflowPath)||a.runNumber-b.runNumber);
    return{...observed,latest,genesis,history,authority,terminalProofs:history.terminalProofs.map(t=>t.proof)};
  }
  async function upload(wrapper,name){
    const filename=stateKindFile[wrapper.stateKind],text=JSON.stringify(wrapper)+'\n';
    if(Buffer.byteLength(text)>2000000)fail('BUDGET_ACTIONS_TAIL_SIZE_LIMIT');
    const ack=await artifactRuntime.upload({name,files:{[filename]:text},expectedSha256:{[filename]:rawSha(Buffer.from(text))}});
    if(!isBudgetArtifactAck(ack))fail('BUDGET_ACTIONS_UPLOAD_ACK_REQUIRED');
    const record=decodeRaw(ack,filename,run,name,fail);validateHosted(record,{policy,profile,config,paths,fail});if(!same(record.body,wrapper))fail('BUDGET_ACTIONS_UPLOAD_READBACK_MISMATCH');return ack;
  }
  async function commit(context,after,{operation='append',proof=null,chunkId,reservation=null}={}){
    const before=context.state,at=clock.nowInterval(),previous=context.latest??context.genesis;
    const intent=createBudgetAnchorIntent({before,after,policy,owner,chunkId,operation,proof,serverTime:at,genesisStateSha256:genesisSha,previousAnchorSha256:context.latest?.body.payload.sha256??null});
    const history=clone(context.history),previousAnchorRef=refFor(previous),intentWrapper=sealed({schemaVersion:1,purpose:hostedPurpose.intent,stateKind:'intent',provenance:provenance(run,definition,owner,repository),payload:intent,history,previousAnchorRef});
    if(onBudgetIntent!==null){if(typeof onBudgetIntent!=='function')fail('BUDGET_ACTIONS_INTENT_JOURNAL_REQUIRED');await onBudgetIntent({operation,chunkId,anchorRevision:after.anchorRevision,owner:clone(owner),maxStarts:reservation?.maxStarts??0,stateSha256:after.sha256,intentSha256:intent.sha256,intentArtifactName:intent.artifactName});}
    await upload(intentWrapper,intent.artifactName);
    let put;
    try{put=await api(filePath,'PUT',{message:`ECI ${profile} budget anchored revision ${after.anchorRevision}`,branch:scope.branch,sha:context.file.sha,content:Buffer.from(JSON.stringify(after)+'\n').toString('base64')});}
    catch{/* A lost CAS response is reconciled exactly once against the INTENT. */}
    const actual=await branch();if(actual.state.sha256!==after.sha256)fail('BUDGET_ACTIONS_CAS_UNCERTAIN');
    if(put?.content?.sha&&put.content.sha!==actual.file.sha)fail('BUDGET_ACTIONS_CAS_READBACK_MISMATCH');
    const grant=createBudgetGrantAnchor({intent,state:actual.state,policy,serverTime:clock.nowInterval()}),kind=grant.consumableReservation===null?'checkpoint':'grant';
    history.unresolvedIntents=history.unresolvedIntents.filter(w=>!actual.state.ledger.reservations.some(r=>r.chunkId===w.payload.afterState.ledger.reservations.at(-1)?.chunkId));
    const wrapper=sealed({schemaVersion:1,purpose:hostedPurpose[kind],stateKind:kind,provenance:provenance(run,definition,owner,repository),payload:grant,history,previousAnchorRef});
    const ack=await upload(wrapper,grant.artifactName);
    if(reservation&&!same(grant.consumableReservation,reservation))fail('BUDGET_ACTIONS_RESERVATION_MISMATCH');
    return{context:{file:actual.file,state:actual.state,latest:decodeRaw(ack,stateKindFile[kind],run,grant.artifactName,fail),genesis:context.genesis,history,terminalProofs:context.terminalProofs},grantAck:ack,
      reservation:grant.consumableReservation,ledgerSha256:actual.state.ledger.sha256,anchoredStateSha256:actual.state.sha256,reconciledResponse:!put||ack.uploadReconciled===true};
  }
  async function accounting(context){
    const oldUnclosed=context.state.ledger.reservations.some(r=>!same(r.owner,owner)&&!context.state.ledger.events.some(e=>same(e.owner,r.owner)));
    // A surviving authenticated INTENT may be a lost/deleted newest GRANT.
    // Only whole-run terminal evidence permits full-N accounting recovery from
    // the last immutable anchor. No old grant, PUT or consumed ordinal replays.
    if(context.authority.requiresRecovery||oldUnclosed){
      const intents=context.authority.unresolvedIntents.length?context.authority.unresolvedIntents:[context.latest?.body.payload.intent].filter(Boolean);
      const recoveryBase=context.authority.requiresRecovery?context.authority.anchoredState:context.state;
      const recovery=recoverBudgetAnchorIntents(recoveryBase,policy,{intents,terminalProofs:context.terminalProofs,serverTime:clock.nowInterval()});
      if(!recovery.replayed)context=(await commit({...context,state:recoveryBase},recovery.state,{operation:'recovery',proof:recovery.proof,chunkId:`recover-${owner.runId}-${recovery.state.anchorRevision}`})).context;
    }
    const expired=context.state.ledger.reservations.some(r=>clock.nowInterval().earliestMs>r.notAfterMs+86400000+policy.clockSafetyMs&&context.terminalProofs.some(p=>p.runId===r.owner.runId&&p.headSha===r.owner.headSha));
    if(expired){const compacted=compactAnchoredBudgetState(context.state,policy,{terminalProofs:context.terminalProofs,serverTime:clock.nowInterval()});
      context=(await commit(context,compacted.state,{operation:'compaction',proof:compacted.proof,chunkId:`compact-${owner.runId}-${compacted.state.anchorRevision}`})).context;}
    return context;
  }
  return Object.freeze({initialLedgerSha256:(await branch()).state.ledger.sha256,
    async reserve(maxStarts){
      if(stopped)throw stopped;if(busy)fail('BUDGET_ACTIONS_CONCURRENT_LOCAL_RESERVATION');busy=true;
      try{
        if(!Number.isSafeInteger(maxStarts)||maxStarts<1||maxStarts>policy.maxChunkStarts||issued>=64)fail('BUDGET_ACTIONS_REQUEST_INVALID');
        let context=await discover();context=await accounting(context);await freshPolicy();
        const at=clock.nowInterval(),revision=context.state.anchorRevision+1,chunkId=`r${owner.runId}-${owner.processNonce}-${revision}`;
        let reduced;try{reduced=reserveAnchoredBudgetChunk(context.state,policy,{owner,chunkId,maxStarts,requestClass,serverTime:at,
          notBeforeMs:at.latestMs+policy.clockSafetyMs,notAfterMs:at.latestMs+policy.clockSafetyMs+policy.maxGrantDurationMs});}
        catch(error){
          if(error.code==='BUDGET_ROLLING_CAP_EXHAUSTED'){
            const payload={scope:'process-no-additional-capacity',state:context.state,owner,requestedStarts:maxStarts,requestClass,observedAt:at,window:error.window,used:error.used,limit:error.limit,fullLimit:error.fullLimit,
              retryNotBeforeMs:error.retryNotBeforeMs,noPriorGrantedCapacity:!context.state.ledger.reservations.some(r=>same(r.owner,owner)),consumableReservation:null};
            const wrapper=sealed({schemaVersion:1,purpose:'hosted-budget-no-capacity',stateKind:'checkpoint',provenance:provenance(run,definition,owner,repository),payload,history:context.history,previousAnchorRef:refFor(context.latest??context.genesis)});
            await upload(wrapper,artifactName('checkpoint',profile,owner,revision));
          }throw error;
        }
        const after=reduced.state,result=await commit(context,after,{proof:{kind:'append',terminalProofs:context.terminalProofs},chunkId,reservation:reduced.reservation});issued++;return result;
      }catch(error){stopped=error;throw error;}finally{busy=false;}
    },
    async finish(){if(stopped)throw stopped;return freeze({released:false,chargesRefunded:0,reason:'actual-whole-run-terminal-proof-required'});}
  });
}
