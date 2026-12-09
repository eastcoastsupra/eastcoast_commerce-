import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {BUDGET_PROVIDER_ENTRIES,BUDGET_RUNTIME_FILES,createBudgetProducerSourceLoader,decodeBudgetSourceFile,validateBudgetSourceTree,decodeBudgetTreeSourceFile} from '../src/turn14/budget-producer-source.mjs';
const repository='eastcoastsupra/East-Coast-Offroad',head='a'.repeat(40);
function file(path,text=`source:${path}`){const bytes=Buffer.from(text);return{type:'file',path,encoding:'base64',size:bytes.length,
  content:bytes.toString('base64'),sha:createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')};}
function fixture({profile='offroad',workflow='bulk-refresh.yml',mutateRun=x=>x,mutateFile=x=>x,mutateCommit=x=>x,mutateTree=x=>x,localBytes=p=>Buffer.from(`compiled:${p}`),jobs={total_count:1,jobs:[{steps:[]}]} }={}){
  const repo=profile==='offroad'?repository:'eastcoastsupra/eastcoast_commerce-',calls=[],localReads=[];
  const run=mutateRun({id:123,repository:{full_name:repo},head_branch:'main',head_sha:head,run_attempt:1,event:'workflow_dispatch',workflow_id:7,path:`.github/workflows/${workflow}`});
  const codePaths=[...BUDGET_RUNTIME_FILES.shared,...BUDGET_RUNTIME_FILES[profile],...BUDGET_PROVIDER_ENTRIES[profile][workflow],run.path],rows=new Map();
  for(const path of codePaths){const bytes=localBytes(path);rows.set(path,{path,type:'blob',mode:'100644',size:bytes.length,sha:createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')});
    const parts=path.split('/');for(let n=1;n<parts.length;n++){const directory=parts.slice(0,n).join('/');if(!rows.has(directory))rows.set(directory,{path:directory,type:'tree',mode:'040000',sha:'d'.repeat(40)});}}
  const tree={sha:'c'.repeat(40),truncated:false,tree:[...rows.values()]};
  const api=async path=>{calls.push(path);if(path.includes('/contents/'))return mutateFile(file(path.split('/contents/')[1].split('?')[0]));
    if(path.includes('/git/commits/'))return mutateCommit({sha:path.split('/').at(-1),tree:{sha:tree.sha}});
    if(path.includes('/git/trees/'))return mutateTree(structuredClone(tree));
    if(path.endsWith('/jobs?filter=all&per_page=100'))return structuredClone(jobs);
    if(path.includes('/actions/workflows/'))return{id:7,path:run.path,name:'actual definition'};
    if(path.endsWith('/actions/runs/123'))return structuredClone(run);throw Error(`Unexpected mock route ${path}`);};
  const load=createBudgetProducerSourceLoader({profile,repository:repo,api,readLocal:async p=>{localReads.push(p);return localBytes(p);}});
  return{load,calls,run,tree,repo,localReads};
}
test('producer loader returns raw actual headers and hashes compiled critical bytes, never a ready flag',async()=>{
  const f=fixture(),h=await f.load('123');assert.equal(h.run.id,123);assert.equal(h.jobs.total_count,1);assert.equal(h.sourceTree.kind,'github-recursive-tree-v1');assert.equal(h.workflowSource.type,'git-tree-local-bytes');assert.equal(h.workflowSource.sha,undefined);
  assert.equal(h.metadataVerified,undefined);assert.equal(h.ready,undefined);
  assert.equal(h.entrySource.path,'scripts/refresh-bulk-products.mjs');
  assert.equal(h.entryExpectedSha256['scripts/refresh-bulk-products.mjs'],createHash('sha256').update('compiled:scripts/refresh-bulk-products.mjs').digest('hex'));
  assert.equal(h.workflowExpectedSha256,createHash('sha256').update('compiled:.github/workflows/bulk-refresh.yml').digest('hex'));
  assert.equal(h.runtimeFiles['src/turn14/client.mjs'].expectedSha256,createHash('sha256').update('compiled:src/turn14/client.mjs').digest('hex'));
  assert.equal(h.runtimeFiles['src/turn14/client.mjs'].file.path,'src/turn14/client.mjs');
  assert.equal(Object.keys(h.runtimeFiles).length,BUDGET_RUNTIME_FILES.shared.length+BUDGET_RUNTIME_FILES.offroad.length);
  assert.deepEqual(f.calls.filter(p=>p.includes('/contents/')).map(p=>p.split('/contents/')[1].split('?')[0]),['config/turn14-budget-policy.json','config/turn14-budget-host.json']);
  assert.equal(f.calls.filter(p=>p.includes('/git/')).length,2);assert.equal(f.calls.length,7);
});
test('immutable source cached by exact head, actual run and Jobs always re-read',async()=>{
  const f=fixture();await f.load('123');const n=f.calls.length;await f.load('123');
  assert.deepEqual(f.calls.slice(n),[`/repos/${repository}/actions/runs/123`,`/repos/${repository}/actions/runs/123/jobs?filter=all&per_page=100`]);
});
test('both Commerce entry points and discovery match actual deployed script contracts',async()=>{
  assert.deepEqual(BUDGET_PROVIDER_ENTRIES.commerce['CatalogDiscovery.yml'],['scripts/DiscoverContracts.mjs']);
  assert.deepEqual(BUDGET_PROVIDER_ENTRIES.commerce['turn14-map-dry-run.yml'],['scripts/SyncCommerce.mjs']);
  const h=await fixture({profile:'commerce',workflow:'ImportCanary.yml'}).load('123');
  assert.deepEqual(Object.keys(h.entrySources),['scripts/InspectImportMedia.mjs','scripts/SyncCommerce.mjs']);
});
test('unregistered workflow, wrong repository/head/attempt and malformed run reject',async()=>{
  for(const patch of [{path:'.github/workflows/unknown.yml'},{repository:{full_name:'another/repo'}},{run_attempt:2},{head_branch:'feature'},{head_sha:'x'},{id:321}]){
    await assert.rejects(fixture({mutateRun:r=>({...r,...patch})}).load('123'),{code:'BUDGET_PRODUCER_RUN_INVALID'});
  }
  for(const runId of ['0','123/path','123?ref=other',123])await assert.rejects(fixture().load(runId),{code:'BUDGET_PRODUCER_RUN_INVALID'});
});
test('partial Jobs pagination cannot masquerade as a complete header',async()=>{
  await assert.rejects(fixture({jobs:{total_count:2,jobs:[{}]}}).load('123'),{code:'BUDGET_PRODUCER_JOBS_INCOMPLETE'});
});
test('source Git blob, path, canonical base64 and UTF-8 are authenticated',()=>{
  const valid=file('fixed/path','hello');assert.equal(decodeBudgetSourceFile(valid,'fixed/path').text,'hello');
  for(const patch of [{path:'elsewhere'},{sha:'a'.repeat(40)},{content:valid.content+'!'},{size:valid.size+1}]){
    assert.throws(()=>decodeBudgetSourceFile({...valid,...patch},'fixed/path'),{code:'BUDGET_PRODUCER_SOURCE_INVALID'});
  }
  const bytes=Buffer.from([0xff]);assert.throws(()=>decodeBudgetSourceFile({...valid,size:1,content:bytes.toString('base64'),sha:createHash('sha1').update('blob 1\0').update(bytes).digest('hex')},'fixed/path'),{code:'BUDGET_PRODUCER_SOURCE_INVALID'});
});
test('all provider workflows have fixed scripts and critical runtime contains actual physical transports',()=>{
  for(const [profile,map]of Object.entries(BUDGET_PROVIDER_ENTRIES))for(const [workflow,entries]of Object.entries(map)){
    assert.match(workflow,/^[A-Za-z0-9_-]+\.yml$/u);assert.ok(entries.length>=1);assert.ok(entries.every(x=>/^scripts\/[A-Za-z0-9_-]+\.mjs$/u.test(x)));
    assert.equal(new Set(entries).size,entries.length);assert.ok(BUDGET_RUNTIME_FILES[profile].some(x=>/client\.(mjs|js)$/u.test(x)));
  }
});

test('a distinct actual head gets its own Commit/Tree proof while immutable local bytes are read once',async()=>{
  const f=fixture();await f.load('123');f.run.head_sha='b'.repeat(40);await f.load('123');
  assert.equal(f.calls.filter(p=>p.includes('/git/commits/')).length,2);assert.equal(f.calls.filter(p=>p.includes('/git/trees/')).length,2);
  assert.equal(new Set(f.localReads).size,f.localReads.length);
});
test('truncation, wrong commit linkage, duplicate unsafe paths and nonregular target modes never admit source code',async t=>{
  for(const [name,change,code]of [
    ['truncated',v=>({...v,truncated:true}),'BUDGET_PRODUCER_TREE_INVALID'],
    ['missing complete flag',v=>{delete v.truncated;return v;},'BUDGET_PRODUCER_TREE_INVALID'],
    ['wrong tree',v=>({...v,sha:'b'.repeat(40)}),'BUDGET_PRODUCER_TREE_INVALID'],
    ['duplicate path',v=>({...v,tree:[...v.tree,v.tree[0]]}),'BUDGET_PRODUCER_TREE_INVALID'],
    ['path traversal',v=>({...v,tree:[...v.tree,{path:'src/../injected',type:'blob',mode:'100644',sha:'d'.repeat(40),size:1}]}),'BUDGET_PRODUCER_TREE_INVALID'],
    ['symlink',v=>{v.tree.find(r=>r.path==='src/turn14/client.mjs').mode='120000';return v;},'BUDGET_PRODUCER_TREE_FILE_INVALID'],
    ['submodule',v=>{Object.assign(v.tree.find(r=>r.path==='src/turn14/client.mjs'),{type:'commit',mode:'160000'});return v;},'BUDGET_PRODUCER_TREE_FILE_INVALID'],
    ['missing parent',v=>({...v,tree:v.tree.filter(r=>r.path!=='src/turn14')}),'BUDGET_PRODUCER_TREE_FILE_INVALID'],
    ['wrong blob',v=>{v.tree.find(r=>r.path==='src/turn14/client.mjs').sha='b'.repeat(40);return v;},'BUDGET_PRODUCER_TREE_FILE_INVALID'],
    ['wrong byte size',v=>{v.tree.find(r=>r.path==='src/turn14/client.mjs').size++;return v;},'BUDGET_PRODUCER_TREE_FILE_INVALID']])await t.test(name,async()=>{
      await assert.rejects(fixture({mutateTree:change}).load('123'),{code});
    });
  await assert.rejects(fixture({mutateCommit:v=>({...v,sha:'b'.repeat(40)})}).load('123'),{code:'BUDGET_PRODUCER_TREE_INVALID'});
});
test('typed local bytes cannot fabricate Contents or a ready flag and must match compiled SHA256 as well as Git SHA1',async()=>{
  const f=fixture(),h=await f.load('123'),path='src/turn14/client.mjs',row=h.runtimeFiles[path],args={sourceTree:h.sourceTree,headSha:head,repository,expectedSha256:row.expectedSha256};
  assert.equal(decodeBudgetTreeSourceFile(row.file,path,args).text,`compiled:${path}`);
  assert.throws(()=>decodeBudgetSourceFile(row.file,path),{code:'BUDGET_PRODUCER_SOURCE_INVALID'});
  for(const changed of [{...row.file,type:'file',sha:row.file.gitBlobSha1},{...row.file,content:Buffer.from('changed').toString('base64')},{...row.file,ready:true},{...row.file,path:'src/turn14/another.mjs'}])assert.throws(()=>decodeBudgetTreeSourceFile(changed,path,args),{code:'BUDGET_PRODUCER_TREE_FILE_INVALID'});
  assert.throws(()=>decodeBudgetTreeSourceFile(row.file,path,{...args,expectedSha256:'0'.repeat(64)}),{code:'BUDGET_PRODUCER_TREE_FILE_INVALID'});
  assert.throws(()=>validateBudgetSourceTree({...h.sourceTree,ready:true},{headSha:head,repository}),{code:'BUDGET_PRODUCER_TREE_INVALID'});
});
test('code local UTF-8 must be exact, including a rejected BOM, before any typed proof is emitted',async()=>{
  for(const bytes of [Buffer.from([255]),Buffer.from('\ufeffsynthetic code')])await assert.rejects(fixture({localBytes:()=>bytes}).load('123'),{code:'BUDGET_PRODUCER_LOCAL_SOURCE_INVALID'});
});
