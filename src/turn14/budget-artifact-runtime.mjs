import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, realpath, readFile, open, readdir, lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { validateBudgetPolicy, budgetPolicySha256, budgetDigest } from './budget-ledger-core.mjs';

const execute=promisify(execFile),runtimes=new WeakSet(),acknowledgements=new WeakSet(),receipts=new WeakSet();
const SCOPE=Object.freeze({offroad:'eastcoastsupra/East-Coast-Offroad',commerce:'eastcoastsupra/eastcoast_commerce-'});
const WORKFLOWS=Object.freeze({offroad:new Set(['bulk-intake.yml','bulk-drafts.yml','bulk-publication.yml','bulk-refresh.yml','curated-drafts.yml',
  'curated-publication.yml','curated-refresh.yml','brand-index-diagnostic.yml','gorhino-media-diagnostic.yml','inventory-pair-diagnostic.yml',
  'inventory-recovery.yml','legacy-daily-inventory.yml','legacy-eight-facts.yml','legacy-inventory-supplement.yml','live-connection.yml',
  'market-candidates.yml','selected-inventory.yml','supplier-warning-diagnostic.yml']),
  commerce:new Set(['CommerceCatalog.yml','ConnectionAudit.yml','CatalogDiscovery.yml','CommerceRecovery.yml','ImportCanary.yml','ImportMediaCheck.yml','turn14-map-dry-run.yml'])});
const FILES=Object.freeze({genesis:'anchor.json',intent:'intent.json',grant:'grant.json',checkpoint:'checkpoint.json'});
const MAX_FILE=2*1024*1024,MAX_ARCHIVE=MAX_FILE+128*1024;
const hash=s=>typeof s==='string'&&/^[a-f0-9]{64}$/u.test(s),sha=s=>typeof s==='string'&&/^[a-f0-9]{40}$/u.test(s);
const id=s=>typeof s==='string'&&/^[1-9]\d{0,19}$/u.test(s);
const text=s=>typeof s==='string'&&s.trim().length>0&&s.length<=2000;
const credential=s=>typeof s==='string'&&s.length>0&&s.length<=20000;
const digest=bytes=>createHash('sha256').update(bytes).digest('hex');
const freeze=v=>{if(v&&typeof v==='object'){Object.values(v).forEach(freeze);Object.freeze(v);}return v;};
const fail=code=>{throw Object.assign(new Error(code),{code});};
export const isBudgetArtifactRuntime=value=>runtimes.has(value);
export const isBudgetArtifactAck=value=>acknowledgements.has(value);
export const isBudgetArtifactReceipt=value=>receipts.has(value);

function artifactName(name,profile,runId=null){
  if(typeof name!=='string'||name.length>200)fail('BUDGET_ARTIFACT_NAME_INVALID');
  const m=/^eci-t14-(offroad|commerce)-(genesis|intent|grant|checkpoint)-([1-9]\d{0,19})-([a-f0-9]{32})-r(0|[1-9]\d{0,15})$/u.exec(name);
  if(!m||m[1]!==profile||runId!==null&&m[3]!==runId||m[2]==='genesis'&&m[5]!=='0')fail('BUDGET_ARTIFACT_NAME_INVALID');
  return{profile:m[1],kind:m[2],runId:m[3],nonce:m[4],revision:m[5],fileName:FILES[m[2]]};
}
function hostScope(host,policy,profile){
  if(host?.schemaVersion!==1||host.purpose!=='repository-turn14-budget-host'||host.profile!==profile||host.scopeMode!=='two-known-repositories-only'||
    host.globalAccountBudgetVerified!==false||host.externalTraffic!=='unverified')fail('BUDGET_ARTIFACT_HOST_SCOPE_INVALID');
  if(policy.enabled!==true||host.enabled!==true)fail('BUDGET_ARTIFACT_RUNTIME_DISABLED');
  const a=host.activation;
  if(a?.policySha256!==budgetPolicySha256(policy)||!hash(a.initialUsageEvidenceSha256)||!hash(a.cutoverEvidenceSha256)||
    !text(a.reviewedReference)||!Number.isSafeInteger(a.notBeforeMs)||a.notBeforeMs<0||profile==='offroad'&&!text(a.legacyRuntimeTransitionReference))fail('BUDGET_ARTIFACT_SOURCE_PIN_REQUIRED');
  return host;
}
const safeArtifact=a=>({id:a.id,name:a.name,expired:a.expired,size_in_bytes:a.size_in_bytes,
  workflow_run:{id:a.workflow_run.id,head_sha:a.workflow_run.head_sha}});
