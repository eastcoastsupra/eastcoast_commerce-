import { createHash } from 'node:crypto';

const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const hash = v => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
const identifier = v => typeof v === 'string' && v.length > 0 && v.length <= 200 && v.trim() === v;
const nonnegative = v => Number.isSafeInteger(v) && v >= 0;
const copy = v => structuredClone(v);
const fail = code => { throw Object.assign(new Error(code), { code }); };
const stable = v => Array.isArray(v) ? v.map(stable) : object(v) ? Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])])) : v;
export const commerceCheckpointDigest = v => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(stable(v))).digest('hex');
const iso = now => { if (!(now instanceof Date) || !Number.isFinite(now.getTime())) fail('COMMERCE_CHECKPOINT_CLOCK_INVALID'); return now.toISOString(); };
const exact = (v, keys) => { if (!object(v) || Object.keys(v).sort().join(',') !== [...keys].sort().join(',')) fail('COMMERCE_CHECKPOINT_SCHEMA_INVALID'); };
const metadataKeys = ['repository','workflowPath','workflowName','runId','runAttempt','headSha'];
function provenance(v) {
  exact(v,metadataKeys);
  if(v.repository!=='eastcoastsupra/eastcoast_commerce-' || v.workflowPath!=='.github/workflows/CommerceCatalog.yml' ||
    v.workflowName!=='Supra and BMW Catalog and Price Check' || !/^[1-9]\d*$/u.test(v.runId??'') || v.runAttempt!==1 || !/^[a-f0-9]{40}$/u.test(v.headSha??''))fail('COMMERCE_CHECKPOINT_PROVENANCE_INVALID');
  return copy(v);
}
function brandsValue(brands) {
  if(!Array.isArray(brands)||brands.length>10000)fail('COMMERCE_CHECKPOINT_BRANDS_INVALID');
  const seen=new Set();for(const b of brands){exact(b,['id','name']);if(!identifier(b.id)||typeof b.name!=='string'||!b.name.trim()||seen.has(b.id))fail('COMMERCE_CHECKPOINT_BRANDS_INVALID');seen.add(b.id);}return copy(brands);
}
export function commerceItemCheckpointContext({provenance: p,request,existingSkus,brands,runtimeSha256}) {
  if(!object(request)||!Array.isArray(existingSkus)||existingSkus.some(s=>typeof s!=='string')||!hash(runtimeSha256))fail('COMMERCE_CHECKPOINT_CONTEXT_INVALID');
  return {requestSha256:commerceCheckpointDigest(request),existingIdentifiersSha256:commerceCheckpointDigest([...new Set(existingSkus.map(s=>s.trim().toUpperCase()).filter(Boolean))].sort()),
    runtimeSha256,brandListSha256:commerceCheckpointDigest(brandsValue(brands)),provenance:provenance(p)};
}
function validateContext(v){exact(v,['requestSha256','existingIdentifiersSha256','runtimeSha256','brandListSha256','provenance']);for(const key of ['requestSha256','existingIdentifiersSha256','runtimeSha256','brandListSha256'])if(!hash(v[key]))fail('COMMERCE_CHECKPOINT_CONTEXT_INVALID');provenance(v.provenance);return v;}
const rowKeys=['itemId','brandId','brand','mpn','sku','description','category','subcategory','unitsPerSku','barcode','shippingDimensions','thumbnail','targets','sourceEvidence'];
const evidenceKeys=['basis','descriptionField','explicitSupra','explicitBmw','universalDetailing','matchedExistingIdentifiers'];
function identity(v){
  exact(v,rowKeys);exact(v.sourceEvidence,evidenceKeys);
  if(!identifier(v.itemId)||!identifier(v.brandId)||typeof v.brand!=='string'||!v.brand.trim())fail('COMMERCE_CHECKPOINT_IDENTITY_INVALID');
  for(const k of ['mpn','sku','description','category','subcategory','barcode','thumbnail'])if(typeof v[k]!=='string'||v[k].length>100000)fail('COMMERCE_CHECKPOINT_IDENTITY_INVALID');
  if(v.unitsPerSku!==null&&(!Number.isSafeInteger(v.unitsPerSku)||v.unitsPerSku<1))fail('COMMERCE_CHECKPOINT_IDENTITY_INVALID');
  if(!Array.isArray(v.targets)||new Set(v.targets).size!==v.targets.length||v.targets.some(t=>!['eastcoastsupra','ecbmw'].includes(t)))fail('COMMERCE_CHECKPOINT_IDENTITY_INVALID');
  if(!Array.isArray(v.shippingDimensions))fail('COMMERCE_CHECKPOINT_IDENTITY_INVALID');
  for(const b of v.shippingDimensions){exact(b,['boxNumber','weight','length','width','height']);for(const n of Object.values(b))if(n!==null&&!(typeof n==='number'&&Number.isFinite(n))&&typeof n!=='string')fail('COMMERCE_CHECKPOINT_IDENTITY_INVALID');}
  const e=v.sourceEvidence;if(typeof e.basis!=='string'||e.descriptionField!=='attributes.part_description'||['explicitSupra','explicitBmw','universalDetailing'].some(k=>typeof e[k]!=='boolean')||!Array.isArray(e.matchedExistingIdentifiers)||e.matchedExistingIdentifiers.some(s=>typeof s!=='string'))fail('COMMERCE_CHECKPOINT_IDENTITY_INVALID');
  return copy(v);
}
/** Only identifiers and source text used to rediscover existing price matches.
 * Eligibility, restrictions, all pricing and wholesale amounts are excluded. */
