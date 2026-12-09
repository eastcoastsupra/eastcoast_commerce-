import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile, symlink, rename } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { artifactRuntimeFixture, artifactZip } from './fixtures/budget-artifact-runtime-fixture.mjs';
import { isBudgetArtifactRuntime, isBudgetArtifactAck, isBudgetArtifactReceipt } from '../src/turn14/budget-artifact-runtime.mjs';

const sha=value=>createHash('sha256').update(value).digest('hex');
const payload='{"schemaVersion":2,"purpose":"SYNTHETIC OFFLINE immutable intent"}\n';
async function fixture(t,options){const f=await artifactRuntimeFixture(options);t.after(()=>f.cleanup());return f;}
async function rejectsCode(operation,code){await assert.rejects(operation,error=>error.code===code&&error.message===code);}

test('checked-in OFF scope and missing actual Actions context never load SDK or start metadata calls',async t=>{
  const f=await fixture(t);const off=structuredClone(f.policy);off.enabled=false;
  await rejectsCode(f.create({policy:off}),'BUDGET_ARTIFACT_RUNTIME_DISABLED');
  const host=structuredClone(f.hostConfig);host.enabled=false;
  await rejectsCode(f.create({hostConfig:host}),'BUDGET_ARTIFACT_RUNTIME_DISABLED');
  await rejectsCode(f.create({env:{...f.env,GITHUB_ACTIONS:'false'}}),'BUDGET_ARTIFACT_RUNTIME_CONTEXT_REQUIRED');
  assert.equal(f.fetchCalls.length,0);assert.equal(f.factoryCalls.length,0);assert.equal(f.sdkCalls.length,0);
  assert.equal(isBudgetArtifactRuntime({}),false);assert.equal(isBudgetArtifactAck({}),false);
});

test('actual main first-attempt run, definition and Git-blob source configuration authenticate before SDK',async t=>{
  for(const [label,change,expected] of [
    ['rerun',r=>({...r,run_attempt:2}),'BUDGET_ARTIFACT_RUN_UNVERIFIED'],
    ['foreign branch',r=>({...r,head_branch:'feature'}),'BUDGET_ARTIFACT_RUN_UNVERIFIED'],
    ['foreign head',r=>({...r,head_sha:'b'.repeat(40)}),'BUDGET_ARTIFACT_RUN_UNVERIFIED'],
    ['unknown workflow',r=>({...r,path:'.github/workflows/arbitrary.yml'}),'BUDGET_ARTIFACT_RUN_UNVERIFIED'],
    ['ambiguous label',r=>({...r,display_title:'different'}),'BUDGET_ARTIFACT_RUN_UNVERIFIED']]){
    await t.test(label,async t=>{const f=await fixture(t);Object.assign(f.run,change(f.run));await rejectsCode(f.create(),expected);assert.equal(f.factoryCalls.length,0);});
  }
  await t.test('source bytes must match actual Git blob',async t=>{const f=await fixture(t);f.patch('/contents/config/turn14-budget-host.json',v=>({...v,sha:'0'.repeat(40)}));
    await rejectsCode(f.create(),'BUDGET_ARTIFACT_SOURCE_UNVERIFIED');assert.equal(f.factoryCalls.length,0);});
  await t.test('definition ID is authenticated',async t=>{const f=await fixture(t);f.definition.id=98;await rejectsCode(f.create(),'BUDGET_ARTIFACT_WORKFLOW_UNVERIFIED');assert.equal(f.factoryCalls.length,0);});
  await t.test('source OFF cannot mint runtime',async t=>{const f=await fixture(t);f.hostConfig.enabled=false;await rejectsCode(f.create(),'BUDGET_ARTIFACT_RUNTIME_DISABLED');assert.equal(f.factoryCalls.length,0);});
});

