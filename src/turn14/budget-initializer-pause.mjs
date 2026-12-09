import * as fs from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {join,resolve} from 'node:path';
import {budgetBootstrapPauseEvidence,validateBudgetHostConfig} from './budget-ledger-store.mjs';
import {budgetDigest,budgetPolicySha256,validateBudgetPolicy} from './budget-ledger-core.mjs';
import {validateGithubRateProof} from './budget-github-rate.mjs';
import {verifyActionsBudgetProducerHeader,budgetWorkflowStepSections} from './budget-actions-store.mjs';

const SCOPE=Object.freeze({offroad:'eastcoastsupra/East-Coast-Offroad',commerce:'eastcoastsupra/eastcoast_commerce-'});
const FILE='github-control-pause.json',PURPOSE='known-repository-github-initializer-pause';
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x),id=x=>typeof x==='string'&&/^[1-9]\d{0,19}$/u.test(x),hash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/u.test(x);
const exact=(x,keys)=>object(x)&&Object.keys(x).sort().join(',')===[...keys].sort().join(',');
const same=(a,b)=>budgetDigest(a)===budgetDigest(b),stamp=x=>typeof x==='string'?Date.parse(x):NaN;
const fail=code=>{throw Object.assign(new Error(code),{code});};
const freeze=x=>{if(object(x)||Array.isArray(x)){Object.values(x).forEach(freeze);Object.freeze(x);}return x;};
const OWNER=['runId','headSha','runAttempt','processNonce'],PROVENANCE=['repository','ref','workflowPath','workflowName','runId','runAttempt','headSha'];
const KEYS=['schemaVersion','purpose','status','scopeMode','globalAccountBudgetVerified','profile','repository','owner','provenance','policySha256','initialUsageEvidenceSha256','cutoverEvidenceSha256','observedAt','retryNotBeforeMs','rateProof','noPriorGrantedCapacity','providersConstructed','writerEntered','physicalStarts','budgetLedgerReconciliationRequired','budgetAdmission','sha256'];
function owner(value){if(!exact(value,OWNER)||!id(value.runId)||!/^[a-f0-9]{40}$/u.test(value.headSha??'')||value.runAttempt!==1||!/^[a-f0-9]{32}$/u.test(value.processNonce??''))fail('BUDGET_INITIALIZER_PAUSE_OWNER_INVALID');return value;}
function shape(record){
 if(!exact(record,KEYS)||record.schemaVersion!==1||record.purpose!==PURPOSE||record.status!=='github-control-paused-before-provider'||record.scopeMode!=='two-known-repositories-only'||record.globalAccountBudgetVerified!==false||SCOPE[record.profile]!==record.repository||record.noPriorGrantedCapacity!==true||record.providersConstructed!==false||record.writerEntered!==false||record.physicalStarts!==0||typeof record.budgetLedgerReconciliationRequired!=='boolean'||!hash(record.sha256))fail('BUDGET_INITIALIZER_PAUSE_INVALID');
 const {sha256,...body}=record;if(budgetDigest(body)!==sha256)fail('BUDGET_INITIALIZER_PAUSE_HASH_INVALID');owner(record.owner);
 const p=record.provenance;if(!exact(p,PROVENANCE)||p.repository!==record.repository||p.ref!=='refs/heads/main'||!/^\.github\/workflows\/[A-Za-z0-9-]+\.yml$/u.test(p.workflowPath??'')||typeof p.workflowName!=='string'||!p.workflowName||p.workflowName.length>400||p.runId!==record.owner.runId||p.runAttempt!==1||p.headSha!==record.owner.headSha||['policySha256','initialUsageEvidenceSha256','cutoverEvidenceSha256'].some(k=>!hash(record[k])))fail('BUDGET_INITIALIZER_PAUSE_PROVENANCE_INVALID');
 const rate=validateGithubRateProof(record.rateProof);if(!rate.route.startsWith(`/repos/${record.repository}/`)||record.observedAt!==new Date(rate.serverClock.latestMs).toISOString()||record.retryNotBeforeMs!==rate.retryNotBeforeMs)fail('BUDGET_INITIALIZER_PAUSE_RATE_INVALID');
 const a=record.budgetAdmission;
 if(a!==null){
  const chunk=a.operation==='append'?`r${record.owner.runId}-${record.owner.processNonce}-${a.anchorRevision}`:`${a.operation==='recovery'?'recover':'compact'}-${record.owner.runId}-${a.anchorRevision}`;
  if(!exact(a,['operation','chunkId','anchorRevision','owner','maxStarts','stateSha256','intentSha256','intentArtifactName'])||!['append','recovery','compaction'].includes(a.operation)||!Number.isSafeInteger(a.anchorRevision)||a.anchorRevision<1||!same(owner(a.owner),record.owner)||!Number.isSafeInteger(a.maxStarts)||a.maxStarts>200||(a.operation==='append'?a.maxStarts<1:a.maxStarts!==0)||!hash(a.stateSha256)||!hash(a.intentSha256)||a.chunkId!==chunk||a.intentArtifactName!==`eci-t14-${record.profile}-intent-${record.owner.runId}-${record.owner.processNonce}-r${a.anchorRevision}`||record.budgetLedgerReconciliationRequired!==true)fail('BUDGET_INITIALIZER_PAUSE_ADMISSION_INVALID');
 }
 return record;
}