export function projectCommerceItemIdentity(item){
  const row=Object.fromEntries(rowKeys.filter(k=>!['shippingDimensions','sourceEvidence'].includes(k)).map(k=>[k,item[k]]));
  row.shippingDimensions=(item.shippingDimensions??[]).map(b=>Object.fromEntries(['boxNumber','weight','length','width','height'].map(k=>[k,b[k]??null])));
  row.sourceEvidence=Object.fromEntries(evidenceKeys.map(k=>[k,item.sourceEvidence?.[k]]));return identity(row);
}
export function hydrateCommerceItemIdentity(row){return {...identity(row),active:null,canPurchase:null,restrictions:{},map:null,msrp:null,cost:null,currency:'USD',
  sourceEvidence:{...row.sourceEvidence,pricingStatus:'missing',mapStatus:'missing-pricing',msrpPriceList:null,itemIdentityFreshVerified:false}};}
const seal=v=>{const plain=copy(v);delete plain.sha256;return {...plain,sha256:commerceCheckpointDigest(plain)};};
export function createCommerceItemCheckpoint({context,brands,now=new Date()}){
  validateContext(context);const accountBrands=brandsValue(brands);if(context.brandListSha256!==commerceCheckpointDigest(accountBrands))fail('COMMERCE_CHECKPOINT_CONTEXT_INVALID');
  const at=iso(now);return seal({schemaVersion:1,purpose:'commerce-supplier-item-identity-checkpoint',context:copy(context),producer:provenance(context.provenance),startedAt:at,updatedAt:at,
    brands:accountBrands,completedBrands:[],partialBrand:null,status:accountBrands.length?'items-partial':'items-complete'});
}
function validateBrand(b,expected,{complete}){
  const common=['brandId','brandName','startedAt','totalPages','sourceHashes','rows','itemsScanned','rejectedBrandMismatchItems'];
  exact(b,complete?[...common,'completedAt']:[...common,'nextPage','seenIds']);
  if(b.brandId!==expected.id||b.brandName!==expected.name||!Number.isFinite(Date.parse(b.startedAt))||!Number.isSafeInteger(b.totalPages)||b.totalPages<1||b.totalPages>1000||
    !Array.isArray(b.sourceHashes)||b.sourceHashes.some(h=>!hash(h))||!Array.isArray(b.rows)||!nonnegative(b.itemsScanned)||!nonnegative(b.rejectedBrandMismatchItems)||b.rejectedBrandMismatchItems>b.itemsScanned)fail('COMMERCE_CHECKPOINT_BRAND_INVALID');
  const ids=new Set();for(const row of b.rows){identity(row);if(row.brandId!==b.brandId||row.brand!==b.brandName||ids.has(row.itemId))fail('COMMERCE_CHECKPOINT_BRAND_INVALID');ids.add(row.itemId);}
  if(complete){if(b.sourceHashes.length!==b.totalPages||!Number.isFinite(Date.parse(b.completedAt))||Date.parse(b.completedAt)<Date.parse(b.startedAt))fail('COMMERCE_CHECKPOINT_BRAND_INVALID');}
  else if(!Number.isSafeInteger(b.nextPage)||b.nextPage<2||b.nextPage>b.totalPages||b.sourceHashes.length!==b.nextPage-1||!Array.isArray(b.seenIds)||new Set(b.seenIds).size!==b.seenIds.length||b.seenIds.some(id=>!identifier(id))||b.rows.some(row=>!b.seenIds.includes(row.itemId)))fail('COMMERCE_CHECKPOINT_BRAND_INVALID');
}
export function validateCommerceItemCheckpoint(input,{context,brands,now=new Date(),maxAgeHours=24}={}){
  exact(input,['schemaVersion','purpose','context','producer','startedAt','updatedAt','brands','completedBrands','partialBrand','status','sha256']);validateContext(input.context);provenance(input.producer);
  if(input.schemaVersion!==1||input.purpose!=='commerce-supplier-item-identity-checkpoint'||!hash(input.sha256)||seal(input).sha256!==input.sha256||!['items-partial','items-complete'].includes(input.status)||!Array.isArray(input.completedBrands))fail('COMMERCE_CHECKPOINT_INTEGRITY_INVALID');
  const at=Date.parse(iso(now)),started=Date.parse(input.startedAt),updated=Date.parse(input.updatedAt);if(!Number.isFinite(maxAgeHours)||maxAgeHours<=0||maxAgeHours>24||!Number.isFinite(started)||!Number.isFinite(updated)||started>updated||updated>at||at-started>maxAgeHours*3600000)fail('COMMERCE_CHECKPOINT_STALE_OR_FUTURE');
  const actualBrands=brandsValue(input.brands);if(input.context.brandListSha256!==commerceCheckpointDigest(actualBrands)||input.completedBrands.length>actualBrands.length)fail('COMMERCE_CHECKPOINT_BRANDS_INVALID');
  if(context){validateContext(context);for(const k of ['requestSha256','existingIdentifiersSha256','runtimeSha256','brandListSha256'])if(context[k]!==input.context[k])fail('COMMERCE_CHECKPOINT_CONTEXT_CHANGED');}
  if(brands&&commerceCheckpointDigest(brandsValue(brands))!==commerceCheckpointDigest(actualBrands))fail('COMMERCE_CHECKPOINT_BRANDS_CHANGED');
  input.completedBrands.forEach((b,i)=>validateBrand(b,actualBrands[i],{complete:true}));
  if(input.partialBrand!==null){const next=actualBrands[input.completedBrands.length];if(!next)fail('COMMERCE_CHECKPOINT_BRAND_INVALID');validateBrand(input.partialBrand,next,{complete:false});}
  const globalIds=new Set();for(const brand of [...input.completedBrands,...(input.partialBrand?[input.partialBrand]:[])])for(const row of brand.rows){
    if(globalIds.has(row.itemId))fail('COMMERCE_CHECKPOINT_DUPLICATE_ITEM_ID');globalIds.add(row.itemId);
  }
  if((input.status==='items-complete')!==(input.completedBrands.length===actualBrands.length&&input.partialBrand===null))fail('COMMERCE_CHECKPOINT_STATUS_INVALID');
  for(const b of [...input.completedBrands,...(input.partialBrand?[input.partialBrand]:[])])if(Date.parse(b.startedAt)<started||Date.parse(b.startedAt)>updated||b.completedAt&&Date.parse(b.completedAt)>updated)fail('COMMERCE_CHECKPOINT_BRAND_CLOCK_INVALID');
  return copy(input);
}
export function appendCommerceItemPage(input,{brandId,page,totalPages,recordIds,selectedItems,rawPageSha256,itemsScanned,rejectedBrandMismatchItems,now=new Date(),producer=input.producer}){
  const next=validateCommerceItemCheckpoint(input,{now}),at=iso(now),expected=next.brands[next.completedBrands.length];if(!expected||expected.id!==brandId||!Number.isSafeInteger(totalPages)||totalPages<1||totalPages>1000||!hash(rawPageSha256)||!Array.isArray(recordIds)||recordIds.some(id=>!identifier(id))||new Set(recordIds).size!==recordIds.length||!Array.isArray(selectedItems)||itemsScanned!==recordIds.length||!nonnegative(rejectedBrandMismatchItems)||rejectedBrandMismatchItems>itemsScanned)fail('COMMERCE_CHECKPOINT_PAGE_INVALID');
  let b=next.partialBrand??{brandId,brandName:expected.name,startedAt:at,totalPages,nextPage:1,seenIds:[],sourceHashes:[],rows:[],itemsScanned:0,rejectedBrandMismatchItems:0};
  if(page!==b.nextPage||totalPages!==b.totalPages||recordIds.some(id=>b.seenIds.includes(id)))fail('COMMERCE_CHECKPOINT_PAGE_CHANGED');
  const rows=selectedItems.map(identity);if(rows.some(row=>row.brandId!==brandId||row.brand!==expected.name||!recordIds.includes(row.itemId)))fail('COMMERCE_CHECKPOINT_IDENTITY_INVALID');
  b={...b,nextPage:page+1,seenIds:[...b.seenIds,...recordIds],sourceHashes:[...b.sourceHashes,rawPageSha256],rows:[...b.rows,...rows],itemsScanned:b.itemsScanned+itemsScanned,rejectedBrandMismatchItems:b.rejectedBrandMismatchItems+rejectedBrandMismatchItems};
  if(page===totalPages){const {nextPage,seenIds,...complete}=b;next.completedBrands.push({...complete,completedAt:at});next.partialBrand=null;}else next.partialBrand=b;
  next.updatedAt=at;next.producer=provenance(producer);next.status=next.completedBrands.length===next.brands.length?'items-complete':'items-partial';return validateCommerceItemCheckpoint(seal(next),{now});
}
