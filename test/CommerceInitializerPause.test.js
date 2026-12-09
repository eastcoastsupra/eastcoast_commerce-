import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {budgetStoreFixture,TEST_BUDGET_EPOCH as NOW} from './fixtures/budget-store-fixture.mjs';
import {stopCommerceBudgetInitialization,initializeCommerceBudgetHost} from '../src/turn14/commerce-budget-host.js';
import {createBudgetInitializerPause} from '../src/turn14/budget-initializer-pause.mjs';

async function actualPrivatePause(){
 const f=budgetStoreFixture({profile:'commerce'});f.env.GITHUB_WORKFLOW_REF=`${f.env.GITHUB_REPOSITORY}/.github/workflows/CommerceCatalog.yml@refs/heads/main`;
 f.hostConfig.authorityMode='immutable-actions-highwater-v1';f.hostConfig.activation.initialAnchoredStateSha256='a'.repeat(64);f.hostConfig.activation.initialHistoricalDebtSha256='b'.repeat(64);
 for(const [k,v]of Object.entries({'x-ratelimit-limit':'5000','x-ratelimit-remaining':'0','x-ratelimit-reset':String((NOW+3600000)/1000),'x-ratelimit-resource':'core'}))f.patchHeader(k,v);
 let error;try{await f.createStore({fetcher:async(...args)=>({...await f.fetcher(...args),ok:false,status:403})});}catch(e){error=e;}
 assert.equal(error?.code,'BUDGET_GITHUB_RATE_PAUSED');return{f,error};
}
function virtualDisk({failSync=false}={}){
 const events=[],files=new Map();let final;
 return{events,files,get final(){return final;},io:{
  async mkdir(p,o){events.push(['mkdir',p,o]);},async realpath(p){return p;},async lstat(p){if(p.endsWith('github-control-pause.json'))throw Object.assign(Error('missing'),{code:'ENOENT'});return{isDirectory:()=>true,isSymbolicLink:()=>false,mode:0o700};},
  async open(p,flag,mode){events.push(['open',p,flag,mode]);return{async writeFile(s){files.set(p,s);events.push(['write',p]);},async sync(){events.push(['sync',p]);if(failSync)throw Error('disk unavailable');},async close(){events.push(['close',p]);}};},
  async link(from,to){assert.equal(files.has(to),false);files.set(to,files.get(from));final=to;events.push(['link',from,to]);},async unlink(p){files.delete(p);events.push(['unlink',p]);}
 }};
}
test('Commerce initializer durably persists only a genuine private pre-provider pause before rethrowing the exact original error',async()=>{
 const {f,error}=await actualPrivatePause(),disk=virtualDisk(),before=JSON.stringify(error);
 await assert.rejects(stopCommerceBudgetInitialization(error,{fileSystem:disk.io}),e=>e===error);
 const record=JSON.parse(disk.files.get(disk.final));assert.equal(record.profile,'commerce');assert.equal(record.repository,'eastcoastsupra/eastcoast_commerce-');
 assert.equal(record.physicalStarts,0);assert.equal(record.providersConstructed,false);assert.equal(record.writerEntered,false);assert.equal(record.budgetAdmission,null);
 assert.equal(record.sha256,createBudgetInitializerPause(error,{profile:'commerce',repository:'eastcoastsupra/eastcoast_commerce-'}).sha256);
 assert.ok(disk.final.endsWith('/reports/budget/github-control-pause.json'));assert.ok(disk.events.findIndex(e=>e[0]==='sync')<disk.events.findIndex(e=>e[0]==='link'));
 assert.equal(f.counts().puts,0);assert.equal(f.ledger().reservations.length,0);assert.equal(JSON.stringify(error),before);
});
test('forged or unrelated initializer errors never create forensic files, and persistence uncertainty never masquerades as a safe pause',async()=>{
 const fake=Object.assign(new Error('fake'),{code:'BUDGET_GITHUB_RATE_PAUSED'}),disk=virtualDisk();
 await assert.rejects(stopCommerceBudgetInitialization(fake,{fileSystem:disk.io}),e=>e===fake);assert.equal(disk.events.length,0);
 const {error}=await actualPrivatePause(),broken=virtualDisk({failSync:true});
 await assert.rejects(stopCommerceBudgetInitialization(error,{fileSystem:broken.io}),{code:'BUDGET_INITIALIZER_PAUSE_PERSISTENCE_UNCERTAIN'});assert.equal(broken.final,undefined);
});
test('the actual checked-in Commerce host remains OFF and invokes the durable catch before any returned provider session',async()=>{
 const source=await readFile(new URL('../src/turn14/commerce-budget-host.js',import.meta.url),'utf8');
 assert.match(source,/\}\)\(\)\.catch\(error => stopCommerceBudgetInitialization\(error\)\)/u);
 assert.equal(await initializeCommerceBudgetHost(),null);
});
