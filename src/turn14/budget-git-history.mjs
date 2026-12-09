import { createHash } from 'node:crypto';
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { validateBudgetLedger, verifyBudgetLedgerTransition } from './budget-ledger-core.mjs';

const SCOPES=Object.freeze({'eastcoastsupra/East-Coast-Offroad':'eci-turn14-budget-offroad-v1',
  'eastcoastsupra/eastcoast_commerce-':'eci-turn14-budget-commerce-v1'});
const sha=s=>typeof s==='string'&&/^[a-f0-9]{40}$/u.test(s);
const fail=code=>{throw Object.assign(new Error(code),{code});};
const blob=bytes=>createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const MAX_REVISIONS=1000,MAX_BYTES=64*1024*1024;

/** No shell and no credential-bearing argument/URL/config file. Error text,
 * stderr and arbitrary Git output never become a report or exception message. */
async function gitCommand(args,{env,input=null,maxBuffer=MAX_BYTES}={}) {
  return new Promise((resolve,reject)=>{
    const child=spawn('git',args,{env,stdio:['pipe','pipe','pipe']}),chunks=[];
    let bytes=0,failed=false;const timer=setTimeout(()=>{failed=true;child.kill('SIGKILL');},120000);
    child.stdout.on('data',b=>{bytes+=b.length;if(bytes>maxBuffer){failed=true;child.kill('SIGKILL');}else chunks.push(b);});
    child.stderr.resume();child.on('error',()=>{clearTimeout(timer);reject(Object.assign(new Error('BUDGET_GIT_UNAVAILABLE'),{code:'BUDGET_GIT_UNAVAILABLE'}));});
    child.on('close',code=>{clearTimeout(timer);if(failed||code!==0)reject(Object.assign(new Error('BUDGET_GIT_HISTORY_UNAVAILABLE'),{code:'BUDGET_GIT_HISTORY_UNAVAILABLE'}));else resolve(Buffer.concat(chunks));});
    child.stdin.end(input??undefined);
  });
}

/** Fetch the fixed budget-only ref once, then authenticate the complete
 * append-only ledger chain locally. Git's object IDs bind the observed REST
 * head/genesis; this replaces O(N) REST reads without weakening each parent
 * reduction. The small Contents SHA-CAS remains the grant's durable writer. */
