import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {BUDGET_PROVIDER_ENTRIES} from '../src/turn14/budget-producer-source.mjs';
const step='Prepare immutable physical budget artifact runtime';
const profile=JSON.parse(await readFile(new URL('../config/turn14-budget-host.json',import.meta.url),'utf8')).profile;
const readWorkflow=async name=>(await readFile(`.github/workflows/${name}`,'utf8')).replace(/\r\n/gu,'\n');
const sample=profile==='offroad'?'bulk-refresh.yml':'CommerceCatalog.yml';
const section=(text,name)=>{const start=text.indexOf(`      - name: ${name}\n`);assert.ok(start>=0,name);const end=text.indexOf('\n      - ',start+1);return text.slice(start,end<0?undefined:end);};
test('every known profile provider runs after the single source-controlled SDK step in github-script, with its original fixed command',async()=>{
 for(const [workflow,entries]of Object.entries(BUDGET_PROVIDER_ENTRIES[profile])){
  const text=await readWorkflow(workflow);assert.equal(text.split(`- name: ${step}`).length,2,workflow);
  const setup=section(text,step);assert.match(setup,/@actions\/artifact@2\.3\.2/u);assert.match(setup,/policy\.enabled !== host\.enabled/u);
  assert.doesNotMatch(setup,/secrets\.|GITHUB_TOKEN|TURN14_CLIENT/u);
  assert.match(text,/permissions:\n  contents: write\n  actions: read/u);
  assert.ok(text.includes(`group: ${profile==='offroad'?'eastcoastoffroad-catalog':'eastcoast-commerce-writes'}`));assert.match(text,/cancel-in-progress: false/u);
  const commands=[...text.matchAll(/^            const command = (".*");$/gmu)].map(m=>JSON.parse(m[1]));
  assert.equal(commands.length,entries.length,workflow);
  assert.deepEqual([...new Set(commands.flatMap(c=>[...c.matchAll(/\bnode (scripts\/[A-Za-z0-9_-]+\.mjs)/gu)].map(m=>m[1])))],entries,workflow);
  const providerStart=text.indexOf('        uses: actions/github-script@v7');assert.ok(providerStart>text.indexOf(`- name: ${step}`));
  assert.equal(text.match(/        uses: actions\/github-script@v7/gu)?.length,entries.length);
  assert.match(text,/GITHUB_TOKEN: \$\{\{ github\.token \}\}/u);
 }
});
test('the real checked-in SDK bootstrap is a no-op while source flags are OFF and refuses mismatches before npm',async()=>{
 const workflow=await readWorkflow(sample),setup=section(workflow,step);
 const script=setup.split("node --input-type=module <<'NODE'\n")[1].split('\n          NODE')[0].split('\n').map(l=>l.slice(10)).join('\n');
 const executable=script.replace(/^import .*;\n/gmu,'');
 for(const [policy,host]of [[false,false],[true,false],[false,true]]){
  const calls=[];const run=new Function('readFileSync','spawnSync','join','process',executable);
  const read=path=>JSON.stringify({enabled:path.includes('policy')?policy:host});
  if(policy===host)run(read,(...args)=>{calls.push(args);return{status:0};},(...a)=>a.join('/'),{env:{RUNNER_TEMP:'/synthetic'}});
  else assert.throws(()=>run(read,(...args)=>{calls.push(args);},(...a)=>a.join('/'),{env:{RUNNER_TEMP:'/synthetic'}}),/BUDGET_SOURCE_FLAG_MISMATCH/u);
  assert.equal(calls.length,0);
 }
});
test('the same bootstrap pins one SDK install, ignores package scripts and stops on installation uncertainty',async()=>{
 const setup=section(await readWorkflow(sample),step);
 const executable=setup.split("node --input-type=module <<'NODE'\n")[1].split('\n          NODE')[0].split('\n').map(l=>l.slice(10)).join('\n').replace(/^import .*;\n/gmu,'');
 const run=new Function('readFileSync','spawnSync','join','process',executable),calls=[];
 const args=[()=>'{"enabled":true}',(...args)=>{calls.push(args);return{status:0};},(...a)=>a.join('/'),{env:{RUNNER_TEMP:'/synthetic'}}];
 run(...args);assert.equal(calls.length,1);assert.equal(calls[0][0],'npm');assert.ok(calls[0][1].includes('--ignore-scripts'));assert.equal(calls[0][1].at(-1),'@actions/artifact@2.3.2');
 assert.throws(()=>run(args[0],()=>({error:new Error('offline test')}),args[2],args[3]),/BUDGET_ARTIFACT_RUNTIME_INSTALL_FAILED/u);
 assert.throws(()=>run(args[0],()=>({status:1}),args[2],args[3]),/BUDGET_ARTIFACT_RUNTIME_INSTALL_FAILED/u);
});