const safeRun=r=>({id:r.id,run_number:r.run_number,workflow_id:r.workflow_id,path:r.path,repository:{full_name:r.repository.full_name},
  head_branch:r.head_branch,head_sha:r.head_sha,event:r.event,run_attempt:r.run_attempt,status:r.status,conclusion:r.conclusion,
  name:r.name,display_title:r.display_title,created_at:r.created_at,updated_at:r.updated_at});
const safeDefinition=d=>({id:d.id,path:d.path,name:d.name});
function sourceFile(file,path){
  if(file?.type!=='file'||file.path!==path||file.encoding!=='base64'||typeof file.content!=='string'||!sha(file.sha)||
    !Number.isSafeInteger(file.size)||file.size<1||file.size>100000)fail('BUDGET_ARTIFACT_SOURCE_UNVERIFIED');
  try{const encoded=file.content.replace(/\s/gu,''),bytes=Buffer.from(encoded,'base64');
    if(bytes.length!==file.size||bytes.toString('base64')!==encoded||createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')!==file.sha)fail('BUDGET_ARTIFACT_SOURCE_UNVERIFIED');
    return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));}catch{fail('BUDGET_ARTIFACT_SOURCE_UNVERIFIED');}
}
const crcTable=Array.from({length:256},(_,n)=>{for(let i=0;i<8;i++)n=n&1?0xedb88320^(n>>>1):n>>>1;return n>>>0;});
function crc32(bytes){let crc=0xffffffff;for(const b of bytes)crc=crcTable[(crc^b)&255]^(crc>>>8);return(crc^0xffffffff)>>>0;}

/** Parse only the one flat JSON entry required by the protocol. No archive is
 * extracted. Bounds, local/central identity, CRC, UTF-8 and raw SHA are checked
 * before any receipt is returned, including an upload's normal readback. */
function readZip(archive,fileName){
  try{
    if(!Buffer.isBuffer(archive)||archive.length<22||archive.length>MAX_ARCHIVE)fail('BUDGET_ARTIFACT_ZIP_INVALID');
    let end=-1;for(let i=archive.length-22;i>=Math.max(0,archive.length-65557);i--)if(archive.readUInt32LE(i)===0x06054b50&&i+22+archive.readUInt16LE(i+20)===archive.length){end=i;break;}
    if(end<0||archive.readUInt16LE(end+4)!==0||archive.readUInt16LE(end+6)!==0||archive.readUInt16LE(end+8)!==1||archive.readUInt16LE(end+10)!==1)fail('BUDGET_ARTIFACT_ZIP_INVALID');
    const size=archive.readUInt32LE(end+12),central=archive.readUInt32LE(end+16);
    if(central+size!==end||archive.readUInt32LE(central)!==0x02014b50)fail('BUDGET_ARTIFACT_ZIP_INVALID');
    const flags=archive.readUInt16LE(central+8),method=archive.readUInt16LE(central+10),crc=archive.readUInt32LE(central+16),compressed=archive.readUInt32LE(central+20),rawSize=archive.readUInt32LE(central+24),
      nameLength=archive.readUInt16LE(central+28),extra=archive.readUInt16LE(central+30),comment=archive.readUInt16LE(central+32),attributes=archive.readUInt32LE(central+38),local=archive.readUInt32LE(central+42);
    const mode=attributes>>>16;
    if(flags&~0x0808||![0,8].includes(method)||rawSize<1||rawSize>MAX_FILE||compressed<1||compressed>MAX_ARCHIVE||local!==0||
      archive.readUInt16LE(central+34)!==0||central+46+nameLength+extra+comment!==end||mode!==0&&(mode&0xf000)!==0x8000)fail('BUDGET_ARTIFACT_ZIP_INVALID');
    const name=archive.subarray(central+46,central+46+nameLength).toString('utf8');
    if(name!==fileName||archive.readUInt32LE(0)!==0x04034b50||archive.readUInt16LE(6)!==flags||archive.readUInt16LE(8)!==method)fail('BUDGET_ARTIFACT_ZIP_INVALID');
    const localName=archive.readUInt16LE(26),localExtra=archive.readUInt16LE(28),start=30+localName+localExtra;
    if(archive.subarray(30,30+localName).toString('utf8')!==fileName||start+compressed>central)fail('BUDGET_ARTIFACT_ZIP_INVALID');
    const tail=archive.subarray(start+compressed,central);
    if(flags&8){const offset=tail.length===16&&tail.readUInt32LE(0)===0x08074b50?4:tail.length===12?0:-1;
      if(offset<0||tail.readUInt32LE(offset)!==crc||tail.readUInt32LE(offset+4)!==compressed||tail.readUInt32LE(offset+8)!==rawSize)fail('BUDGET_ARTIFACT_ZIP_INVALID');
    }else if(tail.length!==0||archive.readUInt32LE(14)!==crc||archive.readUInt32LE(18)!==compressed||archive.readUInt32LE(22)!==rawSize)fail('BUDGET_ARTIFACT_ZIP_INVALID');
    const encoded=archive.subarray(start,start+compressed),bytes=method===0?encoded:inflateRawSync(encoded,{maxOutputLength:MAX_FILE});
    if(bytes.length!==rawSize||crc32(bytes)!==crc)fail('BUDGET_ARTIFACT_ZIP_INVALID');
    const value=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);return{files:{[fileName]:value},fileSha256:{[fileName]:digest(bytes)},archiveSha256:digest(archive)};
  }catch{fail('BUDGET_ARTIFACT_ZIP_INVALID');}
}