test('normal official-SDK upload requires independent exact root ZIP bytes and opaque server ACK',async t=>{
  const f=await fixture(t),runtime=await f.create();assert.equal(isBudgetArtifactRuntime(runtime),true);
  const name=f.name(),ack=await runtime.upload({name,files:{'intent.json':payload},expectedSha256:{'intent.json':sha(payload)}});
  assert.equal(isBudgetArtifactAck(ack),true);assert.equal(isBudgetArtifactReceipt(ack),true);assert.equal(ack.uploadReconciled,false);
  assert.deepEqual(ack.files,{'intent.json':payload});assert.equal(ack.fileSha256['intent.json'],sha(payload));
  assert.equal(ack.archiveSha256,sha(f.archives.get(Number(ack.artifactId))));assert.equal(ack.artifact.id,Number(ack.artifactId));
  assert.equal(f.sdkCalls.length,1);assert.equal(f.sdkCalls[0].fileMode,0o600);assert.equal(f.sdkCalls[0].directoryMode,0o700);
  assert.ok(relative(process.cwd(),f.sdkCalls[0].directory).startsWith('..'));
  assert.deepEqual(f.sdkCalls[0].options,{retentionDays:90,compressionLevel:6});assert.equal(f.factoryCalls[0].packagePath,f.packagePath);
  assert.equal(f.downloadCalls.length,1);assert.ok(Object.isFrozen(ack));assert.ok(Object.isFrozen(ack.files));
  assert.throws(()=>{ack.files['intent.json']='changed';},TypeError);
  const read=await runtime.read({runId:'1000',name,artifactId:ack.artifactId,fileNames:['intent.json']});
  assert.equal(isBudgetArtifactReceipt(read),true);assert.equal(isBudgetArtifactAck(read),false,'read authority is raw artifact identity, never quota consumption');
  assert.equal(isBudgetArtifactAck(structuredClone(ack)),false,'serialization cannot manufacture an ACK capability');
});

test('lost SDK response reconciles a single exact artifact without repeating upload',async t=>{
  const f=await fixture(t);f.failUpload('after');const runtime=await f.create();
  const ack=await runtime.upload({name:f.name(),files:{'intent.json':payload}});
  assert.equal(ack.uploadReconciled,true);assert.equal(isBudgetArtifactAck(ack),true);assert.equal(f.sdkCalls.length,1);assert.equal(f.artifacts.length,1);
});

test('absent/duplicate/incorrect lost-ACK evidence stops runtime; later raw read cannot manufacture grant ACK',async t=>{
  await t.test('absent response remains uncertain, no second upload',async t=>{
    const f=await fixture(t);f.failUpload('before');const runtime=await f.create(),name=f.name();
    await rejectsCode(runtime.upload({name,files:{'intent.json':payload}}),'BUDGET_ARTIFACT_MEMBERSHIP_MISSING');
    await rejectsCode(runtime.upload({name:f.name('grant'),files:{'grant.json':payload}}),'BUDGET_ARTIFACT_MEMBERSHIP_MISSING');assert.equal(f.sdkCalls.length,1);
    const actual=f.commit(name,'intent.json',payload),receipt=await runtime.read({runId:'1000',name,artifactId:actual.id,fileNames:['intent.json']});
    assert.equal(isBudgetArtifactReceipt(receipt),true);assert.equal(isBudgetArtifactAck(receipt),false);
  });
  await t.test('duplicate names cannot be guessed',async t=>{const f=await fixture(t);f.failUpload('duplicate');const runtime=await f.create();
    await rejectsCode(runtime.upload({name:f.name(),files:{'intent.json':payload}}),'BUDGET_ARTIFACT_MEMBERSHIP_AMBIGUOUS');assert.equal(f.sdkCalls.length,1);});
  await t.test('lost ACK content mismatch is held',async t=>{const f=await fixture(t);f.failUpload('after');f.patchZip(()=>artifactZip('intent.json','{"altered":true}'));
    const runtime=await f.create();await rejectsCode(runtime.upload({name:f.name(),files:{'intent.json':payload}}),'BUDGET_ARTIFACT_ACK_CONTENT_MISMATCH');});
});

test('SDK ACK ID/size/digest and actual artifact metadata must all agree',async t=>{
  for(const [label,patch,code] of [
    ['wrong ID',a=>({...a,id:a.id+1}),'BUDGET_ARTIFACT_MEMBERSHIP_UNVERIFIED'],
    ['wrong size',a=>({...a,size:a.size+1}),'BUDGET_ARTIFACT_ACK_SIZE_MISMATCH'],
    ['wrong digest',a=>({...a,digest:'0'.repeat(64)}),'BUDGET_ARTIFACT_ACK_DIGEST_MISMATCH']]){
    await t.test(label,async t=>{const f=await fixture(t);f.patchAck(patch);const runtime=await f.create();await rejectsCode(runtime.upload({name:f.name(),files:{'intent.json':payload}}),code);});
  }
  for(const [label,patch] of [
    ['expired',a=>({...a,expired:true})],['foreign head',a=>({...a,workflow_run:{...a.workflow_run,head_sha:'b'.repeat(40)}})],
    ['foreign run',a=>({...a,workflow_run:{...a.workflow_run,id:1001}})]]){
    await t.test(label,async t=>{const f=await fixture(t);f.patch('/artifacts?',v=>({...v,artifacts:v.artifacts.map(patch)}));const runtime=await f.create();
      await rejectsCode(runtime.upload({name:f.name(),files:{'intent.json':payload}}),'BUDGET_ARTIFACT_MEMBERSHIP_UNVERIFIED');});
  }
});

