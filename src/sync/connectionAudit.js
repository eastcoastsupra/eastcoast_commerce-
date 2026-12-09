import { isCommerceBudgetAdmissionStop } from "../turn14/physical-budget.js";
import { normalizeItemAvailability } from "../turn14/availability.js";
import { normalizeItemContent, normalizeItemFitment } from "../turn14/content.js";

// Previously imported managed products. These constants authorize reads only.
export const CONNECTION_CANARIES = Object.freeze({
  eastcoastsupra: Object.freeze(["424407", "205217"]),
  ecbmw: Object.freeze(["205220", "1053440"])
});
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const validId = value => typeof value === "string" && /^[1-9]\d{0,15}$/u.test(value);
const safeStatus = error => Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599 ? error.status : null;
const clean = value => typeof value === "string" ? value.replace(/<[^>]*>/gu, " ").replace(/\s+/gu, " ").trim() : "";
const positive = value => (typeof value === "number" || typeof value === "string" && /^\d+(?:\.\d+)?$/u.test(value)) && Number.isFinite(Number(value)) && Number(value) > 0 ? Number(value) : null;
const exactRecord = (response, id) => object(response?.data) && response.data.id === id && object(response.data.attributes) ? response.data : null;

// A successful HTTP response is not a successful health check when its data
// cannot be verified. Price/stock differences remain review exceptions: they
// do not turn otherwise valid endpoint access into an authentication failure.
export function connectionAuditExitCode(report) {
  return report?.status === "failed" || !Array.isArray(report?.sites) || report.sites.length !== 2 ||
    report.sites.some(site => site.monitoring?.endpointAccessStatus !== "verified working") ? 1 : 0;
}

export function comparisonExceptionCounts(canaries) {
  const rows = canaries.map(sample => sample.comparison?.storefront);
  return {
    priceReferenceMismatch: rows.filter(row => ["above", "below"].includes(row?.priceVersusSupplierRetailReference)).length,
    stockQuantityMismatch: rows.filter(row => row?.quantityAgrees === false).length,
    availabilityStateMismatch: rows.filter(row => row?.availabilityAgrees === false).length,
    unknownPriceReference: rows.filter(row => !["equal", "above", "below"].includes(row?.priceVersusSupplierRetailReference)).length,
    unknownStockQuantity: rows.filter(row => typeof row?.quantityAgrees !== "boolean").length,
    unknownAvailabilityState: rows.filter(row => typeof row?.availabilityAgrees !== "boolean").length
  };
}

export function comparisonSummaryTable(sites) {
  const lines = ["| Store | Price reference mismatch / unknown | Stock quantity mismatch / unknown | Availability state mismatch / unknown |",
    "| --- | --- | --- | --- |"];
  for (const site of sites) {
    const counts = site.monitoring.comparisonExceptions;
    lines.push(`| ${site.site} | ${counts.priceReferenceMismatch} / ${counts.unknownPriceReference} | ${counts.stockQuantityMismatch} / ${counts.unknownStockQuantity} | ${counts.availabilityStateMismatch} / ${counts.unknownAvailabilityState} |`);
  }
  return lines.join("\n");
}

function retailReference(record) {
  const attrs = record?.attributes;
  if (!object(attrs) || typeof attrs.has_map !== "boolean" || !Array.isArray(attrs.pricelists)) return null;
  const names = attrs.has_map ? ["MAP"] : ["MSRP", "SUGGESTED RETAIL", "RETAIL"];
  for (const name of names) {
    const entries = attrs.pricelists.filter(entry => typeof entry?.name === "string" && entry.name.trim().toUpperCase() === name);
    if (entries.length) return entries.length === 1 ? positive(entries[0].price) : null;
  }
  return null;
}

/** Output is an allowlisted comparison, never raw records, IDs, text or money.
 * The supplier fitment endpoint yields undecoded vehicle IDs: successful access
 * does not verify a vehicle application or authorize catalog expansion. */
