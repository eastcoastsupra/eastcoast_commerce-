import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createBudgetGitHistory } from '../src/turn14/budget-git-history.mjs';
import { createBudgetLedger, reserveBudgetChunk, budgetDigest } from '../src/turn14/budget-ledger-core.mjs';
import { budgetStoreFixture, TEST_BUDGET_EPOCH } from './fixtures/budget-store-fixture.mjs';

function localGit(args,{env={},input=null}={}) {
  return new Promise((resolve,reject)=>{const p=spawn('git',args,{env:{PATH:process.env.PATH,LANG:'C',GIT_CONFIG_NOSYSTEM:'1',...env},stdio:['pipe','pipe','pipe']}),out=[],err=[];
    p.stdout.on('data',v=>out.push(v));p.stderr.on('data',v=>err.push(v));p.on('error',reject);
    p.on('close',c=>c===0?resolve(Buffer.concat(out)):reject(Error('Offline Git fixture command failed')));p.stdin.end(input??undefined);});
}
async function fixture({extraFile=false,rollback=false}={}) {
  const root=await mkdtemp(join(tmpdir(),'eci-budget-git-test-')),source=join(root,'source');await mkdir(source);
  const branch='eci-turn14-budget-offroad-v1';await localGit(['init','--quiet',`--initial-branch=${branch}`,source]);
  const f=budgetStoreFixture(),policy=f.policy,epoch=TEST_BUDGET_EPOCH;
  let ledger=createBudgetLedger(policy,{profile:'offroad',serverTime:{earliestMs:epoch,latestMs:epoch+1000},seed:{kind:'historical-upper-bound',reference:'SYNTHETIC offline Git test only',
    sourceSha256:'d'.repeat(64),latestPossibleStartMs:epoch+1000,hour:100,day:100}});
  await mkdir(join(source,'budget'));
  async function commit(value){await writeFile(join(source,'budget/ledger.json'),JSON.stringify(value)+'\n');await localGit(['-C',source,'add','.']);
    await localGit(['-C',source,'-c','user.name=Budget fixture','-c','user.email=budget@example.invalid','commit','--quiet','-m','Synthetic offline budget revision']);
    return(await localGit(['-C',source,'rev-parse','HEAD'])).toString().trim();}
  const genesis=await commit(ledger);
  const owner={runId:'1000',headSha:'b'.repeat(40),runAttempt:1,processNonce:'c'.repeat(32)};
  for(let i=1;i<=3;i++){const observed={earliestMs:epoch+i*1000,latestMs:epoch+i*1000+1000};
    ledger=reserveBudgetChunk(ledger,policy,{owner,chunkId:`offline-${i}`,maxStarts:20,notBeforeMs:observed.latestMs+5000,
      notAfterMs:observed.latestMs+15000,serverTime:observed}).ledger;await commit(ledger);}
  if(rollback){const bad=structuredClone(ledger);bad.reservations[0].maxStarts=1;delete bad.sha256;ledger={...bad,sha256:budgetDigest(bad)};await commit(ledger);}
  if(extraFile){await mkdir(join(source,'.github/workflows'),{recursive:true});await writeFile(join(source,'.github/workflows/forbidden.yml'),'name: must-not-exist\n');await commit(ledger);}
  const head=(await localGit(['-C',source,'rev-parse','HEAD'])).toString().trim(),bytes=await readFile(join(source,'budget/ledger.json'));
  const expected={commitSha:head,fileSha:createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex'),ledger};
  let fetches=0,privateDir=null;const calls=[];
  const runCommand=async(args,options)=>{calls.push(args);assert(!args.some(a=>a.includes('synthetic-github-token')));
    if(args.includes('init'))privateDir=args.at(-1);
    if(args.includes('fetch')){fetches++;assert(args.includes('https://github.com/eastcoastsupra/East-Coast-Offroad.git'));
      // The ONLY substituted remote is this generated local fixture. No test
      // command can reach GitHub or a supplier, and credentials are synthetic.
      args=args.map(a=>a==='protocol.file.allow=never'?'protocol.file.allow=always':a==='https://github.com/eastcoastsupra/East-Coast-Offroad.git'?source:a);}
    return localGit(args,options);};
  const history=await createBudgetGitHistory({repository:'eastcoastsupra/East-Coast-Offroad',branch,githubToken:'synthetic-github-token',policy,profile:'offroad',temporaryRoot:root,runCommand});
  return{history,expected,genesis,ledger,calls,fetches:()=>fetches,privateDir:()=>privateDir};
}

test('one offline Git pack proves real orphan trees and every exact parent reduction without per-revision REST reads',async()=>{
  const f=await fixture(),values=await f.history.verify({commitSha:f.expected.commitSha,genesisCommitSha:f.genesis,genesisLedgerSha256:f.ledger.genesisSha256,expectedCurrent:f.expected});
  assert.equal(values.length,4);assert.equal(values[0].ledger.sha256,f.expected.ledger.sha256);assert.equal(f.fetches(),1);
  assert.equal(f.calls.filter(a=>a.includes('cat-file')).length,2);
  await f.history.verify({commitSha:f.expected.commitSha,genesisCommitSha:f.genesis,genesisLedgerSha256:f.ledger.genesisSha256,expectedCurrent:f.expected});assert.equal(f.fetches(),1);
  const config=await readFile(join(f.privateDir(),'config'),'utf8');assert(!/AUTHORIZATION|synthetic-github-token/u.test(config));
});
test('a real descendant commit with a repriced historical grant is rejected even when its JSON is resealed',async()=>{
  const f=await fixture({rollback:true});await assert.rejects(f.history.verify({commitSha:f.expected.commitSha,genesisCommitSha:f.genesis,genesisLedgerSha256:f.ledger.genesisSha256,expectedCurrent:f.expected}));
});
test('Git trees containing any workflow or extra file are rejected before their ledger can be used',async()=>{
  const f=await fixture({extraFile:true});await assert.rejects(f.history.verify({commitSha:f.expected.commitSha,genesisCommitSha:f.genesis,genesisLedgerSha256:f.ledger.genesisSha256,expectedCurrent:f.expected}),{code:'BUDGET_ORPHAN_LEDGER_TREE_REQUIRED'});
});
test('a remote or branch outside the two fixed scopes is rejected without starting Git',async()=>{
  let calls=0;await assert.rejects(createBudgetGitHistory({repository:'other/business',branch:'main',githubToken:'synthetic',runCommand:async()=>{calls++;return Buffer.alloc(0);}}),{code:'BUDGET_GIT_SCOPE_INVALID'});assert.equal(calls,0);
});
test('a temporary cache inside the checkout is rejected before Git or artifact growth can begin',async()=>{
  let calls=0;await assert.rejects(createBudgetGitHistory({repository:'eastcoastsupra/East-Coast-Offroad',branch:'eci-turn14-budget-offroad-v1',
    githubToken:'synthetic',temporaryRoot:fileURLToPath(new URL('../',import.meta.url)),runCommand:async()=>{calls++;return Buffer.alloc(0);}}),{code:'BUDGET_GIT_CACHE_OUTSIDE_CHECKOUT_REQUIRED'});assert.equal(calls,0);
});
