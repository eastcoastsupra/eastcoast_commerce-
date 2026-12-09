import { mkdtemp, mkdir, writeFile, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { budgetPolicySha256 } from '../../src/turn14/budget-ledger-core.mjs';
import { createBudgetArtifactRuntime } from '../../src/turn14/budget-artifact-runtime.mjs';

const sha256=b=>createHash('sha256').update(b).digest('hex');
const crcTable=Array.from({length:256},(_,n)=>{for(let i=0;i<8;i++)n=n&1?0xedb88320^(n>>>1):n>>>1;return n>>>0;});
const crc=b=>{let n=0xffffffff;for(const v of b)n=crcTable[(n^v)&255]^(n>>>8);return(n^0xffffffff)>>>0;};
export function artifactZip(name,text,{descriptor=true,stored=false,mode=0x81a4}={}){
  const raw=Buffer.from(text,'utf8'),data=stored?raw:deflateRawSync(raw),filename=Buffer.from(name),method=stored?0:8,flags=0x0800|(descriptor?8:0),checksum=crc(raw);
  const local=Buffer.alloc(30);local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt16LE(flags,6);local.writeUInt16LE(method,8);local.writeUInt16LE(filename.length,26);
  if(!descriptor){local.writeUInt32LE(checksum,14);local.writeUInt32LE(data.length,18);local.writeUInt32LE(raw.length,22);}
  const dd=Buffer.alloc(descriptor?16:0);if(descriptor){dd.writeUInt32LE(0x08074b50);dd.writeUInt32LE(checksum,4);dd.writeUInt32LE(data.length,8);dd.writeUInt32LE(raw.length,12);}
  const central=Buffer.alloc(46);central.writeUInt32LE(0x02014b50);central.writeUInt16LE(0x0314,4);central.writeUInt16LE(20,6);central.writeUInt16LE(flags,8);central.writeUInt16LE(method,10);
  central.writeUInt32LE(checksum,16);central.writeUInt32LE(data.length,20);central.writeUInt32LE(raw.length,24);central.writeUInt16LE(filename.length,28);central.writeUInt32LE((mode<<16)>>>0,38);
  const end=Buffer.alloc(22),offset=local.length+filename.length+data.length+dd.length;end.writeUInt32LE(0x06054b50);end.writeUInt16LE(1,8);end.writeUInt16LE(1,10);
  end.writeUInt32LE(central.length+filename.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([local,filename,data,dd,central,filename,end]);
}
const source=(path,value)=>{const b=Buffer.from(JSON.stringify(value)+'\n');return{path,type:'file',encoding:'base64',size:b.length,
  content:b.toString('base64'),sha:createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex')};};
const clone=v=>structuredClone(v);

export async function artifactRuntimeFixture({profile='offroad'}={}){
  const root=await mkdtemp(join(tmpdir(),'eci-artifact-runtime-test-')),runner=join(root,'runner'),packagePath=join(runner,'budget-tools/node_modules/@actions/artifact');
  await mkdir(join(packagePath,'lib'),{recursive:true});await writeFile(join(packagePath,'package.json'),JSON.stringify({name:'@actions/artifact',version:'2.3.2',main:'lib/artifact.js'}));
  await writeFile(join(packagePath,'lib/artifact.js'),'module.exports={};\n');
  const repository=profile==='offroad'?'eastcoastsupra/East-Coast-Offroad':'eastcoastsupra/eastcoast_commerce-';
  const policy=JSON.parse(await readFile(new URL('../../config/turn14-budget-policy.json',import.meta.url),'utf8').catch(()=>readFile('config/turn14-budget-policy.json','utf8')));policy.enabled=true;
  const hostConfig={schemaVersion:1,purpose:'repository-turn14-budget-host',enabled:true,profile,scopeMode:'two-known-repositories-only',externalTraffic:'unverified',globalAccountBudgetVerified:false,
    activation:{policySha256:budgetPolicySha256(policy),initialUsageEvidenceSha256:'e'.repeat(64),cutoverEvidenceSha256:'f'.repeat(64),reviewedReference:'SYNTHETIC OFFLINE runtime source proof',notBeforeMs:0,
      legacyRuntimeTransitionReference:'SYNTHETIC OFFLINE strict runtime transition'}};
  const workflowName=profile==='offroad'?'Stage ranked Offroad draft shard':'Sync East Coast Commerce Catalog',workflowPath=profile==='offroad'?'.github/workflows/bulk-drafts.yml':'.github/workflows/CommerceCatalog.yml';
  const env={PATH:process.env.PATH,GITHUB_ACTIONS:'true',GITHUB_REPOSITORY:repository,GITHUB_REF:'refs/heads/main',GITHUB_RUN_ATTEMPT:'1',
    GITHUB_RUN_ID:'1000',GITHUB_SHA:'a'.repeat(40),GITHUB_WORKFLOW:workflowName,GITHUB_TOKEN:'synthetic-gh-credential',
    ACTIONS_RUNTIME_TOKEN:'synthetic-actions-credential',ACTIONS_RESULTS_URL:'https://results-receiver.actions.githubusercontent.com/',RUNNER_TEMP:runner};
  const run={id:1000,run_number:10,repository:{full_name:repository},path:workflowPath,workflow_id:99,head_branch:'main',head_sha:env.GITHUB_SHA,
    run_attempt:1,event:'workflow_dispatch',status:'in_progress',conclusion:null,name:workflowName,display_title:workflowName,
    created_at:'2026-12-09T12:00:00Z',updated_at:'2026-12-09T12:01:00Z'};
  const definition={id:99,name:workflowName,path:workflowPath,state:'active'},runs=new Map([['1000',run]]),artifacts=[],archives=new Map(),fetchCalls=[],downloadCalls=[],sdkCalls=[],factoryCalls=[];
  const patches=[],failures=[];let nextId=5000,ackPatch=null,zipPatch=null;
  const name=(kind='intent',revision=1,runId='1000',nonce='c'.repeat(32))=>`eci-t14-${profile}-${kind}-${runId}-${nonce}-r${revision}`;
  function commit(name,filename,text,{runId='1000',zipOptions={}}={}){
    let archive=artifactZip(filename,text,zipOptions);if(zipPatch)archive=zipPatch(archive);
    const r=runs.get(String(runId)),a={id:nextId++,name,expired:false,size_in_bytes:archive.length,workflow_run:{id:Number(runId),head_sha:r.head_sha}};
    artifacts.push(a);archives.set(a.id,archive);return a;
  }
  const fetcher=async(url,options)=>{
    const u=new URL(url);assertScope(u,repository);if(options.method!=='GET'||options.redirect!=='error'||options.headers.authorization!==`Bearer ${env.GITHUB_TOKEN}`)throw Error('Unexpected metadata transport');
    fetchCalls.push({path:u.pathname+u.search,method:options.method});const p=u.pathname.slice(`/repos/${repository}`.length);let body;
    const runId=/^\/actions\/runs\/([1-9]\d*)(?:\/|$)/u.exec(p)?.[1];
    if(p.endsWith('/artifacts')){const page=Number(u.searchParams.get('page')),rows=artifacts.filter(a=>String(a.workflow_run.id)===runId);body={total_count:rows.length,artifacts:clone(rows.slice((page-1)*100,page*100))};}
    else if(runId)body=clone(runs.get(runId));
    else if(p.startsWith('/actions/workflows/'))body=clone(definition);
    else if(p==='/contents/config/turn14-budget-policy.json')body=source('config/turn14-budget-policy.json',policy);
    else if(p==='/contents/config/turn14-budget-host.json')body=source('config/turn14-budget-host.json',hostConfig);
    else throw Error('Unreviewed fake-GitHub path');
    for(const patch of patches)if((u.pathname+u.search).includes(patch.path))body=patch.change(clone(body));
    return{ok:true,status:200,json:async()=>body};
  };
  const artifactClientFactory=async value=>{factoryCalls.push(value);return{async uploadArtifact(n,files,directory,options){
    const bytes=await readFile(files[0],'utf8');sdkCalls.push({name:n,files,directory,options,bytes,fileMode:(await stat(files[0])).mode&0o777,directoryMode:(await stat(directory)).mode&0o777});
    const fail=failures.shift();if(fail==='before')throw Error('synthetic-gh-credential MUST NOT LEAK');
    const a=commit(n,files[0].split('/').at(-1),bytes,{runId:env.GITHUB_RUN_ID});
    if(fail==='duplicate')artifacts.push({...a,id:nextId++});
    if(fail==='after')throw Error('synthetic-actions-credential MUST NOT LEAK');
    const ack={id:a.id,size:a.size_in_bytes,digest:sha256(archives.get(a.id))};return ackPatch?ackPatch(ack):ack;
  }};};
  const runCommand=async(command,args,options)=>{
    if(command!=='gh'||args[0]!=='api'||args[1].startsWith(`repos/${repository}/actions/artifacts/`)!==true||
      args.slice(-4).join(' ')!=='--method GET --hostname github.com'||options.env.GH_TOKEN!==env.GITHUB_TOKEN)throw Error('Unexpected archive command');
    if(args.some(a=>a.includes(env.GITHUB_TOKEN)||a.includes(env.ACTIONS_RUNTIME_TOKEN)))throw Error('Credentials entered command arguments');
    downloadCalls.push({command,args:clone(args)});const id=Number(/\/artifacts\/(\d+)\/zip$/u.exec(args[1])?.[1]);
    if(!archives.has(id))throw Error('Missing fake archive');return{stdout:archives.get(id)};
  };
  return{root,runner,packagePath,repository,profile,policy,hostConfig,env,run,definition,runs,artifacts,archives,fetchCalls,sdkCalls,factoryCalls,downloadCalls,name,commit,
    options:{env,repository,profile,policy,hostConfig,fetcher,artifactClientFactory,runCommand,temporaryRoot:root},
    create(extra={}){return createBudgetArtifactRuntime({...this.options,...extra});},
    failUpload(kind){failures.push(kind);},patch(path,change){patches.push({path,change});},patchAck(fn){ackPatch=fn;},patchZip(fn){zipPatch=fn;},
    historical(id,extra={}){const r={...clone(run),id:Number(id),run_number:Number(id),status:'completed',conclusion:'success',head_sha:'b'.repeat(40),...extra};runs.set(String(id),r);return r;},
    cleanup(){return rm(root,{recursive:true,force:true});}};
}
function assertScope(url,repository){if(url.origin!=='https://api.github.com'||!url.pathname.startsWith(`/repos/${repository}/`))throw Error('No network outside fixed fake GitHub repository is allowed');}