export function budgetInitializerPauseArtifactName(profile,runId){if(!SCOPE[profile]||!id(runId))fail('BUDGET_INITIALIZER_PAUSE_SCOPE_INVALID');return`eci-t14-${profile}-initializer-pause-${runId}`;}

/** The private initializer context is the only builder input. Error-shaped
 * flags and a later renewal after any issued capacity cannot create a record. */
export function createBudgetInitializerPause(error,{profile,repository}={}){
 const context=budgetBootstrapPauseEvidence(error);if(!context||context.noPriorGrantedCapacity!==true)return null;
 if(SCOPE[profile]!==repository||context.config?.profile!==profile||context.provenance?.repository!==repository)fail('BUDGET_INITIALIZER_PAUSE_SCOPE_INVALID');
 const policy=validateBudgetPolicy(context.policy),config=validateBudgetHostConfig(context.config,policy,profile);
 if(config.authorityMode!=='immutable-actions-highwater-v1'||typeof context.budgetLedgerReconciliationRequired!=='boolean'||typeof context.ledgerMutationMayHaveOccurred!=='boolean'||context.budgetAdmission===undefined||context.budgetLedgerReconciliationRequired!==(context.ledgerMutationMayHaveOccurred||context.budgetAdmission!==null))fail('BUDGET_INITIALIZER_PAUSE_CONTEXT_INVALID');
 const rate=validateGithubRateProof(context.rateProof),body={schemaVersion:1,purpose:PURPOSE,status:'github-control-paused-before-provider',scopeMode:'two-known-repositories-only',globalAccountBudgetVerified:false,
  profile,repository,owner:structuredClone(context.owner),provenance:structuredClone(context.provenance),policySha256:budgetPolicySha256(policy),
  initialUsageEvidenceSha256:config.activation.initialUsageEvidenceSha256,cutoverEvidenceSha256:config.activation.cutoverEvidenceSha256,
  observedAt:new Date(rate.serverClock.latestMs).toISOString(),retryNotBeforeMs:rate.retryNotBeforeMs,rateProof:rate,noPriorGrantedCapacity:true,providersConstructed:false,writerEntered:false,physicalStarts:0,
  budgetLedgerReconciliationRequired:context.budgetLedgerReconciliationRequired,budgetAdmission:structuredClone(context.budgetAdmission)};
 return freeze(shape({...body,sha256:budgetDigest(body)}));
}

/** Membership and exact flat raw bytes are authenticated by the artifact
 * reader. This validator independently rechecks its raw terminal producer
 * header, source configuration and Jobs. Uncertainty never becomes zero debt. */
