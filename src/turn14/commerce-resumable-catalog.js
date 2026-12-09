import { normalizeCommerceBrands, selectCommerceItem, commerceRetailPrices } from './commerceCatalog.js';
import { isCommerceBudgetAdmissionStop } from './physical-budget.js';
import { commerceCheckpointDigest, createCommerceItemCheckpoint, validateCommerceItemCheckpoint,
  appendCommerceItemPage, projectCommerceItemIdentity, hydrateCommerceItemIdentity } from './catalog-item-checkpoint.js';
import { buildSupplierMatchIndex, resolveCatalogProduct } from '../sync/catalogMatch.js';

const fail=code=>{throw Object.assign(new Error(code),{code});};
export const isCommerceRollingBudgetDefer = error => isCommerceBudgetAdmissionStop(error) && error.budgetCode === 'BUDGET_ROLLING_CAP_EXHAUSTED' &&
  ['hour','day'].includes(error.window) && Number.isSafeInteger(error.retryNotBeforeMs) && error.retryNotBeforeMs>=0;
const pageCount=response=>{const n=Number(response?.meta?.total_pages??1);if(!Array.isArray(response?.data)||!Number.isSafeInteger(n)||n<1||n>1000)fail('COMMERCE_CATALOG_PAGE_CONTRACT_INVALID');return n;};
export async function readCommerceCheckpointBrands(client,{brandNames}={}){return normalizeCommerceBrands(await client.get('/v1/brands'),brandNames);}

/** No Wix interface is accepted: this producer cannot mutate a storefront.
 * It keeps confirmed identity pages only and never stops merely at chunk200. */
export async function collectCommerceItemIdentities(client,{context,brands,existingSkus,restored=null,now=()=>new Date(),record=async()=>{}}={}){
  let state=restored?validateCommerceItemCheckpoint(restored,{context,brands,now:now()}):createCommerceItemCheckpoint({context,brands,now:now()});
  const identifiers=new Set(existingSkus.map(s=>s.trim().toUpperCase()).filter(Boolean));let reads=0;
  await record(state);
  try{
    while(state.status!=='items-complete'){
      const brand=brands[state.completedBrands.length],page=state.partialBrand?.nextPage??1;
      const response=await client.get(`/v1/items/brand/${encodeURIComponent(brand.id)}?page=${page}`);reads++;
      const totalPages=pageCount(response),ids=[],selected=[];let rejected=0;
      for(const row of response.data){
        if(typeof row?.id!=='string'||!row.id.trim()||row.id.trim()!==row.id)fail('COMMERCE_CATALOG_ITEM_IDENTIFIER_INVALID');ids.push(row.id);
        const attrs=row.attributes??{};
        if(attrs.brand_id!==undefined&&String(attrs.brand_id)!==brand.id){rejected++;continue;}
        const item=selectCommerceItem(row,brand,identifiers);if(item)selected.push(projectCommerceItemIdentity(item));
      }
      state=appendCommerceItemPage(state,{brandId:brand.id,page,totalPages,recordIds:ids,selectedItems:selected,
        rawPageSha256:commerceCheckpointDigest(response),itemsScanned:ids.length,rejectedBrandMismatchItems:rejected,now:now(),producer:context.provenance});
      await record(state);
    }
    return{checkpoint:state,status:'items-complete-before-writes',reads,paused:false,readOnly:true,wixWrites:0,supplierBusinessWrites:0};
  }catch(error){
    if(!isCommerceRollingBudgetDefer(error))throw error;
    return{checkpoint:state,status:'items-paused-before-writes',reads,paused:true,readOnly:true,wixWrites:0,supplierBusinessWrites:0,
      budgetDefer:{code:error.budgetCode,window:error.window,retryNotBeforeMs:error.retryNotBeforeMs}};
  }
}

function summaryFor(checkpoint,allBrands){
  const b=checkpoint.completedBrands;
  return{brandsTotal:allBrands.length,brandsSelected:checkpoint.brands.length,brandsCompleted:b.length,brandsFailed:0,requests:1,itemPages:b.reduce((n,v)=>n+v.totalPages,0),pricingPages:0,
    itemsScanned:b.reduce((n,v)=>n+v.itemsScanned,0),itemsRetained:b.reduce((n,v)=>n+v.rows.length,0),pricesScanned:0,missingPrices:0,ambiguousPrices:0,unavailableMap:0,notPurchasable:0,
    supraTargets:0,bmwTargets:0,existingSkuOnly:0,rejectedBrandMismatchItems:b.reduce((n,v)=>n+v.rejectedBrandMismatchItems,0),brandsWithRejectedItems:b.filter(v=>v.rejectedBrandMismatchItems>0).length,
    failureReasonCounts:{},failureHttpStatusCounts:{}};
}
/** Pricing/costs exist only inside this fresh invocation. Every existing-match
 * candidate also requires an exact current item response before Wix engines run. */