test('strict namespace, exact single file, expected raw hash and secret exclusion prevent unsafe uploads',async t=>{
  for(const [label,args,code] of [
    ['foreign profile',{name:'eci-t14-commerce-intent-1000-'+ 'c'.repeat(32)+'-r1',files:{'intent.json':payload}},'BUDGET_ARTIFACT_NAME_INVALID'],
    ['uppercase nonce',{name:'eci-t14-offroad-intent-1000-'+ 'C'.repeat(32)+'-r1',files:{'intent.json':payload}},'BUDGET_ARTIFACT_NAME_INVALID'],
    ['path file',{files:{'../intent.json':payload}},'BUDGET_ARTIFACT_FILES_INVALID'],
    ['extra file',{files:{'intent.json':payload,'secret.txt':'no'}},'BUDGET_ARTIFACT_FILES_INVALID'],
    ['raw hash',{files:{'intent.json':payload},expectedSha256:'0'.repeat(64)},'BUDGET_ARTIFACT_EXPECTED_HASH_MISMATCH'],
    ['credential',{files:{'intent.json':'synthetic-gh-credential'}},'BUDGET_ARTIFACT_PRIVATE_VALUE_REJECTED']]){
    await t.test(label,async t=>{const f=await fixture(t),runtime=await f.create();await rejectsCode(runtime.upload({name:f.name(),...args}),code);assert.equal(f.sdkCalls.length,0);});
  }
  await t.test('a reused name never overwrites',async t=>{const f=await fixture(t),runtime=await f.create();await runtime.upload({name:f.name(),files:{'intent.json':payload}});
    await rejectsCode(runtime.upload({name:f.name(),files:{'intent.json':payload}}),'BUDGET_ARTIFACT_NAME_ALREADY_USED');assert.equal(f.sdkCalls.length,1);});
});

test('historical success/failure/cancellation/timeout are raw receipts only; unknown or skipped origins hold',async t=>{
  for(const conclusion of ['success','failure','cancelled','timed_out'])await t.test(conclusion,async t=>{
    const f=await fixture(t);f.historical('900',{conclusion});const name=f.name('grant',1,'900'),a=f.commit(name,'grant.json',payload,{runId:'900'}),runtime=await f.create();
    const receipt=await runtime.read({runId:'900',name,artifactId:String(a.id),fileNames:['grant.json']});assert.equal(receipt.run.conclusion,conclusion);
    assert.equal(isBudgetArtifactReceipt(receipt),true);assert.equal(isBudgetArtifactAck(receipt),false);assert.equal(f.sdkCalls.length,0);
  });
  for(const [label,extra] of [['skipped',{conclusion:'skipped'}],['rerun',{run_attempt:2}],['unfinished',{status:'queued',conclusion:null}]])await t.test(label,async t=>{
    const f=await fixture(t);f.historical('900',extra);const runtime=await f.create();await rejectsCode(runtime.read({runId:'900',name:f.name('grant',1,'900'),fileNames:['grant.json']}),'BUDGET_ARTIFACT_RUN_UNVERIFIED');
  });
});

