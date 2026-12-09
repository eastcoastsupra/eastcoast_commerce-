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
    'budget-artifact-runtime.mjs','budget-session.mjs','budget-producer-source.mjs','budget-git-history.mjs','budget-github-rate.mjs','budget-initializer-pause.mjs'].map(p=>`src/turn14/${p}`),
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

const clone=value=>structuredClone(value);
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const sha1=bytes=>createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const safePath=path=>typeof path==='string'&&path.length>0&&path.length<=1024&&path===path.trim()&&!/[\\\u0000-\u001f\u007f]/u.test(path)&&!path.startsWith('/')&&!/^[A-Za-z]:/u.test(path)&&path.split('/').every(p=>p&&p!=='.'&&p!=='..');
const freeze=value=>{if(value&&typeof value==='object'){Object.values(value).forEach(freeze);Object.freeze(value);}return value;};

/** Typed raw GitHub proof. The authenticated exact-head Commit response binds
 * the complete recursive Tree response; no Contents-shaped response is made
 * from local bytes, and no ready/verified flag is an input to this verifier. */
export function validateBudgetSourceTree(proof,{headSha,repository}={}){
  if(!object(proof)||Object.keys(proof).sort().join(',')!=='commit,kind,tree'||proof.kind!=='github-recursive-tree-v1'||
    !/^[a-f0-9]{40}$/u.test(headSha??'')||!Object.values(PROFILES).includes(repository)||proof.commit?.sha!==headSha||
    !/^[a-f0-9]{40}$/u.test(proof.commit?.tree?.sha??'')||proof.tree?.sha!==proof.commit.tree.sha||proof.tree.truncated!==false||
    !Array.isArray(proof.tree.tree)||proof.tree.tree.length>100000)fail('BUDGET_PRODUCER_TREE_INVALID');
  if(proof.commit.url!==undefined&&proof.commit.url!==`https://api.github.com/repos/${repository}/git/commits/${headSha}`||
    proof.tree.url!==undefined&&proof.tree.url!==`https://api.github.com/repos/${repository}/git/trees/${proof.tree.sha}`)fail('BUDGET_PRODUCER_TREE_INVALID');
  const rows=new Map();
  for(const row of proof.tree.tree){
    if(!object(row)||!safePath(row.path)||rows.has(row.path)||!/^[a-f0-9]{40}$/u.test(row.sha??'')||
      !(row.type==='tree'&&row.mode==='040000'||row.type==='blob'&&['100644','100755','120000'].includes(row.mode)||row.type==='commit'&&row.mode==='160000'))fail('BUDGET_PRODUCER_TREE_INVALID');
    rows.set(row.path,row);
  }
  return rows;
}
export function decodeBudgetTreeSourceFile(file,path,{sourceTree,headSha,repository,expectedSha256}={}){
  const rows=validateBudgetSourceTree(sourceTree,{headSha,repository}),row=rows.get(path);
  if(!safePath(path)||!object(file)||Object.keys(file).sort().join(',')!=='content,encoding,gitBlobSha1,path,size,type'||file.type!=='git-tree-local-bytes'||file.path!==path||
    file.encoding!=='base64'||typeof file.content!=='string'||!Number.isSafeInteger(file.size)||file.size<1||file.size>1000000||
    !/^[a-f0-9]{40}$/u.test(file.gitBlobSha1??'')||!/^[a-f0-9]{64}$/u.test(expectedSha256??'')||
    row?.type!=='blob'||!['100644','100755'].includes(row.mode)||row.sha!==file.gitBlobSha1||row.size!==file.size)fail('BUDGET_PRODUCER_TREE_FILE_INVALID');
  const parts=path.split('/');for(let n=1;n<parts.length;n++){const parent=rows.get(parts.slice(0,n).join('/'));if(parent?.type!=='tree'||parent.mode!=='040000')fail('BUDGET_PRODUCER_TREE_FILE_INVALID');}
  const bytes=Buffer.from(file.content,'base64');
  if(bytes.toString('base64')!==file.content||bytes.length!==file.size||sha1(bytes)!==row.sha||hash(bytes)!==expectedSha256)fail('BUDGET_PRODUCER_TREE_FILE_INVALID');
  try{const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(!Buffer.from(text).equals(bytes))fail('BUDGET_PRODUCER_TREE_FILE_INVALID');return{bytes,text,sha256:hash(bytes),gitBlobSha1:row.sha};}catch{fail('BUDGET_PRODUCER_TREE_FILE_INVALID');}
}

