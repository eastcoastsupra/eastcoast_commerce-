import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const PROFILES=Object.freeze({offroad:'eastcoastsupra/East-Coast-Offroad',commerce:'eastcoastsupra/eastcoast_commerce-'});
export const BUDGET_PROVIDER_ENTRIES=Object.freeze({
  offroad:Object.freeze({'bulk-intake.yml':['scripts/bulk-intake.mjs'],'bulk-drafts.yml':['scripts/stage-bulk-drafts.mjs'],
    'bulk-publication.yml':['scripts/publish-bulk-products.mjs'],'bulk-refresh.yml':['scripts/refresh-bulk-products.mjs'],
    'curated-drafts.yml':['scripts/stage-curated-drafts.mjs'],'curated-publication.yml':['scripts/publish-curated-products.mjs'],
    'curated-refresh.yml':['scripts/refresh-curated-products.mjs'],'brand-index-diagnostic.yml':['scripts/diagnose-brand-index.mjs'],
    'gorhino-media-diagnostic.yml':['scripts/review-gorhino-media.mjs'],'inventory-pair-diagnostic.yml':['scripts/diagnose-inventory-pair.mjs'],
    'inventory-recovery.yml':['scripts/assess-inventory-recovery.mjs'],'legacy-daily-inventory.yml':['scripts/run-legacy-daily-inventory.mjs'],
    'legacy-eight-facts.yml':['scripts/review-legacy-eight-facts.mjs'],'legacy-inventory-supplement.yml':['scripts/run-legacy-inventory-supplement.mjs'],
    'live-connection.yml':['scripts/verify-live-connection.mjs'],'market-candidates.yml':['scripts/review-market-candidates.mjs'],
    'selected-inventory.yml':['scripts/run-cohort-inventory.mjs'],'supplier-warning-diagnostic.yml':['scripts/review-supplier-warnings.mjs']}),
  commerce:Object.freeze({'CommerceCatalog.yml':['scripts/SyncCommerce.mjs'],'ConnectionAudit.yml':['scripts/AuditConnections.mjs'],
    'CatalogDiscovery.yml':['scripts/DiscoverContracts.mjs'],'CommerceRecovery.yml':['scripts/SyncCommerce.mjs'],
    'ImportCanary.yml':['scripts/InspectImportMedia.mjs','scripts/SyncCommerce.mjs'],
    'ImportMediaCheck.yml':['scripts/InspectImportMedia.mjs'],'turn14-map-dry-run.yml':['scripts/SyncCommerce.mjs']})
});
export const BUDGET_RUNTIME_FILES=Object.freeze({
  shared:['budget-ledger-core.mjs','budget-ledger-store.mjs','budget-anchor-core.mjs','budget-actions-store.mjs',
    'budget-artifact-runtime.mjs','budget-session.mjs','budget-producer-source.mjs','budget-git-history.mjs'].map(p=>`src/turn14/${p}`),
  offroad:['src/turn14/budget-host.mjs','src/turn14/client.mjs','src/turn14/request-lane.mjs'],
  commerce:['src/turn14/commerce-budget-host.js','src/turn14/physical-budget.js','src/turn14/client.js','src/turn14/request-lane.js','src/lib/http.js']
});
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const id=x=>typeof x==='string'&&/^[1-9]\d{0,19}$/u.test(x);
const fail=code=>{throw Object.assign(new Error(code),{code});};
export function decodeBudgetSourceFile(file,path){
  if(file?.type!=='file'||file.path!==path||file.encoding!=='base64'||typeof file.content!=='string'||
    !/^[a-f0-9]{40}$/u.test(file.sha??'')||!Number.isSafeInteger(file.size)||file.size<1||file.size>1000000)fail('BUDGET_PRODUCER_SOURCE_INVALID');
  const encoded=file.content.replace(/\s/gu,''),bytes=Buffer.from(encoded,'base64');
  if(bytes.toString('base64')!==encoded||bytes.length!==file.size||createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')!==file.sha)fail('BUDGET_PRODUCER_SOURCE_INVALID');
  try{return{bytes,text:new TextDecoder('utf-8',{fatal:true}).decode(bytes),sha256:hash(bytes)};}catch{fail('BUDGET_PRODUCER_SOURCE_INVALID');}
}

/** Raw header evidence, never a ready flag. The Actions-backed store must
 * validate each payload/source/Jobs contract before a raw artifact is authority.
 * Immutable source responses cache by exact head; run/Jobs state is re-read. */
export function createBudgetProducerSourceLoader({profile,repository,api,
  readLocal=path=>readFile(new URL(`../../${path}`,import.meta.url))}={}){
  if(PROFILES[profile]!==repository||typeof api!=='function'||typeof readLocal!=='function')fail('BUDGET_PRODUCER_SCOPE_INVALID');
  const expected=new Map(),sourceCache=new Map(),definitions=new Map();
  async function localHash(path){if(!expected.has(path))expected.set(path,hash(await readLocal(path)));return expected.get(path);}
  async function file(path,head){const key=`${head}:${path}`;if(!sourceCache.has(key)){
    const value=await api(`/repos/${repository}/contents/${path}?ref=${head}`);decodeBudgetSourceFile(value,path);sourceCache.set(key,value);
  }return structuredClone(sourceCache.get(key));}
  return async function loadProducerHeader(runId){
    if(!id(runId))fail('BUDGET_PRODUCER_RUN_INVALID');
    const run=await api(`/repos/${repository}/actions/runs/${runId}`),name=run.path?.replace(/^\.github\/workflows\//u,'');
    if(String(run.id)!==runId||run.repository?.full_name!==repository||run.head_branch!=='main'||run.run_attempt!==1||
      !/^[a-f0-9]{40}$/u.test(run.head_sha??'')||!BUDGET_PROVIDER_ENTRIES[profile][name]||
      !['workflow_dispatch','schedule','push'].includes(run.event)||!Number.isSafeInteger(run.workflow_id))fail('BUDGET_PRODUCER_RUN_INVALID');
    if(!definitions.has(name))definitions.set(name,await api(`/repos/${repository}/actions/workflows/${name}`));
    const definition=definitions.get(name);if(definition.id!==run.workflow_id||definition.path!==run.path)fail('BUDGET_PRODUCER_DEFINITION_INVALID');
    const jobs=await api(`/repos/${repository}/actions/runs/${runId}/jobs?filter=all&per_page=100`);
    if(!Array.isArray(jobs.jobs)||jobs.total_count!==jobs.jobs.length||jobs.jobs.length>10)fail('BUDGET_PRODUCER_JOBS_INCOMPLETE');
    const runtimeFiles={};
    for(const path of [...BUDGET_RUNTIME_FILES.shared,...BUDGET_RUNTIME_FILES[profile]])runtimeFiles[path]={file:await file(path,run.head_sha),expectedSha256:await localHash(path)};
    const entrySources={},entryExpectedSha256={};for(const path of BUDGET_PROVIDER_ENTRIES[profile][name]){entrySources[path]=await file(path,run.head_sha);entryExpectedSha256[path]=await localHash(path);}
    return{run,definition:structuredClone(definition),jobs,sourcePolicy:await file('config/turn14-budget-policy.json',run.head_sha),
      sourceHost:await file('config/turn14-budget-host.json',run.head_sha),runtimeFiles,entrySources,entryExpectedSha256,
      entrySource:entrySources[BUDGET_PROVIDER_ENTRIES[profile][name][0]],workflowSource:await file(run.path,run.head_sha),workflowExpectedSha256:await localHash(run.path)};
  };
}
