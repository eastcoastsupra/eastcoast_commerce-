import {readFile,mkdir,realpath,open,rename} from 'node:fs/promises';
import {resolve,dirname,relative,isAbsolute,sep,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {captureBudgetCutover,buildBudgetCutoverBundle} from '../src/turn14/budget-cutover-bundle.mjs';
const fail=code=>{throw Object.assign(new Error(code),{code});};
const parse=argv=>{const out={};for(let n=0;n<argv.length;n+=2){const key=argv[n]?.replace(/^--/u,'');if(!['profile','contracts','historical-inventory','residual','reference','output','evidence'].includes(key)||Object.hasOwn(out,key)||typeof argv[n+1]!=='string'||!argv[n+1])fail('BUDGET_CUTOVER_ARGUMENTS_INVALID');out[key]=argv[n+1];}for(const key of ['profile','contracts','historical-inventory','residual','reference','output'])if(!out[key])fail('BUDGET_CUTOVER_ARGUMENTS_INVALID');return out;};
async function main(){
 const args=parse(process.argv.slice(2)),policy=JSON.parse(await readFile(new URL('../config/turn14-budget-policy.json',import.meta.url),'utf8')),
  reviewedContracts=JSON.parse(await readFile(args.contracts,'utf8')),historicalInventory=JSON.parse(await readFile(args['historical-inventory'],'utf8')),residual=JSON.parse(await readFile(args.residual,'utf8'));
 const evidence=args.evidence?JSON.parse(await readFile(args.evidence,'utf8')):await captureBudgetCutover({profile:args.profile,policy,reviewedContracts,token:process.env.GITHUB_TOKEN||process.env.GH_TOKEN});
 const bundle=buildBudgetCutoverBundle({profile:args.profile,policy,evidence,reviewedContracts,historicalInventory,residual,reference:args.reference});
 const output=resolve(args.output),parent=await realpath(dirname(output)),checkout=await realpath(fileURLToPath(new URL('../',import.meta.url))),inside=relative(checkout,parent);
 if(inside===''||inside!=='..'&&!inside.startsWith(`..${sep}`)&&!isAbsolute(inside))fail('BUDGET_CUTOVER_OUTPUT_OUTSIDE_CHECKOUT_REQUIRED');
 if(join(parent,output.split(sep).at(-1))!==output)fail('BUDGET_CUTOVER_OUTPUT_REALPATH_REQUIRED');
 await mkdir(output,{mode:0o700});
 const files={'capture.json':evidence,'reviewed-source-contracts.json':reviewedContracts,'prior-known-run-inventory.json':historicalInventory,'residual.json':residual,'bundle.json':bundle,
  'ledger.json':bundle.state,'original-residual-accounting.json':bundle.ledger,'initial-debt.json':bundle.initialHistoricalDebt,
  'activation-proposal.json':{enabled:false,...bundle.activationProposal},'report.json':{purpose:bundle.purpose,enabled:false,reviewRequired:true,profile:bundle.profile,repository:bundle.repository,
   providerCalls:0,repositoryWrites:0,buckets:bundle.initialHistoricalDebt.buckets.length,evidenceSha256:bundle.evidenceSha256,usageAtCutover:bundle.usageAtCutover}};
 for(const [name,value]of Object.entries(files)){const tmp=join(output,`${name}.tmp`),f=await open(tmp,'wx',0o600);try{await f.writeFile(JSON.stringify(value,null,2)+'\n');await f.sync();}finally{await f.close();}await rename(tmp,join(output,name));}
 const d=await open(output,'r');try{await d.sync();}finally{await d.close();}
 console.log(JSON.stringify({status:'prepared-for-review',profile:bundle.profile,buckets:bundle.initialHistoricalDebt.buckets.length,providerCalls:0,repositoryWrites:0,enabled:false}));
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{console.error(/^BUDGET_[A-Z_]+$/u.test(error?.code??'')?error.code:'BUDGET_CUTOVER_PREPARATION_STOPPED');process.exitCode=1;});
