import test from 'node:test';
import assert from 'node:assert/strict';
import { commerceCheckpointDigest, commerceItemCheckpointContext, createCommerceItemCheckpoint, validateCommerceItemCheckpoint,
  appendCommerceItemPage, projectCommerceItemIdentity, hydrateCommerceItemIdentity } from '../src/turn14/catalog-item-checkpoint.js';
import { selectCommerceItem } from '../src/turn14/commerceCatalog.js';
import { collectCommerceItemIdentities, prepareCommerceExistingPrices } from '../src/turn14/commerce-resumable-catalog.js';
import { updateSitePrices } from '../src/sync/updatePrices.js';
import { Turn14Client } from '../src/turn14/client.js';
import { createSupplierRequestLane } from '../src/turn14/request-lane.js';
import { budgetFixture } from './fixtures/CommerceBudgetFixture.js';
import { TEST_BUDGET_EPOCH } from './fixtures/budget-store-fixture.mjs';

const NOW=new Date('2026-12-09T01:00:00Z'),brands=[{id:'1',name:'Mishimoto'}],existingSkus=['SKU1'],copy=v=>structuredClone(v);
const provenance=(runId='1000')=>({repository:'eastcoastsupra/eastcoast_commerce-',workflowPath:'.github/workflows/CommerceCatalog.yml',workflowName:'Supra and BMW Catalog and Price Check',runId,runAttempt:1,headSha:'b'.repeat(40)});
const request={schemaVersion:1,purpose:'commerce-existing-prices-item-identity-source',mode:'existing-prices-only',brandNames:null,maxPagesPerBrand:1000,maxSourceAgeHours:24};
const context=(runId='1000')=>commerceItemCheckpointContext({provenance:provenance(runId),request,existingSkus,brands,runtimeSha256:'c'.repeat(64)});
const raw=(id='1',extra={})=>({id,attributes:{brand_id:'1',active:true,part_description:'BMW verified supplier text',part_number:'SKU'+id,mfr_part_number:'MPN'+id,
  category:'Cooling',subcategory:'Radiators',units_per_sku:1,barcode:'',dimensions:[{box_number:1,weight:5,length:2,width:2,height:2,purchase_cost:'must-not-leak'}],thumbnail:'',...extra}});
const projected=(id='1')=>projectCommerceItemIdentity(selectCommerceItem(raw(id),brands[0],new Set(existingSkus)));
function complete(now=NOW){return appendCommerceItemPage(createCommerceItemCheckpoint({context:context(),brands,now}),{brandId:'1',page:1,totalPages:1,recordIds:['1'],selectedItems:[projected()],rawPageSha256:'d'.repeat(64),itemsScanned:1,rejectedBrandMismatchItems:0,now});}
const pricing=()=>({data:[{id:'1',attributes:{has_map:true,can_purchase:true,purchase_cost:80,pricelists:[{name:'MAP',price:120}]}}],meta:{total_pages:1}});
const product=()=>({id:'wix-1',name:'Mishimoto BMW radiator',brand:'Mishimoto',sku:'SKU1',visible:true,priceData:{price:100,currency:'USD'},variants:[]});

test('identity-only checkpoints cannot export costs or stale eligibility; tampering and changed request/SKU/runtime/brand context hold',()=>{
  const state=complete(),json=JSON.stringify(state);for(const key of ['"cost"','purchase_cost','"map"','"msrp"','"active"','"restrictions"','"canPurchase"'])assert(!json.includes(key),key);
  const item=hydrateCommerceItemIdentity(state.completedBrands[0].rows[0]);assert.equal(item.active,null);assert.equal(item.canPurchase,null);assert.equal(item.cost,null);assert.equal(item.sourceEvidence.itemIdentityFreshVerified,false);
  for(const key of ['requestSha256','existingIdentifiersSha256','runtimeSha256','brandListSha256'])assert.throws(()=>validateCommerceItemCheckpoint(state,{context:{...context(),[key]:'e'.repeat(64)},brands,now:NOW}),{code:'COMMERCE_CHECKPOINT_CONTEXT_CHANGED'});
  const bad=copy(state);bad.completedBrands[0].rows[0].active=true;delete bad.sha256;bad.sha256=commerceCheckpointDigest(bad);assert.throws(()=>validateCommerceItemCheckpoint(bad,{now:NOW}),{code:'COMMERCE_CHECKPOINT_SCHEMA_INVALID'});
  assert.throws(()=>validateCommerceItemCheckpoint(state,{now:new Date(NOW.getTime()+86400001)}),{code:'COMMERCE_CHECKPOINT_STALE_OR_FUTURE'});
});