test('actual complete paginated list enforces 64 unique pairs, four anchor/checkpoint extras and no ambiguous pages',async t=>{
  await t.test('64th matching grant allowed; 65th pair denied before SDK',async t=>{
    const f=await fixture(t);for(let n=1;n<=64;n++){f.commit(f.name('intent',n),'intent.json',payload);f.commit(f.name('grant',n),'grant.json',payload);}
    const runtime=await f.create();await rejectsCode(runtime.upload({name:f.name('intent',65),files:{'intent.json':payload}}),'BUDGET_ARTIFACT_RUN_LIMIT');
    assert.equal(f.sdkCalls.length,0);assert.ok(f.fetchCalls.some(c=>c.path.endsWith('page=2')));
  });
  await t.test('same bounded pair can receive its grant',async t=>{const f=await fixture(t);for(let n=1;n<=64;n++)f.commit(f.name('intent',n),'intent.json',payload);
    const runtime=await f.create(),ack=await runtime.upload({name:f.name('grant',64),files:{'grant.json':payload}});assert.equal(isBudgetArtifactAck(ack),true);});
  await t.test('extra checkpoint limit',async t=>{const f=await fixture(t);for(let n=1;n<=4;n++)f.commit(f.name('checkpoint',n),'checkpoint.json',payload);
    const runtime=await f.create();await rejectsCode(runtime.upload({name:f.name('checkpoint',5),files:{'checkpoint.json':payload}}),'BUDGET_ARTIFACT_RUN_LIMIT');});
  await t.test('incomplete list',async t=>{const f=await fixture(t);f.patch('/artifacts?',v=>({...v,total_count:1}));const runtime=await f.create();
    await rejectsCode(runtime.upload({name:f.name(),files:{'intent.json':payload}}),'BUDGET_ARTIFACT_LIST_UNVERIFIED');});
  await t.test('duplicate IDs',async t=>{const f=await fixture(t);const a=f.commit(f.name(),'intent.json',payload);f.artifacts.push({...a,name:'unrelated'});const runtime=await f.create();
    await rejectsCode(runtime.upload({name:f.name('grant'),files:{'grant.json':payload}}),'BUDGET_ARTIFACT_LIST_UNVERIFIED');});
});

test('bounded flat ZIP validates local/central identity, CRC, safe type and exact raw file without extraction',async t=>{
  for(const [label,options] of [['stored',{stored:true,descriptor:false}],['deflated',{descriptor:false}],['data descriptor',{descriptor:true}]])await t.test(label,async t=>{
    const f=await fixture(t);f.patchZip(()=>artifactZip('intent.json',payload,options));const runtime=await f.create();assert.equal((await runtime.upload({name:f.name(),files:{'intent.json':payload}})).files['intent.json'],payload);
  });
  const transforms=[
    ['traversal',()=>artifactZip('../intent.json',payload)],['symlink',()=>artifactZip('intent.json',payload,{mode:0xa1ff})],
    ['directory',()=>artifactZip('intent.json',payload,{mode:0x41ed})],
    ['CRC mismatch',b=>{const v=Buffer.from(b),c=v.indexOf(Buffer.from([0x50,0x4b,0x01,0x02]));v.writeUInt32LE(123,c+16);return v;}],
    ['encrypted',b=>{const v=Buffer.from(b),c=v.indexOf(Buffer.from([0x50,0x4b,0x01,0x02]));v.writeUInt16LE(v.readUInt16LE(6)|1,6);v.writeUInt16LE(v.readUInt16LE(c+8)|1,c+8);return v;}],
    ['multiple entries',b=>{const v=Buffer.from(b);v.writeUInt16LE(2,v.length-12);v.writeUInt16LE(2,v.length-14);return v;}],
    ['trailing bytes',b=>Buffer.concat([b,Buffer.from('not part of ZIP')])]
  ];
  for(const [label,transform] of transforms)await t.test(label,async t=>{const f=await fixture(t);f.patchZip(transform);const runtime=await f.create();
    await rejectsCode(runtime.upload({name:f.name(),files:{'intent.json':payload}}),'BUDGET_ARTIFACT_ZIP_INVALID');assert.equal(f.sdkCalls.length,1);});
  await t.test('BOM bytes remain exact, never silently removed',async t=>{const f=await fixture(t),runtime=await f.create(),raw='\ufeff'+payload;
    const ack=await runtime.upload({name:f.name(),files:{'intent.json':raw}});assert.equal(ack.files['intent.json'],raw);assert.equal(ack.fileSha256['intent.json'],sha(raw));});
  await t.test('invalid UTF8 is held before raw receipt',async t=>{const f=await fixture(t),name=f.name();const a=f.commit(name,'intent.json',Buffer.from([0xff,0xfe]));const runtime=await f.create();
    await rejectsCode(runtime.read({runId:'1000',name,artifactId:String(a.id),fileNames:['intent.json']}),'BUDGET_ARTIFACT_ZIP_INVALID');});
});