export async function createBudgetGitHistory({repository,branch,githubToken,policy,profile,
  temporaryRoot=tmpdir(),runCommand=gitCommand}={}) {
  if(SCOPES[repository]!==branch||typeof githubToken!=='string'||!githubToken||typeof runCommand!=='function')fail('BUDGET_GIT_SCOPE_INVALID');
  const temporary=await realpath(temporaryRoot),checkout=await realpath(fileURLToPath(new URL('../../',import.meta.url))),within=relative(checkout,temporary);
  if(within===''||within!=='..'&&!within.startsWith(`..${sep}`)&&!isAbsolute(within))fail('BUDGET_GIT_CACHE_OUTSIDE_CHECKOUT_REQUIRED');
  const directory=await mkdtemp(join(temporary,'eci-budget-history-'));
  const env={PATH:process.env.PATH,LANG:'C',GIT_TERMINAL_PROMPT:'0',GIT_CONFIG_NOSYSTEM:'1',
    GIT_CONFIG_COUNT:'5',GIT_CONFIG_KEY_0:'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0:`AUTHORIZATION: basic ${Buffer.from(`x-access-token:${githubToken}`).toString('base64')}`,
    GIT_CONFIG_KEY_1:'credential.helper',GIT_CONFIG_VALUE_1:'',GIT_CONFIG_KEY_2:'http.followRedirects',GIT_CONFIG_VALUE_2:'false',
    GIT_CONFIG_KEY_3:'fetch.fsckObjects',GIT_CONFIG_VALUE_3:'true',GIT_CONFIG_KEY_4:'transfer.fsckObjects',GIT_CONFIG_VALUE_4:'true'};
  const run=async(args,options={})=>{
    try { const value=await runCommand(args,{env,...options});if(!Buffer.isBuffer(value))fail('BUDGET_GIT_RESPONSE_INVALID');return value; }
    catch(error){fail(/^BUDGET_[A-Z_]+$/u.test(error?.code??'')?error.code:'BUDGET_GIT_HISTORY_UNAVAILABLE');}
  };
  await run(['-c','core.hooksPath=/dev/null','init','--bare','--quiet',directory],{maxBuffer:100000});
  let fetched=false;
  return Object.freeze({
    async verify({commitSha,genesisCommitSha,genesisLedgerSha256,expectedCurrent}) {
      if(!sha(commitSha)||!sha(genesisCommitSha)||!expectedCurrent||expectedCurrent.commitSha!==commitSha)fail('BUDGET_GIT_EXPECTED_HEAD_REQUIRED');
      if(!fetched){await run(['-C',directory,'-c','protocol.file.allow=never','fetch','--quiet','--no-tags','--no-recurse-submodules',
        `--depth=${MAX_REVISIONS+2}`,`https://github.com/${repository}.git`,`refs/heads/${branch}:refs/budget/source`],{maxBuffer:1000000});fetched=true;}
      const verifiedHead=(await run(['-C',directory,'rev-parse','--verify',`${commitSha}^{commit}`],{maxBuffer:1000})).toString('utf8').trim();
      if(verifiedHead!==commitSha)fail('BUDGET_GIT_HEAD_MISMATCH');
      const history=(await run(['-C',directory,'log',`--max-count=${MAX_REVISIONS+2}`,'--format=%H %T %P',commitSha],{maxBuffer:500000})).toString('utf8').trim().split('\n').map(line=>{
        const parts=line.trim().split(/\s+/u);if(parts.some(p=>!sha(p))||parts.length<2||parts.length>3)fail('BUDGET_GIT_LINEAR_HISTORY_REQUIRED');
        return{commitSha:parts[0],treeSha:parts[1],parent:parts[2]??null};});
      if(history.length>MAX_REVISIONS+1||history.at(-1)?.commitSha!==genesisCommitSha||history.at(-1).parent!==null)fail('BUDGET_GIT_GENESIS_OR_HISTORY_LIMIT');
      for(let i=0;i<history.length-1;i++)if(history[i].parent!==history[i+1].commitSha)fail('BUDGET_GIT_LINEAR_HISTORY_REQUIRED');
      const queries=history.flatMap(h=>[h.treeSha,`${h.commitSha}:budget/ledger.json`]).join('\n')+'\n';
      const objects=await run(['-C',directory,'cat-file','--batch'],{input:queries,maxBuffer:MAX_BYTES});let offset=0;
      const readObject=expectedType=>{
        const newline=objects.indexOf(10,offset);if(newline<0)fail('BUDGET_GIT_OBJECT_FRAME_INVALID');
        const m=/^([a-f0-9]{40}) (blob|tree) ([0-9]+)$/u.exec(objects.subarray(offset,newline).toString('ascii'));
        if(!m||m[2]!==expectedType)fail('BUDGET_GIT_OBJECT_FRAME_INVALID');const size=Number(m[3]);
        if(!Number.isSafeInteger(size)||size<1||size>750000||newline+1+size>=objects.length)fail('BUDGET_GIT_OBJECT_FRAME_INVALID');
        const bytes=objects.subarray(newline+1,newline+1+size);offset=newline+1+size+1;
        if(objects[offset-1]!==10||createHash('sha1').update(`${expectedType} ${size}\0`).update(bytes).digest('hex')!==m[1])fail('BUDGET_GIT_OBJECT_HASH_INVALID');
        return{sha:m[1],bytes};
      };
      // A root tree must contain only its budget directory. The path lookup
      // below independently authenticates the only allowed leaf file.
      const values=[];
      for(const h of history){
        const tree=readObject('tree');if(tree.sha!==h.treeSha)fail('BUDGET_GIT_TREE_MISMATCH');
        const marker=Buffer.from('40000 budget\0');
        if(tree.bytes.length!==marker.length+20||!tree.bytes.subarray(0,marker.length).equals(marker))fail('BUDGET_ORPHAN_LEDGER_TREE_REQUIRED');
        const file=readObject('blob');let ledger;
        try{ledger=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(file.bytes));}catch{fail('BUDGET_GIT_LEDGER_JSON_INVALID');}
        ledger=validateBudgetLedger(ledger,policy,{profile,expectedGenesisSha256:genesisLedgerSha256});
        values.push({ledger,fileSha:file.sha,commitSha:h.commitSha,budgetTreeSha:tree.bytes.subarray(marker.length).toString('hex')});
      }
      if(offset!==objects.length)fail('BUDGET_GIT_EXTRA_OBJECT_DATA');
      // Verify budget/ itself has exactly one ordinary ledger.json blob;
      // no hidden workflow, symlink, auxiliary ledger or executable is allowed.
      const subtrees=await run(['-C',directory,'cat-file','--batch'],{input:values.map(v=>v.budgetTreeSha).join('\n')+'\n',maxBuffer:MAX_BYTES});
      let at=0;
      for(const v of values){
        const end=subtrees.indexOf(10,at),m=end<0?null:/^([a-f0-9]{40}) tree ([0-9]+)$/u.exec(subtrees.subarray(at,end).toString('ascii'));
        if(!m||m[1]!==v.budgetTreeSha)fail('BUDGET_ORPHAN_LEDGER_TREE_REQUIRED');const size=Number(m[2]),bytes=subtrees.subarray(end+1,end+1+size);at=end+1+size+1;
        const prefix=Buffer.from('100644 ledger.json\0');
        if(size!==prefix.length+20||at>subtrees.length||subtrees[at-1]!==10||!bytes.subarray(0,prefix.length).equals(prefix)||bytes.subarray(prefix.length).toString('hex')!==v.fileSha||
          createHash('sha1').update(`tree ${size}\0`).update(bytes).digest('hex')!==m[1])fail('BUDGET_ORPHAN_LEDGER_TREE_REQUIRED');
      }
      if(at!==subtrees.length||values[0].fileSha!==expectedCurrent.fileSha||values[0].ledger.sha256!==expectedCurrent.ledger.sha256||values.at(-1).ledger.sequence!==0)fail('BUDGET_GIT_REST_HEAD_MISMATCH');
      for(let i=values.length-2;i>=0;i--)verifyBudgetLedgerTransition(values[i+1].ledger,values[i].ledger,policy);
      return values.map(({budgetTreeSha,...v})=>v);
    }
  });
}