/** Code uses two authenticated Git GETs per exact head, plus actual Contents
 * reads for policy/host configuration. Run and Jobs metadata are always reread.
 * Cached local code must match its exact regular-blob path in that head's tree. */
export function createBudgetProducerSourceLoader({profile,repository,api,
  readLocal=path=>readFile(new URL(`../../${path}`,import.meta.url))}={}){
  if(PROFILES[profile]!==repository||typeof api!=='function'||typeof readLocal!=='function')fail('BUDGET_PRODUCER_SCOPE_INVALID');
  const localCache=new Map(),sourceCache=new Map(),trees=new Map(),definitions=new Map();
  async function local(path){
    if(!localCache.has(path))localCache.set(path,(async()=>{
      const raw=await readLocal(path);if(!Buffer.isBuffer(raw)&&!(raw instanceof Uint8Array))fail('BUDGET_PRODUCER_LOCAL_SOURCE_INVALID');const bytes=Buffer.from(raw);
      if(bytes.length<1||bytes.length>1000000)fail('BUDGET_PRODUCER_LOCAL_SOURCE_INVALID');
      try{const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);if(!Buffer.from(text).equals(bytes))fail('BUDGET_PRODUCER_LOCAL_SOURCE_INVALID');}catch{fail('BUDGET_PRODUCER_LOCAL_SOURCE_INVALID');}
      return freeze({file:{type:'git-tree-local-bytes',path,encoding:'base64',content:bytes.toString('base64'),size:bytes.length,gitBlobSha1:sha1(bytes)},expectedSha256:hash(bytes)});
    })());return localCache.get(path);
  }
  async function tree(head){
    if(!trees.has(head))trees.set(head,(async()=>{
      const commit=await api(`/repos/${repository}/git/commits/${head}`);
      if(commit?.sha!==head||!/^[a-f0-9]{40}$/u.test(commit.tree?.sha??''))fail('BUDGET_PRODUCER_TREE_INVALID');
      const value=await api(`/repos/${repository}/git/trees/${commit.tree.sha}?recursive=1`),proof={kind:'github-recursive-tree-v1',commit:clone(commit),tree:clone(value)};
      validateBudgetSourceTree(proof,{headSha:head,repository});return freeze(proof);
    })());return trees.get(head);
  }
  async function file(path,head){const key=`${head}:${path}`;if(!sourceCache.has(key)){
    const value=await api(`/repos/${repository}/contents/${path}?ref=${head}`);decodeBudgetSourceFile(value,path);sourceCache.set(key,clone(value));
  }return clone(sourceCache.get(key));}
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
    const sourceTree=await tree(run.head_sha),runtimeFiles={};
    const checked=async path=>{const value=await local(path);decodeBudgetTreeSourceFile(value.file,path,{sourceTree,headSha:run.head_sha,repository,expectedSha256:value.expectedSha256});return clone(value);};
    for(const path of [...BUDGET_RUNTIME_FILES.shared,...BUDGET_RUNTIME_FILES[profile]])runtimeFiles[path]=await checked(path);
    const entrySources={},entryExpectedSha256={};for(const path of BUDGET_PROVIDER_ENTRIES[profile][name]){const value=await checked(path);entrySources[path]=value.file;entryExpectedSha256[path]=value.expectedSha256;}
    const workflow=await checked(run.path);
    return{run,definition:clone(definition),jobs,sourcePolicy:await file('config/turn14-budget-policy.json',run.head_sha),
      sourceHost:await file('config/turn14-budget-host.json',run.head_sha),sourceTree:clone(sourceTree),runtimeFiles,entrySources,entryExpectedSha256,
      entrySource:entrySources[BUDGET_PROVIDER_ENTRIES[profile][name][0]],workflowSource:workflow.file,workflowExpectedSha256:workflow.expectedSha256};
  };
}