test('SDK package fixed path/version, private cache and sanitized failures remain fail closed',async t=>{
  await t.test('wrong package version',async t=>{const f=await fixture(t),path=join(f.packagePath,'package.json'),manifest=JSON.parse(await readFile(path,'utf8'));manifest.version='2.3.3';await writeFile(path,JSON.stringify(manifest));
    await rejectsCode(f.create(),'BUDGET_ARTIFACT_SDK_UNVERIFIED');assert.equal(f.factoryCalls.length,0);});
  await t.test('symlink package denied',async t=>{const f=await fixture(t),moved=f.packagePath+'-moved';await rename(f.packagePath,moved);await symlink(moved,f.packagePath);
    await rejectsCode(f.create(),'BUDGET_ARTIFACT_SDK_UNVERIFIED');assert.equal(f.factoryCalls.length,0);});
  await t.test('checkout cache denied',async t=>{const f=await fixture(t);await rejectsCode(f.create({temporaryRoot:process.cwd()}),'BUDGET_ARTIFACT_CACHE_OUTSIDE_CHECKOUT_REQUIRED');assert.equal(f.factoryCalls.length,0);});
  await t.test('transport secrets never reach error text or command args',async t=>{const f=await fixture(t);f.failUpload('before');const runtime=await f.create();
    await assert.rejects(runtime.upload({name:f.name(),files:{'intent.json':payload}}),e=>!e.message.includes(f.env.GITHUB_TOKEN)&&!e.message.includes(f.env.ACTIONS_RUNTIME_TOKEN));assert.equal(f.downloadCalls.length,0);});
});

test('exact-head source proof and definition identity are reused, while each cached receipt requires fresh run and membership reads',async t=>{
  const f=await fixture(t),runtime=await f.create(),name=f.name();
  const ack=await runtime.upload({name,files:{'intent.json':payload}}),afterUpload=f.fetchCalls.length;
  const paths=()=>f.fetchCalls.map(c=>c.path),runPath=`/repos/${f.repository}/actions/runs/1000`,listPath=`${runPath}/artifacts?per_page=100&page=1`;
  const before=runtime.metrics(),first=await runtime.read({runId:'1000',name,artifactId:ack.artifactId,fileNames:['intent.json']});
  f.run.updated_at='2026-12-09T12:02:00Z';
  const second=await runtime.read({runId:'1000',name,artifactId:ack.artifactId,fileNames:['intent.json']});
  assert.deepEqual(paths().slice(afterUpload),[runPath,listPath,runPath,listPath]);
  assert.equal(paths().filter(p=>p.includes('/actions/workflows/')).length,1);
  assert.equal(paths().filter(p=>p.includes('/contents/config/turn14-budget-policy.json')).length,1);
  assert.equal(paths().filter(p=>p.includes('/contents/config/turn14-budget-host.json')).length,1);
  assert.equal(runtime.metrics().metadataRequests-before.metadataRequests,4);
  assert.equal(runtime.metrics().archiveDownloads-before.archiveDownloads,0);
  assert.equal(f.downloadCalls.length,1,'only the original positively verified upload ZIP is reused');
  assert.equal(first.run.updated_at,'2026-12-09T12:01:00Z');assert.equal(second.run.updated_at,f.run.updated_at);
  assert.notEqual(first,second);assert.equal(isBudgetArtifactAck(first),false);assert.equal(isBudgetArtifactAck(second),false);
  assert.deepEqual(second.files,ack.files);assert.equal(second.archiveSha256,ack.archiveSha256);
});

test('new historical heads authenticate independently; a different run at an already authenticated exact head only reuses immutable source bytes',async t=>{
  const f=await fixture(t);f.historical('900');f.historical('901');
  const name900=f.name('grant',1,'900'),name901=f.name('grant',1,'901');
  const a=f.commit(name900,'grant.json',payload,{runId:'900'}),b=f.commit(name901,'grant.json',payload,{runId:'901'}),runtime=await f.create();
  const sourceGets=()=>f.fetchCalls.filter(c=>c.path.includes('/contents/config/')).map(c=>c.path);
  assert.equal(sourceGets().length,2);
  const first=await runtime.read({runId:'900',name:name900,artifactId:String(a.id),fileNames:['grant.json']});
  assert.equal(sourceGets().length,4,'the new exact historical head gets both raw Git-blob source files');
  const before=f.fetchCalls.length;await runtime.read({runId:'901',name:name901,artifactId:String(b.id),fileNames:['grant.json']});
  assert.equal(sourceGets().length,4);assert.equal(f.fetchCalls.length-before,2);
  assert.equal(f.fetchCalls.filter(c=>c.path.includes('/actions/workflows/')).length,1);
  assert.equal(f.downloadCalls.length,2,'each distinct immutable archive still needs its first verified ZIP');
  f.runs.get('900').conclusion='cancelled';f.runs.get('900').updated_at='2026-12-09T12:03:00Z';
  const fresh=await runtime.read({runId:'900',name:name900,artifactId:String(a.id),fileNames:['grant.json']});
  assert.equal(first.run.conclusion,'success');assert.equal(fresh.run.conclusion,'cancelled');assert.equal(fresh.run.updated_at,'2026-12-09T12:03:00Z');
  assert.equal(f.downloadCalls.length,2);assert.equal(isBudgetArtifactAck(fresh),false);
});