/** A receipt authenticates raw server artifact/config/identity only. An upload
 * ACK additionally proves this runtime's exact private pending bytes received
 * a durable server acknowledgement. Neither is quota authority: the backend
 * must independently verify producer critical-code closure, Jobs and protocol
 * payload/nonce/high-water ancestry before accepting any INTENT or GRANT. */
export async function createBudgetArtifactRuntime({env:inputEnv=process.env,repository,profile,policy:inputPolicy,hostConfig,
  fetcher=globalThis.fetch,artifactClientFactory=null,githubGet=null,runCommand=execute,temporaryRoot=tmpdir()}={}){
  if(SCOPE[profile]!==repository||typeof fetcher!=='function'||typeof runCommand!=='function')fail('BUDGET_ARTIFACT_SCOPE_INVALID');
  const env={...inputEnv},policy=validateBudgetPolicy(inputPolicy),host=hostScope(structuredClone(hostConfig),policy,profile);
  if(env.GITHUB_ACTIONS!=='true'||env.GITHUB_REPOSITORY!==repository||env.GITHUB_REF!=='refs/heads/main'||env.GITHUB_RUN_ATTEMPT!=='1'||
    !id(env.GITHUB_RUN_ID)||!sha(env.GITHUB_SHA)||!credential(env.GITHUB_TOKEN)||!credential(env.ACTIONS_RUNTIME_TOKEN)||!text(env.ACTIONS_RESULTS_URL)||!isAbsolute(env.RUNNER_TEMP??''))fail('BUDGET_ARTIFACT_RUNTIME_CONTEXT_REQUIRED');
  let results;try{results=new URL(env.ACTIONS_RESULTS_URL);}catch{fail('BUDGET_ARTIFACT_RUNTIME_CONTEXT_REQUIRED');}
  if(results.protocol!=='https:'||results.username||results.password||results.hash||!/(?:^|\.)actions\.githubusercontent\.com$/u.test(results.hostname))fail('BUDGET_ARTIFACT_RUNTIME_CONTEXT_REQUIRED');
  const delegatedErrors=new WeakSet();let metadataRequests=0,archiveDownloads=0,sdkUploadInvocations=0;
  const secrets=Object.entries(env).filter(([k,v])=>typeof v==='string'&&v.length&&/TOKEN|SECRET|PASSWORD|API_KEY/iu.test(k)).map(([,v])=>v);
  const inspect=files=>{for(const value of Object.values(files))if(secrets.some(secret=>value.includes(secret)))fail('BUDGET_ARTIFACT_PRIVATE_VALUE_REJECTED');};
  async function api(path){
    metadataRequests++;
    if(!path.startsWith(`/repos/${repository}/`)||/[\r\n#]/u.test(path))fail('BUDGET_ARTIFACT_API_SCOPE_INVALID');
    if(githubGet!==null){if(typeof githubGet!=='function')fail('BUDGET_ARTIFACT_SCOPE_INVALID');try{return await githubGet(path);}catch(error){if(error&&typeof error==='object')delegatedErrors.add(error);throw error;}}
    let response;try{response=await fetcher(`https://api.github.com${path}`,{method:'GET',headers:{authorization:`Bearer ${env.GITHUB_TOKEN}`,accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28'},redirect:'error',signal:AbortSignal.timeout(30000)});}catch{fail('BUDGET_ARTIFACT_METADATA_UNAVAILABLE');}
    if(!response?.ok)fail('BUDGET_ARTIFACT_METADATA_UNAVAILABLE');try{return await response.json();}catch{fail('BUDGET_ARTIFACT_METADATA_UNAVAILABLE');}
  }
  // Exact-head source bytes are immutable. Reuse their positively authenticated
  // proof within this runtime; run liveness and artifact membership remain
  // fresh reads, and the backend separately rechecks enabled main policy.
  const authenticatedSources=new Map(),authenticatedDefinitions=new Map(),verifiedArchives=new Map();
  async function authenticate(runId,current=false){
    const run=await api(`/repos/${repository}/actions/runs/${runId}`);
    if(!Number.isSafeInteger(run?.id)||run.id<1||String(run.id)!==runId||!Number.isSafeInteger(run.workflow_id)||run.workflow_id<1||
      !Number.isSafeInteger(run.run_number)||run.run_number<1||run.repository?.full_name!==repository||run.head_branch!=='main'||run.run_attempt!==1||!sha(run.head_sha)||
      !['workflow_dispatch','schedule','push'].includes(run.event)||typeof run.path!=='string'||!run.path.startsWith('.github/workflows/')||
      !WORKFLOWS[profile].has(run.path.slice('.github/workflows/'.length))||run.name!==run.display_title||!text(run.name)||run.name.length>400||
      !Number.isFinite(Date.parse(run.created_at))||!Number.isFinite(Date.parse(run.updated_at))||Date.parse(run.updated_at)<Date.parse(run.created_at)||
      (current?(run.status!=='in_progress'||run.conclusion!==null||run.head_sha!==env.GITHUB_SHA):
        (run.status!=='completed'||!['success','failure','cancelled','timed_out'].includes(run.conclusion))))fail('BUDGET_ARTIFACT_RUN_UNVERIFIED');
    if(!authenticatedDefinitions.has(run.workflow_id))authenticatedDefinitions.set(run.workflow_id,await api(`/repos/${repository}/actions/workflows/${run.workflow_id}`));
    const definition=authenticatedDefinitions.get(run.workflow_id);
    if(!Number.isSafeInteger(definition.id)||definition.id<1||definition.id!==run.workflow_id||definition.path!==run.path||!text(definition.name)||
      current&&(definition.name!==env.GITHUB_WORKFLOW||definition.state!=='active'))fail('BUDGET_ARTIFACT_WORKFLOW_UNVERIFIED');
    if(!authenticatedSources.has(run.head_sha)){
      const sourcePolicy=validateBudgetPolicy(sourceFile(await api(`/repos/${repository}/contents/config/turn14-budget-policy.json?ref=${run.head_sha}`),'config/turn14-budget-policy.json'));
      const sourceHost=hostScope(sourceFile(await api(`/repos/${repository}/contents/config/turn14-budget-host.json?ref=${run.head_sha}`),'config/turn14-budget-host.json'),sourcePolicy,profile);
      authenticatedSources.set(run.head_sha,freeze({sourcePolicy,sourceHost}));
    }
    const {sourcePolicy,sourceHost}=authenticatedSources.get(run.head_sha);
    if(budgetPolicySha256(sourcePolicy)!==budgetPolicySha256(policy)||sourceHost.activation.initialUsageEvidenceSha256!==host.activation.initialUsageEvidenceSha256||
      sourceHost.activation.cutoverEvidenceSha256!==host.activation.cutoverEvidenceSha256||current&&(budgetDigest(sourcePolicy)!==budgetDigest(policy)||budgetDigest(sourceHost)!==budgetDigest(host)))fail('BUDGET_ARTIFACT_SOURCE_UNVERIFIED');
    return{run:safeRun(run),workflowDefinition:safeDefinition(definition)};
  }
  const current=await authenticate(env.GITHUB_RUN_ID,true);
  const checkout=await realpath(fileURLToPath(new URL('../../',import.meta.url))),temporary=await realpath(temporaryRoot),runner=await realpath(env.RUNNER_TEMP);
  const within=relative(checkout,temporary);if(within===''||within!=='..'&&!within.startsWith(`..${sep}`)&&!isAbsolute(within))fail('BUDGET_ARTIFACT_CACHE_OUTSIDE_CHECKOUT_REQUIRED');
  const directory=await mkdtemp(join(temporary,'eci-budget-artifacts-'));
  const packagePath=join(runner,'budget-tools/node_modules/@actions/artifact');
  let packageReal,manifest;try{packageReal=await realpath(packagePath);manifest=JSON.parse(await readFile(join(packageReal,'package.json'),'utf8'));}catch{fail('BUDGET_ARTIFACT_SDK_REQUIRED');}
  let entry;try{entry=await realpath(join(packageReal,'lib/artifact.js'));}catch{fail('BUDGET_ARTIFACT_SDK_REQUIRED');}
  if(packageReal!==resolve(packagePath)||manifest.name!=='@actions/artifact'||manifest.version!=='2.3.2'||manifest.main!=='lib/artifact.js'||entry!==join(packageReal,'lib/artifact.js'))fail('BUDGET_ARTIFACT_SDK_UNVERIFIED');
  let client;try{client=artifactClientFactory?await artifactClientFactory({packagePath:packageReal}):new(createRequire(import.meta.url)(entry).DefaultArtifactClient)();}catch{fail('BUDGET_ARTIFACT_SDK_REQUIRED');}
  if(typeof client?.uploadArtifact!=='function')fail('BUDGET_ARTIFACT_SDK_UNVERIFIED');
  const commandEnv={PATH:env.PATH??process.env.PATH,LANG:'C',GH_HOST:'github.com',GH_TOKEN:env.GITHUB_TOKEN,GITHUB_TOKEN:env.GITHUB_TOKEN,
    GH_CONFIG_DIR:directory,GH_PROMPT_DISABLED:'1'};
  const pending=new Map(),serverDigests=new WeakMap();let stopped=null,serialized=Promise.resolve();
  async function artifacts(runId){
    const all=[],seen=new Set();let total=null;
    for(let page=1;page<=10;page++){
      const result=await api(`/repos/${repository}/actions/runs/${runId}/artifacts?per_page=100&page=${page}`);
      if(!Array.isArray(result?.artifacts)||!Number.isSafeInteger(result.total_count)||result.total_count<0||result.total_count>1000||
        result.artifacts.length>100||total!==null&&total!==result.total_count)fail('BUDGET_ARTIFACT_LIST_UNVERIFIED');
      total=result.total_count;
      for(const a of result.artifacts){if(!Number.isSafeInteger(a?.id)||a.id<1||seen.has(a.id))fail('BUDGET_ARTIFACT_LIST_UNVERIFIED');seen.add(a.id);all.push(a);}
      if(all.length===total)return all;if(all.length>total||result.artifacts.length!==100)fail('BUDGET_ARTIFACT_LIST_UNVERIFIED');
    }fail('BUDGET_ARTIFACT_LIST_UNVERIFIED');
  }
  function member(list,name,run,artifactId=null){
    const matches=list.filter(a=>a.name===name);
    if(matches.length!==1)fail(matches.length?'BUDGET_ARTIFACT_MEMBERSHIP_AMBIGUOUS':'BUDGET_ARTIFACT_MEMBERSHIP_MISSING');
    const a=matches[0];if(a.expired!==false||!Number.isSafeInteger(a.size_in_bytes)||a.size_in_bytes<1||a.size_in_bytes>MAX_ARCHIVE||
      String(a.workflow_run?.id)!==String(run.id)||a.workflow_run?.head_sha!==run.head_sha||artifactId!==null&&String(a.id)!==String(artifactId))fail('BUDGET_ARTIFACT_MEMBERSHIP_UNVERIFIED');
    if(a.digest!==undefined&&a.digest!==null&&!/^sha256:[a-f0-9]{64}$/u.test(a.digest))fail('BUDGET_ARTIFACT_MEMBERSHIP_UNVERIFIED');
    const result=safeArtifact(a);serverDigests.set(result,a.digest??null);return result;
  }
  async function download(a,fileName){
    const cached=verifiedArchives.get(a.id);
    const serverDigest=serverDigests.get(a);
    if(cached){if(cached.fileName!==fileName||cached.serverDigest!==serverDigest||JSON.stringify(cached.artifact)!==JSON.stringify(a))fail('BUDGET_ARTIFACT_IMMUTABLE_IDENTITY_CHANGED');return cached.value;}
    archiveDownloads++;let bytes;try{const result=await runCommand('gh',['api',`repos/${repository}/actions/artifacts/${a.id}/zip`,'--method','GET','--hostname','github.com'],
      {env:commandEnv,encoding:'buffer',timeout:120000,maxBuffer:MAX_ARCHIVE});bytes=result?.stdout;}catch{fail('BUDGET_ARTIFACT_DOWNLOAD_UNAVAILABLE');}
    if(!Buffer.isBuffer(bytes)||bytes.length!==a.size_in_bytes)fail('BUDGET_ARTIFACT_ARCHIVE_SIZE_MISMATCH');
    const value=freeze(readZip(bytes,fileName));if(serverDigest!==null&&serverDigest!==`sha256:${value.archiveSha256}`)fail('BUDGET_ARTIFACT_ACK_DIGEST_MISMATCH');inspect(value.files);verifiedArchives.set(a.id,{fileName,artifact:structuredClone(a),serverDigest,value});return value;
  }
  async function read({runId,name,artifactId=null,fileNames}={}){
    if(!id(runId))fail('BUDGET_ARTIFACT_RUN_UNVERIFIED');const parsed=artifactName(name,profile,runId);
    if(!Array.isArray(fileNames)||fileNames.length!==1||fileNames[0]!==parsed.fileName||artifactId!==null&&!(Number.isSafeInteger(artifactId)&&artifactId>0||id(artifactId)))fail('BUDGET_ARTIFACT_FILES_INVALID');
    const authenticated=runId===env.GITHUB_RUN_ID?await authenticate(runId,true):await authenticate(runId,false);
    const a=member(await artifacts(runId),name,authenticated.run,artifactId),value=await download(a,parsed.fileName);
    const receipt=freeze({...value,artifact:a,artifactId:String(a.id),run:authenticated.run,workflowDefinition:authenticated.workflowDefinition,uploadReconciled:false});
    receipts.add(receipt);return receipt;
  }
  async function readInitializerPause({runId,artifactId}={}){
    if(!id(runId)||!(Number.isSafeInteger(artifactId)&&artifactId>0||id(artifactId)))fail('BUDGET_ARTIFACT_RUN_UNVERIFIED');
    const name=`eci-t14-${profile}-initializer-pause-${runId}`,authenticated=await authenticate(runId,false);
    const a=member(await artifacts(runId),name,authenticated.run,artifactId),value=await download(a,'github-control-pause.json');
    const receipt=freeze({...value,artifact:a,artifactId:String(a.id),run:authenticated.run,workflowDefinition:authenticated.workflowDefinition,uploadReconciled:false});
    receipts.add(receipt);return receipt;
  }
  const runtime=Object.freeze({
    async upload({name,files,expectedSha256=null}={}){
      const task=serialized.then(async()=>{
        if(stopped)throw stopped;const parsed=artifactName(name,profile,env.GITHUB_RUN_ID);
        if(!files||typeof files!=='object'||Array.isArray(files)||Object.keys(files).length!==1||Object.keys(files)[0]!==parsed.fileName||typeof files[parsed.fileName]!=='string')fail('BUDGET_ARTIFACT_FILES_INVALID');
        const value=files[parsed.fileName],bytes=Buffer.from(value,'utf8');
        if(bytes.length<1||bytes.length>MAX_FILE||new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)!==value)fail('BUDGET_ARTIFACT_FILES_INVALID');
        const fileSha=digest(bytes);if(expectedSha256!==null&&(typeof expectedSha256==='string'?expectedSha256!==fileSha:
          !expectedSha256||Object.keys(expectedSha256).length!==1||expectedSha256[parsed.fileName]!==fileSha))fail('BUDGET_ARTIFACT_EXPECTED_HASH_MISMATCH');
        inspect(files);await authenticate(env.GITHUB_RUN_ID,true);
        const list=await artifacts(env.GITHUB_RUN_ID);
        if(pending.has(name)||list.some(a=>a.name===name))fail('BUDGET_ARTIFACT_NAME_ALREADY_USED');
        const pairs=new Set(),extras=[];
        for(const a of list){let n;try{n=artifactName(a.name,profile,env.GITHUB_RUN_ID);}catch{continue;}
          if(n.kind==='intent'||n.kind==='grant')pairs.add(`${n.nonce}:${n.revision}`);else extras.push(a.name);}
        if(parsed.kind==='intent'||parsed.kind==='grant'){pairs.add(`${parsed.nonce}:${parsed.revision}`);if(pairs.size>64)fail('BUDGET_ARTIFACT_RUN_LIMIT');}
        else if(extras.length>=4)fail('BUDGET_ARTIFACT_RUN_LIMIT');
        const root=await mkdtemp(join(directory,'upload-')),path=join(root,parsed.fileName),f=await open(path,'wx',0o600);
        try{await f.writeFile(bytes);await f.sync();}finally{await f.close();}const folder=await open(root,'r');try{await folder.sync();}finally{await folder.close();}
        if((await readdir(root)).length!==1||(await lstat(path)).isSymbolicLink())fail('BUDGET_ARTIFACT_FILES_INVALID');
        pending.set(name,{fileName:parsed.fileName,fileSha256:fileSha});let sdkAck=null,lost=false;
        try{sdkUploadInvocations++;sdkAck=await client.uploadArtifact(name,[path],root,{retentionDays:90,compressionLevel:6});}
        catch{lost=true;}
        if(!lost&&(!Number.isSafeInteger(sdkAck?.id)||sdkAck.id<1))lost=true;
        const actual=member(await artifacts(env.GITHUB_RUN_ID),name,current.run,lost?null:sdkAck.id);
        if(!lost&&sdkAck.size!==undefined&&sdkAck.size!==actual.size_in_bytes)fail('BUDGET_ARTIFACT_ACK_SIZE_MISMATCH');
        const downloaded=await download(actual,parsed.fileName);
        if(downloaded.fileSha256[parsed.fileName]!==fileSha||downloaded.files[parsed.fileName]!==value)fail('BUDGET_ARTIFACT_ACK_CONTENT_MISMATCH');
        if(!lost&&sdkAck.digest!==undefined){const sdkDigest=typeof sdkAck.digest==='string'?sdkAck.digest.replace(/^sha256:/u,''):null;
          if(!hash(sdkDigest)||sdkDigest!==downloaded.archiveSha256)fail('BUDGET_ARTIFACT_ACK_DIGEST_MISMATCH');}
        const ack=freeze({...downloaded,artifact:actual,artifactId:String(actual.id),run:current.run,workflowDefinition:current.workflowDefinition,uploadReconciled:lost});
        acknowledgements.add(ack);receipts.add(ack);pending.delete(name);return ack;
      }).catch(error=>{if(delegatedErrors.has(error)){stopped=error;throw error;}stopped=Object.assign(new Error(/^BUDGET_[A-Z_]+$/u.test(error?.code??'')?error.code:'BUDGET_ARTIFACT_RUNTIME_STOPPED'),
        {code:/^BUDGET_[A-Z_]+$/u.test(error?.code??'')?error.code:'BUDGET_ARTIFACT_RUNTIME_STOPPED'});throw stopped;});
      serialized=task.catch(()=>{});return task;
    },read,readInitializerPause,metrics:()=>({metadataRequests,archiveDownloads,sdkUploadInvocations}),provenance:freeze(current),
  });
  runtimes.add(runtime);return runtime;
}