export function validateBudgetInitializerPause(input,{header,policy:inputPolicy,config:inputConfig,profile,expectedRunId,now=new Date()}={}){
 const record=shape(structuredClone(input)),policy=validateBudgetPolicy(inputPolicy),config=validateBudgetHostConfig(inputConfig,policy,profile);
 if(!id(expectedRunId)||record.profile!==profile||record.repository!==SCOPE[profile]||record.owner.runId!==expectedRunId||record.policySha256!==budgetPolicySha256(policy)||record.initialUsageEvidenceSha256!==config.activation.initialUsageEvidenceSha256||record.cutoverEvidenceSha256!==config.activation.cutoverEvidenceSha256||config.authorityMode!=='immutable-actions-highwater-v1')fail('BUDGET_INITIALIZER_PAUSE_BINDING_INVALID');
 const verified=verifyActionsBudgetProducerHeader(header,{profile,policy,config,owner:record.owner}),r=verified.run,d=verified.definition,j=verified.jobs.jobs[0],p=record.provenance;
 if(r.status!=='completed'||!['success','failure','cancelled','timed_out'].includes(r.conclusion)||!Number.isFinite(stamp(r.updated_at))||stamp(r.updated_at)<stamp(r.created_at)||!Number.isSafeInteger(j.id)||j.id<1||j.status!=='completed'||j.conclusion!==r.conclusion||p.workflowPath!==r.path||p.workflowName!==d.name||!(now instanceof Date)||!Number.isFinite(now.getTime()))fail('BUDGET_INITIALIZER_PAUSE_TERMINAL_INVALID');
 const workflow=Buffer.from(verified.workflowSource.content.replace(/\s/gu,''),'base64').toString('utf8'),entry=Object.keys(verified.entrySources)[0];
 const section=budgetWorkflowStepSections(workflow).filter(s=>s.includes(entry));
 const name=section.length===1?/^      - name: ([^\n]+)$/mu.exec(section[0])?.[1].trim():null,providers=j.steps.filter(s=>s.name===name),provider=providers[0];
 if(!name||providers.length!==1||provider.status!=='completed'||!['success','failure','cancelled','timed_out'].includes(provider.conclusion)||!Number.isFinite(stamp(provider.started_at))||!Number.isFinite(stamp(provider.completed_at))||stamp(provider.completed_at)<stamp(provider.started_at))fail('BUDGET_INITIALIZER_PAUSE_PROVIDER_INVALID');
 const uploads=j.steps.filter(s=>s.name==='Retain immutable GitHub initializer pause evidence'),upload=uploads[0];
 if(uploads.length!==1||upload.status!=='completed'||upload.conclusion!=='success'||upload.number<=provider.number||!Number.isFinite(stamp(upload.started_at))||!Number.isFinite(stamp(upload.completed_at))||stamp(upload.started_at)<stamp(provider.completed_at)||stamp(upload.completed_at)<stamp(upload.started_at)||stamp(upload.completed_at)>stamp(r.updated_at)+5000)fail('BUDGET_INITIALIZER_PAUSE_UPLOAD_INVALID');
 const rate=record.rateProof;if(rate.serverClock.earliestMs<Math.max(config.activation.notBeforeMs,stamp(r.created_at)-5000,stamp(provider.started_at)-5000)||rate.serverClock.latestMs>Math.min(stamp(r.updated_at)+5000,stamp(provider.completed_at)+5000,now.getTime()+5000))fail('BUDGET_INITIALIZER_PAUSE_CLOCK_INVALID');
 const zero=record.budgetLedgerReconciliationRequired===false&&record.budgetAdmission===null;
 return freeze({schemaVersion:1,purpose:'validated-budget-initializer-pause',classification:zero?'zero-provider-before-initializer':'full-liability-only',zeroProviderProof:zero,
  artifactName:budgetInitializerPauseArtifactName(profile,expectedRunId),recordSha256:record.sha256,record,owner:structuredClone(record.owner),runId:expectedRunId,
  budgetLedgerReconciliationRequired:!zero,budgetAdmission:structuredClone(record.budgetAdmission)});
}

/** Fixed destination only. The filesystem adapter is for offline tests; it
 * cannot mint the private error context or choose a different output path. */
export async function persistBudgetInitializerPause(error,options,{fileSystem=fs}={}){
 const record=createBudgetInitializerPause(error,options);if(record===null)return null;
 const checkout=fileURLToPath(new URL('../../',import.meta.url)),directory=resolve(checkout,record.profile==='offroad'?'artifacts/request-budget':'reports/budget'),path=join(directory,FILE),temporary=join(directory,`.${FILE}.${record.owner.processNonce}.tmp`);
 try{
  await fileSystem.mkdir(directory,{recursive:true,mode:0o700});const s=await fileSystem.lstat(directory);
  if(!s.isDirectory()||s.isSymbolicLink()||(s.mode&0o077)!==0||await fileSystem.realpath(directory)!==directory)fail('BUDGET_INITIALIZER_PAUSE_PRIVATE_DIRECTORY_REQUIRED');
  try{await fileSystem.lstat(path);fail('BUDGET_INITIALIZER_PAUSE_ALREADY_PRESENT');}catch(e){if(e.code!=='ENOENT')throw e;}
  const f=await fileSystem.open(temporary,'wx',0o600);try{await f.writeFile(JSON.stringify(record,null,2)+'\n');await f.sync();}finally{await f.close();}
  // A rename would overwrite a competing first witness after the lstat. An
  // exclusive hard link atomically publishes these fsynced bytes or holds.
  await fileSystem.link(temporary,path);const folder=await fileSystem.open(directory,'r');try{await folder.sync();}finally{await folder.close();}
  await fileSystem.unlink(temporary);const after=await fileSystem.open(directory,'r');try{await after.sync();}finally{await after.close();}
 }catch(e){if(/^BUDGET_INITIALIZER_PAUSE_[A-Z_]+$/u.test(e?.code??''))throw e;fail('BUDGET_INITIALIZER_PAUSE_PERSISTENCE_UNCERTAIN');}
 return record;
}
