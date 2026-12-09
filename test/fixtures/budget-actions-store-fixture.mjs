import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { artifactRuntimeFixture } from './budget-artifact-runtime-fixture.mjs';
import { createBudgetLedger, budgetPolicySha256, budgetDigest } from '../../src/turn14/budget-ledger-core.mjs';
import { createAnchoredBudgetState, createInitialHistoricalDebt } from '../../src/turn14/budget-anchor-core.mjs';
import { createAnchoredBudgetStoreImplementation, ACTIONS_BUDGET_PROVIDER_WORKFLOWS } from '../../src/turn14/budget-actions-store.mjs';
import { BUDGET_PROVIDER_ENTRIES, BUDGET_RUNTIME_FILES } from '../../src/turn14/budget-producer-source.mjs';
export const NOW=Date.parse('2026-12-09T12:01:00Z');
const copy=v=>structuredClone(v),sha=b=>createHash('sha256').update(b).digest('hex');
export function gitFile(path,value){const bytes=Buffer.from(typeof value==='string'?value:JSON.stringify(value)+'\n');return{path,type:'file',encoding:'base64',size:bytes.length,content:bytes.toString('base64'),sha:createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')};}
export async function actionsStoreFixture({seedHour=100,seedDay=100,historicalBuckets=[]}={}){
  const f=await artifactRuntimeFixture(),profile='offroad',repository=f.repository,policy=f.policy;
  let time=NOW,nonce='c'.repeat(32),file,casMode=null;const calls=[],headers=new Map();
  const ledger=createBudgetLedger(policy,{profile,serverTime:{earliestMs:time,latestMs:time+1000},seed:{kind:'historical-upper-bound',reference:'SYNTHETIC nonzero usage evidence',sourceSha256:'e'.repeat(64),latestPossibleStartMs:time+1000,hour:seedHour,day:seedDay}});
  const debt=createInitialHistoricalDebt({schemaVersion:1,purpose:'turn14-initial-historical-debt',profile,repository,policySha256:budgetPolicySha256(policy),cutover:{earliestMs:time,latestMs:time+1000},residualSeedSha256:budgetDigest(ledger.seed),evidenceSha256:ledger.seed.sourceSha256,buckets:historicalBuckets},ledger,policy);
  const initial=createAnchoredBudgetState(ledger,policy,{initialHistoricalDebt:debt});
  Object.assign(f.hostConfig,{authorityMode:'immutable-actions-highwater-v1',ledger:{branch:'eci-turn14-budget-offroad-v1',path:'budget/ledger.json'}});
  Object.assign(f.hostConfig.activation,{policySha256:budgetPolicySha256(policy),genesisLedgerSha256:initial.ledger.genesisSha256,initialAnchoredStateSha256:initial.sha256,initialHistoricalDebtSha256:debt.sha256,notBeforeMs:NOW});
  file=gitFile('budget/ledger.json',initial);
  const definitions=new Map(ACTIONS_BUDGET_PROVIDER_WORKFLOWS.offroad.map((name,n)=>{const path=`.github/workflows/${name}`;return[path,path===f.run.path?f.definition:{id:200+n,name:`SYNTHETIC ${name}`,path,state:'active'}];}));
  function headerFor(r){
    const d=definitions.get(r.path),runtimeFiles={};for(const path of [...BUDGET_RUNTIME_FILES.shared,...BUDGET_RUNTIME_FILES.offroad]){const file=gitFile(path,`// SYNTHETIC fixed ${path}\n`);runtimeFiles[path]={file,expectedSha256:sha(Buffer.from(file.content,'base64'))};}
    const entries=BUDGET_PROVIDER_ENTRIES.offroad[r.path.split('/').at(-1)],entrySources={};for(const path of entries)entrySources[path]=gitFile(path,"import { initializeOffroadBudget } from '../src/turn14/budget-host.mjs';\nawait initializeOffroadBudget();\n");
    const provider='SYNTHETIC fixed provider';
    const workflow=`name: ${d.name}\njobs:\n  provider:\n    steps:\n      - uses: actions/checkout@v4\n      - uses: actions/setup-node@v4\n      - run: npm run validate\n      - name: Prepare immutable physical budget artifact runtime\n        run: npm install @actions/artifact@2.3.2\n      - name: ${provider}\n        uses: actions/github-script@v7\n        with:\n          script: node ${entries[0]}\n`;
    const completed=r.status==='completed',steps=['Set up job','Run actions/checkout@v4','Run actions/setup-node@v4','Run npm run validate','Prepare immutable physical budget artifact runtime',provider].map((name,n)=>({name,number:n+1,status:n===5&&!completed?'in_progress':'completed',conclusion:n===5&&!completed?null:n===5?r.conclusion:'success'}));
    return{run:copy(r),definition:copy(d),jobs:{total_count:1,jobs:[{id:r.id+50000,run_id:r.id,run_attempt:1,head_sha:r.head_sha,completed_at:completed?r.updated_at:null,steps}]},entryExpectedSha256:Object.fromEntries(Object.entries(entrySources).map(([path,file])=>[path,sha(Buffer.from(file.content,'base64'))])),workflowExpectedSha256:sha(workflow),sourcePolicy:gitFile('config/turn14-budget-policy.json',policy),sourceHost:gitFile('config/turn14-budget-host.json',f.hostConfig),runtimeFiles,entrySources,entrySource:entrySources[entries[0]],workflowSource:gitFile(r.path,workflow)};
  }
  function page(rows,url,key){const n=Number(url.searchParams.get('page')),limit=Number(url.searchParams.get('per_page'));return{total_count:rows.length,[key]:copy(rows.slice((n-1)*limit,n*limit))};}
  const api=async(path,method='GET',body)=>{
    calls.push({path,method,...(body?{body:copy(body)}:{})});const url=new URL('https://api.github.com'+path),p=url.pathname.slice(`/repos/${repository}`.length);
    if(!url.pathname.startsWith(`/repos/${repository}/`))throw Error('OFFLINE scope only');
    if(p==='/contents/budget/ledger.json'){
      if(method==='GET')return copy(file);
      if(method!=='PUT'||body.branch!==f.hostConfig.ledger.branch||body.sha!==file.sha)throw Object.assign(Error('CAS conflict'),{status:409});
      const mode=casMode;casMode=null;if(mode==='before')throw Error('SYNTHETIC unknown CAS before commit');
      file=gitFile('budget/ledger.json',Buffer.from(body.content,'base64').toString());if(mode==='after')throw Error('SYNTHETIC lost CAS acknowledgement');
      if(mode==='fork')file=gitFile('budget/ledger.json',initial);
      return{content:copy(file),commit:{sha:'d'.repeat(40)}};
    }
    if(p==='/actions/artifacts')return page(f.artifacts,url,'artifacts');
    const artifact=/^\/actions\/artifacts\/(\d+)$/u.exec(p);if(artifact){const value=f.artifacts.find(a=>String(a.id)===artifact[1]);if(!value)throw Error('Missing artifact');return copy(value);}
    const runArtifacts=/^\/actions\/runs\/(\d+)\/artifacts$/u.exec(p);if(runArtifacts)return page(f.artifacts.filter(a=>String(a.workflow_run.id)===runArtifacts[1]),url,'artifacts');
    const workflowRuns=/^\/actions\/workflows\/([^/]+)\/runs$/u.exec(p);if(workflowRuns)return page([...f.runs.values()].filter(r=>r.path===`.github/workflows/${workflowRuns[1]}`).sort((a,b)=>b.run_number-a.run_number),url,'workflow_runs');
    const workflow=/^\/actions\/workflows\/([^/]+)$/u.exec(p);if(workflow)return copy(definitions.get(`.github/workflows/${workflow[1]}`));
    const rawRun=/^\/actions\/runs\/(\d+)$/u.exec(p);if(rawRun)return copy(f.runs.get(rawRun[1]));
    throw Error(`Unreviewed OFFLINE path ${p}`);
  };
  const runtimeFactory=f.create.bind(f),uploadFailures=new Map();let runtime;
  const artifactClientFactory=async()=>({async uploadArtifact(name,files){
    const bytes=await readFile(files[0],'utf8'),mode=uploadFailures.get(f.sdkCalls.length+1);f.sdkCalls.push({name,bytes});
    if(mode==='before')throw Error('SYNTHETIC unknown upload before commit');
    const a=f.commit(name,files[0].split('/').at(-1),bytes,{runId:f.env.GITHUB_RUN_ID});if(mode==='after')throw Error('SYNTHETIC lost upload ACK');
    return{id:a.id,size:a.size_in_bytes,digest:sha(f.archives.get(a.id))};
  }});
  async function create(extra={}){runtime=await runtimeFactory({artifactClientFactory});const owner={runId:String(f.run.id),headSha:f.run.head_sha,runAttempt:1,processNonce:nonce};return createAnchoredBudgetStoreImplementation({policy,profile,config:f.hostConfig,scope:{repository,branch:f.hostConfig.ledger.branch},owner,run:copy(f.run),definition:copy(definitions.get(f.run.path)),api,clock:{nowInterval:()=>({earliestMs:time,latestMs:time+1000})},artifactRuntime:runtime,loadProducerHeader:async id=>copy(headers.get(id)??headerFor(f.runs.get(id))),verifyCurrentPolicy:async()=>({policyFile:gitFile('config/turn14-budget-policy.json',policy),hostFile:gitFile('config/turn14-budget-host.json',f.hostConfig)}),requestClass:'normal',...extra});}
  return{...f,policy,initial,api,calls,get runtime(){return runtime;},headers,definitions,headerFor,create,gitFile,
    failAtUpload(ordinal,mode){uploadFailures.set(ordinal,mode);},state:()=>JSON.parse(Buffer.from(file.content,'base64').toString()),setState(value){file=gitFile('budget/ledger.json',value);},advance(ms){time+=ms;},setNonce(value){nonce=value;},failCas(mode){casMode=mode;},
    finishRun(conclusion='success'){f.run.status='completed';f.run.conclusion=conclusion;f.run.updated_at=new Date(time).toISOString();},
    nextRun(id='1001'){const previous=copy(f.run);f.runs.set(String(previous.id),previous);Object.assign(f.run,{id:Number(id),run_number:previous.run_number+1,status:'in_progress',conclusion:null,updated_at:new Date(time).toISOString()});f.runs.set(id,f.run);f.env.GITHUB_RUN_ID=id;return f.run;}
  };
}