export function compareCanary({ item, pricing, inventory, content, fitment, product, itemId }) {
  const sourceItem = exactRecord(item, itemId);
  const sourcePricing = exactRecord(pricing, itemId);
  const normalizedItem = { itemId, unitsPerSku: sourceItem?.attributes.units_per_sku,
    restrictions: { warehouse_availability: sourceItem?.attributes.warehouse_availability } };
  const stock = normalizeItemAvailability(inventory, normalizedItem);
  const media = normalizeItemContent(content, normalizedItem);
  const applications = normalizeItemFitment(fitment, normalizedItem);
  const targetPrice = retailReference(sourcePricing);
  // Wix V1's read and write representations can use price or priceData.
  // Conflicting simultaneous representations cannot establish a comparison.
  const priceDataValue = product?.priceData?.price;
  const priceValue = product?.price?.price;
  const onePrice = priceDataValue === undefined ? priceValue : priceValue === undefined ? priceDataValue
    : positive(priceDataValue) !== null && positive(priceValue) !== null && Math.round(Number(priceDataValue) * 100) === Math.round(Number(priceValue) * 100) ? priceDataValue : null;
  const currentPrice = positive(onePrice);
  const supplierMpn = clean(sourceItem?.attributes.mfr_part_number);
  const supplierBrand = clean(sourceItem?.attributes.brand);
  const hasProduct = object(product) && product.sku === `T14-${itemId}`;
  const publishedInStock = typeof product?.stock?.inStock === "boolean" ? product.stock.inStock : null;
  return {
    source: {
      productData: sourceItem ? "verified working" : "unverified",
      pricing: sourcePricing && typeof sourcePricing.attributes.can_purchase === "boolean" && targetPrice !== null ? "verified working" : "unverified",
      inventory: stock.known ? "verified working" : "unverified",
      images: media.known && media.images.length > 0 ? "verified working" : "unverified",
      fitmentAccess: applications.known ? "verified working" : "unverified",
      imageCount: media.images.length, descriptionCount: media.descriptions.length,
      fitmentVehicleIdCount: applications.vehicleIds.length,
      decodedApplicationsVerified: false,
      active: typeof sourceItem?.attributes.active === "boolean" ? sourceItem.attributes.active : null,
      purchasable: typeof sourcePricing?.attributes.can_purchase === "boolean" ? sourcePricing.attributes.can_purchase : null,
      supplierAvailable: stock.known ? stock.quantity > 0 : null
    },
    storefront: {
      exactManagedProductFound: hasProduct,
      published: hasProduct && product.visible === true,
      priceVersusSupplierRetailReference: hasProduct && targetPrice !== null && currentPrice !== null
        ? Math.round(currentPrice * 100) === Math.round(targetPrice * 100) ? "equal" : currentPrice > targetPrice ? "above" : "below"
        : "unverified",
      availabilityAgrees: hasProduct && stock.known && publishedInStock !== null ? publishedInStock === (stock.quantity > 0) : null,
      quantityAgrees: hasProduct && stock.known && product.stock?.trackInventory === true &&
        Number.isSafeInteger(product.stock.quantity) && product.stock.quantity >= 0 ? product.stock.quantity === stock.quantity : null,
      supplierAvailabilityIsLocalStock: false,
      hasImages: hasProduct && (product.media?.items?.length ?? 0) > 0,
      hasDescription: hasProduct && clean(product.description).length > 0,
      manufacturerPartNumberPresent: hasProduct && supplierMpn !== "" ? clean(product.description).includes(supplierMpn) : null,
      brandAgrees: hasProduct && supplierBrand !== "" ? clean(product.brand).toUpperCase() === supplierBrand.toUpperCase() : null,
      fitmentAccuracy: "unverified-until-vehicle-identifiers-are-authoritatively-mapped"
    }
  };
}

