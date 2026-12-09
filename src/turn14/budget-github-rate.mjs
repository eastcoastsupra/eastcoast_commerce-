import {budgetDigest} from './budget-ledger-core.mjs';
const pauses=new WeakMap(),DAY=86400000;
export const GITHUB_PROVIDER_REST_HEADROOM=200;
const object=x=>x!==null&&typeof x==='object'&&!Array.isArray(x),int=x=>Number.isSafeInteger(x)&&x>=0;
const fail=()=>{throw Object.assign(new Error('BUDGET_GITHUB_RATE_PROOF_INVALID'),{code:'BUDGET_GITHUB_RATE_PROOF_INVALID'});};
const scope=p=>typeof p==='string'&&/^\/repos\/(?:eastcoastsupra\/East-Coast-Offroad|eastcoastsupra\/eastcoast_commerce-)\//u.test(p)&&!/[\r\n#]/u.test(p)&&!p.split('/').includes('..');
const exact=(x,keys)=>{if(!object(x)||Object.keys(x).sort().join(',')!==[...keys].sort().join(','))fail();};
function validateBase(p){
 exact(p,['schemaVersion','purpose','resource','reason','status','limit','remaining','resetAtMs','retryAfterMs','retryNotBeforeMs','serverClock','method','route']);
 exact(p.serverClock,['earliestMs','latestMs']);const c=p.serverClock;
 if(p.schemaVersion!==1||p.purpose!=='github-rest-rate-pause'||!['core','secondary'].includes(p.resource)||!['exhausted','retry-after','pre-provider-headroom'].includes(p.reason)||!int(p.status)||p.status<100||p.status>599||
  !['GET','POST','PUT'].includes(p.method)||!scope(p.route)||p.route.includes('?')||!int(c.earliestMs)||!int(c.latestMs)||c.latestMs<c.earliestMs||c.latestMs-c.earliestMs>30000||
  p.limit!==null&&(!int(p.limit)||p.limit<1)||p.remaining!==null&&(!int(p.remaining)||p.limit!==null&&p.remaining>p.limit)||
  p.resetAtMs!==null&&(!int(p.resetAtMs)||p.resetAtMs>c.latestMs+DAY)||p.retryAfterMs!==null&&(!int(p.retryAfterMs)||p.retryAfterMs<1||p.retryAfterMs>DAY)||!int(p.retryNotBeforeMs))fail();
 const exhausted=[403,429].includes(p.status)&&p.remaining===0&&p.resetAtMs!==null;
 const advice=[403,429].includes(p.status)&&p.retryAfterMs!==null;
 const headroom=p.status>=200&&p.status<300&&p.remaining!==null&&p.remaining<GITHUB_PROVIDER_REST_HEADROOM&&p.resetAtMs!==null;
 if(p.reason==='exhausted'&&!exhausted||p.reason==='retry-after'&&!advice||p.reason==='pre-provider-headroom'&&!headroom||p.resource==='secondary'&&p.reason!=='retry-after')fail();
 if(p.retryNotBeforeMs<c.latestMs||p.resetAtMs!==null&&p.retryNotBeforeMs<p.resetAtMs||p.retryAfterMs!==null&&p.retryNotBeforeMs<c.latestMs+p.retryAfterMs||p.retryNotBeforeMs>c.latestMs+DAY+60000)fail();
 return p;
}
export function validateGithubRateProof(input){
 if(!object(input)||typeof input.sha256!=='string'||!/^[a-f0-9]{64}$/u.test(input.sha256))fail();const p=structuredClone(input);delete p.sha256;
 validateBase(p);if(budgetDigest(p)!==input.sha256)fail();return structuredClone(input);
}
/** Call only on an actual fixed-GitHub response. The serialized proof is not
 * an initializer capability: ledger-store separately binds private bootstrap
 * context and whether any physical grant has already been acknowledged. */
export function githubRatePause(response,{method,path,serverClock,clockSafetyMs=5000,reserveRemaining=0}={}){
 if(!scope(path)||!['GET','POST','PUT'].includes(method)||!object(serverClock)||!int(clockSafetyMs)||clockSafetyMs>60000||![0,GITHUB_PROVIDER_REST_HEADROOM].includes(reserveRemaining))return null;
 const header=name=>response?.headers?.get?.(name),number=(name,positive=false)=>{const raw=header(name);if(raw===null||raw===undefined||raw==='')return null;if(!/^\d+$/u.test(raw))return NaN;const n=Number(raw);return int(n)&&(!positive||n>0)?n:NaN;};
 const limit=number('x-ratelimit-limit',true),remaining=number('x-ratelimit-remaining'),reset=number('x-ratelimit-reset');
 let retryAfterMs=null;const retry=header('retry-after');if(retry!==null&&retry!==undefined&&retry!==''){
  if(/^\d+$/u.test(retry))retryAfterMs=Number(retry)*1000;else{const d=/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(retry)?Date.parse(retry):NaN;retryAfterMs=Number.isFinite(d)?Math.max(1,d-serverClock.earliestMs):NaN;}}
 const status=response?.status,resetAtMs=reset===null?null:reset*1000;
 const exhausted=[403,429].includes(status)&&remaining===0&&resetAtMs!==null;
 const advice=[403,429].includes(status)&&retryAfterMs!==null;
 const headroom=status>=200&&status<300&&reserveRemaining===GITHUB_PROVIDER_REST_HEADROOM&&remaining!==null&&remaining<reserveRemaining&&resetAtMs!==null;
 if(!exhausted&&!advice&&!headroom)return null;
 const rawResource=header('x-ratelimit-resource');if(rawResource&&rawResource!=='core')return null;
 const reason=exhausted?'exhausted':advice?'retry-after':'pre-provider-headroom',resource=rawResource==='core'||reason!=='retry-after'?'core':'secondary';
 const retryNotBeforeMs=Math.max(serverClock.latestMs+clockSafetyMs,resetAtMs===null?0:resetAtMs+clockSafetyMs,retryAfterMs===null?0:serverClock.latestMs+retryAfterMs+clockSafetyMs);
 const raw={schemaVersion:1,purpose:'github-rest-rate-pause',resource,reason,status,limit,remaining,resetAtMs,retryAfterMs,retryNotBeforeMs,serverClock:structuredClone(serverClock),method,route:path.split('?')[0]};
 try{validateBase(raw);}catch{return null;}
 const proof={...raw,sha256:budgetDigest(raw)},error=Object.assign(new Error('BUDGET_GITHUB_RATE_PAUSED'),{code:'BUDGET_GITHUB_RATE_PAUSED',retryNotBeforeMs});pauses.set(error,proof);return error;
}
export const githubRatePauseEvidence=error=>{const p=pauses.get(error);return p?structuredClone(p):null;};

/** Sanitized observation only; no quota permission or token value. */
export function githubRateObservation(response,serverClock){
 const number=name=>{const raw=response?.headers?.get?.(name);if(typeof raw!=='string'||!/^\d+$/u.test(raw))return null;const n=Number(raw);return int(n)?n:null;};
 const reset=number('x-ratelimit-reset');return{status:response?.status??null,resource:response?.headers?.get?.('x-ratelimit-resource')==='core'?'core':null,
  limit:number('x-ratelimit-limit'),remaining:number('x-ratelimit-remaining'),resetAtMs:reset!==null&&int(reset*1000)?reset*1000:null,serverClock:structuredClone(serverClock)};
}