export async function prepareCommerceExistingPrices(client,{checkpoint,context,brands,allBrands=brands,contexts,existingSkus,now=()=>new Date(),record=async()=>{}}={}){
  const state=validateCommerceItemCheckpoint(checkpoint,{context,brands,now:now()});if(state.status!=='items-complete')fail('COMMERCE_ITEM_SOURCE_INCOMPLETE');
  if(!Array.isArray(contexts)||contexts.some(c=>!Array.isArray(c.products)))fail('COMMERCE_PRICE_CONTEXT_INVALID');
  const items=state.completedBrands.flatMap(b=>b.rows.map(hydrateCommerceItemIdentity)),summary=summaryFor(state,allBrands),byId=new Map(items.map(i=>[i.itemId,i]));
  for(const brand of brands){
    const retained=items.filter(i=>i.brandId===brand.id);if(!retained.length)continue;
    const wanted=new Set(retained.map(i=>i.itemId)),prices=new Map(),duplicates=new Set();let totalPages=1;
    for(let page=1;page<=totalPages;page++){
      const response=await client.get(`/v1/pricing/brand/${encodeURIComponent(brand.id)}?page=${page}`);summary.requests++;const total=pageCount(response);
      if(page>1&&total!==totalPages)fail('COMMERCE_PRICING_PAGINATION_CHANGED');totalPages=total;summary.pricingPages++;
      for(const price of response.data){summary.pricesScanned++;if(typeof price?.id!=='string'||!wanted.has(price.id))continue;if(prices.has(price.id))duplicates.add(price.id);else prices.set(price.id,price);}
    }
    const checkedAt=now().toISOString();
    for(const item of retained){
      const price=prices.get(item.itemId);if(!price||duplicates.has(item.itemId)){summary[duplicates.has(item.itemId)?'ambiguousPrices':'missingPrices']++;continue;}
      const value=commerceRetailPrices(price);item.canPurchase=typeof price.attributes?.can_purchase==='boolean'?price.attributes.can_purchase:null;item.map=value.map;item.msrp=value.msrp;item.cost=value.cost;
      Object.assign(item.sourceEvidence,{pricingStatus:'matched',mapStatus:value.mapStatus,msrpPriceList:value.msrpPriceList,pricingCheckedAt:checkedAt});
    }
    await record({phase:'fresh-pricing-before-writes',summary:{...summary}});
  }
  const index=buildSupplierMatchIndex(items),needed=new Set();
  for(const {products} of contexts)for(const product of products){if(product.visible===false)continue;for(const target of resolveCatalogProduct(product,index).targets)needed.add(target.supplierItemId);}
  const identifiers=new Set(existingSkus.map(s=>s.trim().toUpperCase()).filter(Boolean));let verified=0,held=0;
  for(const id of needed){
    const cached=byId.get(id),brand=brands.find(b=>b.id===cached?.brandId);if(!cached||!brand)fail('COMMERCE_CURRENT_ITEM_SELECTION_INVALID');
    let response;
    try{response=await client.get(`/v1/items/${encodeURIComponent(id)}`);summary.requests++;}
    catch(error){if(isCommerceBudgetAdmissionStop(error)||[401,403].includes(error?.status))throw error;held++;continue;}
    const source=response?.data,attrs=source?.attributes;
    if(source?.id!==id||!attrs||String(attrs.brand_id)!==brand.id){held++;continue;}
    const fresh=selectCommerceItem(source,brand,identifiers);
    if(!fresh||fresh.itemId!==cached.itemId||fresh.brandId!==cached.brandId||fresh.sku!==cached.sku||fresh.mpn!==cached.mpn){held++;continue;}
    const price={map:cached.map,msrp:cached.msrp,cost:cached.cost,canPurchase:cached.canPurchase};
    const pricingEvidence=Object.fromEntries(['pricingStatus','mapStatus','msrpPriceList','pricingCheckedAt'].map(key=>[key,cached.sourceEvidence[key]]));
    Object.assign(cached,fresh,price,{sourceEvidence:{...fresh.sourceEvidence,...pricingEvidence,itemIdentityFreshVerified:true,itemCheckedAt:now().toISOString()}});verified++;
  }
  summary.unavailableMap=items.filter(i=>i.map===null).length;summary.notPurchasable=items.filter(i=>i.canPurchase!==true).length;
  summary.supraTargets=items.filter(i=>i.targets.includes('eastcoastsupra')).length;summary.bmwTargets=items.filter(i=>i.targets.includes('ecbmw')).length;summary.existingSkuOnly=items.filter(i=>i.targets.length===0).length;
  await record({phase:'fresh-item-eligibility-before-writes',summary:{...summary},matchedExistingItemCount:needed.size,verifiedExistingItemCount:verified,heldExistingItemCount:held});
  return{items,summary,preflight:{matchedExistingItemCount:needed.size,verifiedExistingItemCount:verified,heldExistingItemCount:held},wixWrites:0};
}