test('confirmed item pages resume exactnextpage without duplicates or source clock rebasing, and wrongbrand records stay excluded',async()=>{
  const calls=[],saved=[];let count=0;
  const client={get:async path=>{calls.push(path);count++;return{data:[raw(String(count)),raw('bad'+count,{brand_id:'2'})],meta:{total_pages:2}};}};
  const first=await collectCommerceItemIdentities(client,{context:context(),brands,existingSkus,now:()=>NOW,record:async s=>saved.push(copy(s))});
  assert.equal(first.status,'items-complete-before-writes');assert.equal(first.wixWrites,0);assert.deepEqual(calls,['/v1/items/brand/1?page=1','/v1/items/brand/1?page=2']);
  assert.equal(first.checkpoint.completedBrands[0].rows.length,2);assert.equal(first.checkpoint.completedBrands[0].rejectedBrandMismatchItems,2);
  const partial=saved[1],later=new Date(NOW.getTime()+60000),resumedCalls=[];
  const second=await collectCommerceItemIdentities({get:async path=>{resumedCalls.push(path);return{data:[raw('2')],meta:{total_pages:2}};}},{context:context('1001'),brands,existingSkus,restored:partial,now:()=>later});
  assert.deepEqual(resumedCalls,['/v1/items/brand/1?page=2']);assert.equal(second.checkpoint.startedAt,partial.startedAt);assert.equal(second.checkpoint.context.provenance.runId,'1000');assert.equal(second.checkpoint.producer.runId,'1001');
  assert.deepEqual(second.checkpoint.completedBrands[0].sourceHashes[0],partial.partialBrand.sourceHashes[0]);
  await assert.rejects(collectCommerceItemIdentities({get:async()=>({data:[raw('1')],meta:{total_pages:2}})},{context:context(),brands,existingSkus,restored:partial,now:()=>NOW}),{code:'COMMERCE_CHECKPOINT_PAGE_CHANGED'});
});

test('a real SHA-CAS budget pause resumes persisted pages in a fresh process after allowance clears, without zero seed or wholesale state',async()=>{
  const f=budgetFixture({hour:3}),session=await f.session(2),calls=[];
  const lane=createSupplierRequestLane({now:f.now,sleep:f.sleep});
  const client=new Turn14Client({clientId:'synthetic',clientSecret:'synthetic',baseUrl:'https://api.turn14.com',httpRuntime:{budgetSession:session,requestLane:lane,retries:0,now:f.now,
    fetcher:async url=>{const p=new URL(url).pathname+new URL(url).search;calls.push(p);return url.endsWith('/token')?Response.json({access_token:'synthetic',expires_in:86400}):Response.json({data:[raw('1')],meta:{total_pages:2}});}}});
  const now=()=>new Date(TEST_BUDGET_EPOCH+f.time),first=await collectCommerceItemIdentities(client,{context:context(),brands,existingSkus,now});
  assert.equal(first.status,'items-paused-before-writes');assert.equal(first.checkpoint.partialBrand.nextPage,2);assert.equal(first.wixWrites,0);assert.equal(first.budgetDefer.code,'BUDGET_ROLLING_CAP_EXHAUSTED');assert.equal(f.ledger.seed.hour,1498);
  f.advance(4100000);f.env.GITHUB_RUN_ID='1001';f.addPriorRun({...f.run,id:1001,status:'in_progress',conclusion:null});
  const nextSession=await f.session(2),nextCalls=[],nextLane=createSupplierRequestLane({now:f.now,sleep:f.sleep});
  const nextClient=new Turn14Client({clientId:'synthetic',clientSecret:'synthetic',baseUrl:'https://api.turn14.com',httpRuntime:{budgetSession:nextSession,requestLane:nextLane,retries:0,now:f.now,
    fetcher:async url=>{nextCalls.push(new URL(url).pathname+new URL(url).search);return url.endsWith('/token')?Response.json({access_token:'synthetic',expires_in:86400}):Response.json({data:[raw('2')],meta:{total_pages:2}});}}});
  const next=await collectCommerceItemIdentities(nextClient,{context:context('1001'),brands,existingSkus,restored:first.checkpoint,now});
  assert.equal(next.status,'items-complete-before-writes');assert.deepEqual(nextCalls,['/v1/token','/v1/items/brand/1?page=2']);assert.equal(next.checkpoint.startedAt,first.checkpoint.startedAt);
  assert.equal(f.ledger.seed.hour,1498);assert.equal(f.ledger.reservations.length,2);assert(!JSON.stringify(next.checkpoint).includes('purchase_cost'));
});