test('cached raw bytes never bypass current-run liveness or newly invalid historical identity',async t=>{
  for(const [label,change] of [
    ['completed current run',f=>{f.run.status='completed';f.run.conclusion='success';}],
    ['cancelled current run',f=>{f.run.status='completed';f.run.conclusion='cancelled';}],
    ['rerun',f=>{f.run.run_attempt=2;}],['changed head',f=>{f.run.head_sha='b'.repeat(40);}]
  ])await t.test(label,async t=>{
    const f=await fixture(t),runtime=await f.create(),name=f.name(),a=f.commit(name,'intent.json',payload);
    await runtime.read({runId:'1000',name,artifactId:String(a.id),fileNames:['intent.json']});
    const downloads=f.downloadCalls.length,calls=f.fetchCalls.length;change(f);
    await rejectsCode(runtime.read({runId:'1000',name,artifactId:String(a.id),fileNames:['intent.json']}),'BUDGET_ARTIFACT_RUN_UNVERIFIED');
    assert.equal(f.downloadCalls.length,downloads);assert.equal(f.fetchCalls.length,calls+1,'liveness is a new metadata GET before any cached archive can be returned');
  });
  await t.test('a changed historical head cannot reuse a previous head proof',async t=>{
    const f=await fixture(t);f.historical('900');const name=f.name('grant',1,'900'),a=f.commit(name,'grant.json',payload,{runId:'900'}),runtime=await f.create();
    await runtime.read({runId:'900',name,artifactId:String(a.id),fileNames:['grant.json']});
    f.runs.get('900').head_sha='d'.repeat(40);
    f.patch(`?ref=${'d'.repeat(40)}`,v=>({...v,sha:'0'.repeat(40)}));
    const calls=f.fetchCalls.length,downloads=f.downloadCalls.length;
    await rejectsCode(runtime.read({runId:'900',name,artifactId:String(a.id),fileNames:['grant.json']}),'BUDGET_ARTIFACT_SOURCE_UNVERIFIED');
    assert.ok(f.fetchCalls.slice(calls).some(c=>c.path.endsWith(`?ref=${'d'.repeat(40)}`)));
    assert.equal(f.downloadCalls.length,downloads);
  });
});

test('deletion, expiry, duplicate membership and immutable artifact identity changes hold even after the ZIP was cached',async t=>{
  for(const [label,change,code] of [
    ['deleted',f=>{f.artifacts.splice(0,1);},'BUDGET_ARTIFACT_MEMBERSHIP_MISSING'],
    ['expired',f=>{f.artifacts[0].expired=true;},'BUDGET_ARTIFACT_MEMBERSHIP_UNVERIFIED'],
    ['foreign head',f=>{f.artifacts[0].workflow_run.head_sha='d'.repeat(40);},'BUDGET_ARTIFACT_MEMBERSHIP_UNVERIFIED'],
    ['different size',f=>{f.artifacts[0].size_in_bytes++;},'BUDGET_ARTIFACT_IMMUTABLE_IDENTITY_CHANGED'],
    ['renamed',f=>{f.artifacts[0].name=f.name('intent',2);},'BUDGET_ARTIFACT_MEMBERSHIP_MISSING'],
    ['ambiguous',f=>{f.artifacts.push({...structuredClone(f.artifacts[0]),id:9999});},'BUDGET_ARTIFACT_MEMBERSHIP_AMBIGUOUS'],
    ['replacement identity',f=>{f.artifacts[0].id=9999;},'BUDGET_ARTIFACT_MEMBERSHIP_UNVERIFIED']
  ])await t.test(label,async t=>{
    const f=await fixture(t),runtime=await f.create(),name=f.name(),a=f.commit(name,'intent.json',payload),artifactId=String(a.id);
    await runtime.read({runId:'1000',name,artifactId,fileNames:['intent.json']});const calls=f.fetchCalls.length,downloads=f.downloadCalls.length;
    change(f);await rejectsCode(runtime.read({runId:'1000',name,artifactId,fileNames:['intent.json']}),code);
    assert.equal(f.fetchCalls.length,calls+2,'a fresh run and full membership read precede the cached ZIP lookup');
    assert.equal(f.downloadCalls.length,downloads,'invalid fresh evidence never downloads or returns a cached receipt');
  });
});