export async function auditSiteConnection({ site, supplier, storefront, itemIds = CONNECTION_CANARIES[site?.key], now = () => new Date().toISOString(), checkpoint = async () => {}, inspectInventorySample = async () => {} }) {
  if (!CONNECTION_CANARIES[site?.key] || !Array.isArray(itemIds) || itemIds.length !== 2 || itemIds.some(id => !validId(id)) || new Set(itemIds).size !== itemIds.length) throw new Error("Invalid bounded connection audit selection");
  const result = { site: site.key, checkedAt: now(), status: "unverified", readOnly: true,
    productionApi: "https://api.turn14.com", authentication: "unverified", canaries: [],
    blockers: ["authoritative-vehicle-mapping-required", "brand-resale-and-image-rights-authorization-required", "commercial-shipping-fee-and-margin-rules-incomplete", "ongoing-wix-inventory-sync-not-implemented"] };
  try { await supplier.getAccessToken(); result.authentication = "verified working"; }
  catch (error) {
    if (isCommerceBudgetAdmissionStop(error)) throw error;
    result.authentication = "failed"; result.authenticationHttpStatus = safeStatus(error);
  }
  for (const [index, itemId] of itemIds.entries()) {
    const responses = {};
    const sourceReadAt = [];
    const sample = { sample: index + 1, checkedAt: now(), requests: {} };
    result.canaries.push(sample);
    // Sequential physical starts use the existing shared repository lane.
    for (const [kind, path] of [
      ["item", `/v1/items/${itemId}`], ["pricing", `/v1/pricing/${itemId}`],
      ["inventory", `/v1/inventory/${itemId}`], ["content", `/v1/items/data/${itemId}`],
      ["fitment", `/v1/items/fitment/${itemId}`]
    ]) {
      if (result.authentication !== "verified working") { sample.requests[kind] = { status: "unverified", reason: "authentication-failed" }; continue; }
      try {
        responses[kind] = await supplier.get(path);
        if (["item", "pricing", "inventory"].includes(kind)) sourceReadAt.push(now());
        sample.requests[kind] = { status: "verified working" };
      }
      catch (error) {
        if (isCommerceBudgetAdmissionStop(error)) throw error;
        sample.requests[kind] = { status: "failed", httpStatus: safeStatus(error) };
      }
    }
    let product;
    try {
      const matches = await storefront.findProductsBySku(`T14-${itemId}`);
      if (matches.length === 1 && matches[0].sku === `T14-${itemId}` && typeof matches[0].id === "string") {
        product = (await storefront.getProduct(matches[0].id))?.product;
        sample.requests.storefront = { status: product?.sku === `T14-${itemId}` ? "verified working" : "unverified" };
      } else sample.requests.storefront = { status: "unverified", reason: matches.length ? "ambiguous-managed-product" : "managed-product-not-found" };
    } catch (error) { sample.requests.storefront = { status: "failed", httpStatus: safeStatus(error) }; }
    // Reuse ephemeral source/store reads for a separate aggregate-only stock
    // review. Never copy raw responses or product records into this report.
    await inspectInventorySample({ site, itemId, ...responses, product, observedAt: sourceReadAt.sort()[0] });
    sample.comparison = compareCanary({ ...responses, product, itemId });
    await checkpoint(result);
  }
  // The complete ECI connection remains partial until fitment, inventory and
  // publication gates are verified. Endpoint success alone is insufficient.
  result.status = result.authentication === "failed" ? "failed" : "partially working";
  result.completedAt = now();
  const accessComplete = result.authentication === "verified working" && result.canaries.every(sample =>
    Object.values(sample.requests).every(request => request.status === "verified working") &&
    ["productData", "pricing", "inventory", "images", "fitmentAccess"].every(key => sample.comparison.source[key] === "verified working"));
  result.monitoring = { endpointAccessStatus: accessComplete ? "verified working" : "degraded",
    lastSuccessfulEndpointCheckAt: accessComplete ? result.completedAt : null,
    lastSuccessfulSynchronizationAt: null,
    synchronizationEvidence: "See the separate CommerceCatalog run; this audit performs no writes.",
    dataObservedAt: result.completedAt, sampleCount: result.canaries.length,
    productsImported: 0, productsUpdated: 0,
    comparisonExceptions: comparisonExceptionCounts(result.canaries),
    failedRequests: result.canaries.reduce((sum, sample) => sum + Object.values(sample.requests).filter(request => request.status === "failed").length, 0) };
  await checkpoint(result);
  return result;
}