test('fresh pricing and exact item preflight finish before existing raise-only updates; cache alone never authorizes a price',async()=>{
  const state=complete(),calls=[],records=[];let current=product(),writes=0;
  const source={get:async path=>{calls.push(path);return path.includes('/pricing/')?pricing():{data:raw('1')};}};
  const result=await prepareCommerceExistingPrices(source,{checkpoint:state,context:context(),brands,contexts:[{products:[current]}],existingSkus,now:()=>NOW,record:async v=>records.push(v)});
  assert.deepEqual(calls,['/v1/pricing/brand/1?page=1','/v1/items/1']);assert.equal(result.preflight.verifiedExistingItemCount,1);assert.equal(result.items[0].cost,80);
  assert(!JSON.stringify(records).includes('purchase_cost'));assert(!JSON.stringify(records).includes('"cost"'));assert(!JSON.stringify(state).includes('"cost"'));
  const wix={getProduct:async()=>({product:copy(current)}),updateProduct:async(_id,patch)=>{writes++;current={...current,priceData:{...current.priceData,...patch.priceData}};},updateVariants:async()=>{throw Error('Unexpected variant write');}};
  const updated=await updateSitePrices({site:{currency:'USD'},client:wix,products:[product()],items:result.items,apply:true,maxUpdates:10,runtime:{sleep:async()=>{}}});
  assert.equal(writes,1);assert.equal(updated.pricesUpdated,1);assert.equal(current.priceData.price,120);
  const cached=hydrateCommerceItemIdentity(state.completedBrands[0].rows[0]);Object.assign(cached,{map:120,cost:80,canPurchase:true});cached.sourceEvidence.pricingStatus='matched';cached.sourceEvidence.mapStatus='valid';
  const held=await updateSitePrices({site:{currency:'USD'},client:wix,products:[product()],items:[cached],apply:true,maxUpdates:10,runtime:{sleep:async()=>{}}});
  assert.equal(held.writeAttempts,0);assert.equal(held.byReason['fresh-supplier-item-required'],1);assert.equal(writes,1);
});

test('changed or unavailable current item eligibility never inherits cached active/restriction facts',async()=>{
  for(const attrs of [{active:false},{mfr_part_number:'DIFFERENT'},{brand_id:'2'}]){
    const result=await prepareCommerceExistingPrices({get:async path=>path.includes('/pricing/')?pricing():{data:raw('1',attrs)}},{checkpoint:complete(),context:context(),brands,contexts:[{products:[product()]}],existingSkus,now:()=>NOW});
    assert.equal(result.preflight.verifiedExistingItemCount,0);assert.equal(result.items[0].active,null);assert.equal(result.items[0].sourceEvidence.itemIdentityFreshVerified,false);
    const held=await updateSitePrices({site:{currency:'USD'},client:{updateProduct:async()=>{throw Error('No write allowed');}},products:[product()],items:result.items,apply:true,maxUpdates:10,runtime:{sleep:async()=>{}}});assert.equal(held.writeAttempts,0);
  }
});


test('fresh identity/application evidence wins while only the current pricing evidence is retained',async()=>{
  const state=complete();assert.equal(state.completedBrands[0].rows[0].sourceEvidence.explicitBmw,true);
  const result=await prepareCommerceExistingPrices({get:async path=>path.includes('/pricing/')?pricing():{data:raw('1',{part_description:'Current product description without a vehicle claim'})}},
    {checkpoint:state,context:context(),brands,contexts:[{products:[product()]}],existingSkus,now:()=>NOW});
  const item=result.items[0];assert.equal(item.sourceEvidence.itemIdentityFreshVerified,true);assert.equal(item.sourceEvidence.explicitBmw,false);
  assert.equal(item.sourceEvidence.explicitSupra,false);assert.equal(item.sourceEvidence.universalDetailing,false);assert.deepEqual(item.targets,[]);
  assert.equal(item.sourceEvidence.pricingStatus,'matched');assert.equal(item.sourceEvidence.mapStatus,'valid');assert.equal(item.map,120);assert.equal(item.cost,80);
});

test('an item ID claimed by two completed brands is held before any fresh pricing or last-wins mapping',()=>{
  const both=[...brands,{id:'2',name:'Other Brand'}],ctx=commerceItemCheckpointContext({provenance:provenance(),request,existingSkus,brands:both,runtimeSha256:'c'.repeat(64)});
  const first=appendCommerceItemPage(createCommerceItemCheckpoint({context:ctx,brands:both,now:NOW}),{brandId:'1',page:1,totalPages:1,recordIds:['1'],selectedItems:[projected()],rawPageSha256:'d'.repeat(64),itemsScanned:1,rejectedBrandMismatchItems:0,now:NOW});
  const duplicate={...projected(),brandId:'2',brand:'Other Brand'};
  assert.throws(()=>appendCommerceItemPage(first,{brandId:'2',page:1,totalPages:1,recordIds:['1'],selectedItems:[duplicate],rawPageSha256:'e'.repeat(64),itemsScanned:1,rejectedBrandMismatchItems:0,now:NOW}),{code:'COMMERCE_CHECKPOINT_DUPLICATE_ITEM_ID'});
});