test('archive/source caches are private to one runtime and never substitute for a second runtime independently authenticating the server evidence',async t=>{
  const f=await fixture(t),name=f.name(),a=f.commit(name,'intent.json',payload),runtime=await f.create();
  const one=await runtime.read({runId:'1000',name,artifactId:String(a.id),fileNames:['intent.json']});
  const calls=f.fetchCalls.length,second=await f.create();
  const two=await second.read({runId:'1000',name,artifactId:String(a.id),fileNames:['intent.json']});
  assert.equal(f.fetchCalls.length-calls,6,'new runtime independently reads actual run/definition/source, then fresh run/membership');
  assert.equal(f.downloadCalls.length,2);assert.equal(two.fileSha256['intent.json'],one.fileSha256['intent.json']);
  assert.equal(isBudgetArtifactAck(two),false);assert.equal(isBudgetArtifactReceipt(two),true);
});

test('an optional server archive digest is verified before caching and is part of fresh immutable identity without changing receipt schema',async t=>{
  await t.test('matching server digest keeps the receipt shape and permits checked cache reuse',async t=>{
    const f=await fixture(t),name=f.name(),a=f.commit(name,'intent.json',payload);a.digest=`sha256:${sha(f.archives.get(a.id))}`;
    const runtime=await f.create(),first=await runtime.read({runId:'1000',name,artifactId:String(a.id),fileNames:['intent.json']});
    const second=await runtime.read({runId:'1000',name,artifactId:String(a.id),fileNames:['intent.json']});
    assert.equal(first.archiveSha256,a.digest.slice(7));assert.equal(second.archiveSha256,first.archiveSha256);assert.equal(f.downloadCalls.length,1);
    assert.deepEqual(Object.keys(first.artifact).sort(),['expired','id','name','size_in_bytes','workflow_run'].sort());
  });
  for(const [label,value,code] of [
    ['changed valid digest',`sha256:${'0'.repeat(64)}`,'BUDGET_ARTIFACT_IMMUTABLE_IDENTITY_CHANGED'],
    ['removed digest',null,'BUDGET_ARTIFACT_IMMUTABLE_IDENTITY_CHANGED'],
    ['invalid digest encoding','not-a-server-sha256','BUDGET_ARTIFACT_MEMBERSHIP_UNVERIFIED']
  ])await t.test(label,async t=>{
    const f=await fixture(t),name=f.name(),a=f.commit(name,'intent.json',payload);a.digest=`sha256:${sha(f.archives.get(a.id))}`;
    const runtime=await f.create();await runtime.read({runId:'1000',name,artifactId:String(a.id),fileNames:['intent.json']});
    a.digest=value;const calls=f.fetchCalls.length;
    await rejectsCode(runtime.read({runId:'1000',name,artifactId:String(a.id),fileNames:['intent.json']}),code);
    assert.equal(f.fetchCalls.length,calls+2);assert.equal(f.downloadCalls.length,1);
  });
  await t.test('a first raw ZIP cannot be cached under a contradictory server digest',async t=>{
    const f=await fixture(t),name=f.name(),a=f.commit(name,'intent.json',payload);a.digest=`sha256:${'0'.repeat(64)}`;
    const runtime=await f.create();await rejectsCode(runtime.read({runId:'1000',name,artifactId:String(a.id),fileNames:['intent.json']}),'BUDGET_ARTIFACT_ACK_DIGEST_MISMATCH');
    a.digest=`sha256:${sha(f.archives.get(a.id))}`;const recovered=await runtime.read({runId:'1000',name,artifactId:String(a.id),fileNames:['intent.json']});
    assert.equal(f.downloadCalls.length,2,'the rejected ZIP never became a verified cache entry');assert.equal(isBudgetArtifactAck(recovered),false);
  });
});
