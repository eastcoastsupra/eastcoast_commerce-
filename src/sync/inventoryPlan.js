import { createHash } from "node:crypto";
import { SITES } from "../config/sites.js";
import { normalizeItemAvailability } from "../turn14/availability.js";

// These four prior imports authorize bounded reads, not inventory ownership.
const BINDINGS = Object.freeze({
  eastcoastsupra: Object.freeze({
    "424407": "c4571b7d-5ab4-4aad-a535-3108a3eb4fd4",
    "205217": "091e1706-33c9-4f82-b212-9678e1f4b01a"
  }),
  ecbmw: Object.freeze({
    "205220": "fe535eb8-44df-492f-9d77-d4736eba9318",
    "1053440": "178631d3-471f-48e9-bb4f-5345319d2463"
  })
});
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const safeQuantity = value => Number.isSafeInteger(value) && value >= 0;
const date = value => typeof value === "string" && /^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/u.test(value) && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
const https = value => {
  try { const url = new URL(value); return url.protocol === "https:" && !url.username && !url.password; } catch { return false; }
};
const stable = value => Array.isArray(value) ? value.map(stable) : object(value)
  ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
const fingerprint = value => createHash("sha256").update(JSON.stringify(stable(value))).digest("hex");

/** Private in-memory review fingerprints. Never write the returned object to
 * the public aggregate artifact: it is not a durable execution receipt. */
export function inventoryFingerprints(site, product) {
  if (!SITES[site?.key] || SITES[site.key].siteId !== site.siteId || !object(product) ||
      typeof product.id !== "string" || product.stock?.trackInventory !== true || !safeQuantity(product.stock.quantity)) return null;
  // Preserve every returned merchant field, including future/custom fields.
  // Only server timestamps and stock's derived quantity/state are excluded.
  const protectedFields = structuredClone(product);
  for (const field of ["lastUpdated", "lastUpdatedDate", "_updatedDate", "updatedDate"]) delete protectedFields[field];
  for (const field of ["quantity", "inStock", "inventoryStatus"]) delete protectedFields.stock[field];
  const identity = { siteId: site.siteId, productId: product.id, sku: product.sku };
  return {
    protectedSha256: fingerprint({ ...identity, protectedFields }),
    quantitySha256: fingerprint({ ...identity, quantity: product.stock.quantity })
  };
}

/** A read-only plan has no mutation transport. Source and merchant records
 * remain in memory. Caller may persist only summarizeInventoryPlans output. */
export function planManagedInventory({ site, itemId, item, pricing, inventory, product, policy, observedAt, now = Date.now() }) {
  const startedAt = Number.isFinite(now) ? new Date(now).toISOString() : null;
  const result = { site: site?.key, readOnly: true, status: "held", reason: null, checkedAt: startedAt,
    quantityComparison: "unknown", writes: 0 };
  const hold = reason => ({ ...result, reason });
  if (!SITES[site?.key] || SITES[site.key].siteId !== site.siteId || !Object.hasOwn(BINDINGS[site.key], itemId)) return hold("outside-reviewed-read-scope");
  if (!object(product) || product.id !== BINDINGS[site.key][itemId] || product.sku !== `T14-${itemId}`) return hold("managed-product-identity-not-exact");
  if (product.visible !== true || product.manageVariants === true || Object.keys(product.productOptions ?? {}).length > 0 ||
      product.variants !== undefined && (!Array.isArray(product.variants) || product.variants.length > 1 || product.variants.some(v => Object.keys(v?.choices ?? {}).length > 0))) return hold("non-simple-or-hidden-product");
  if (product.stock?.trackInventory !== true || !safeQuantity(product.stock.quantity)) return hold("merchant-tracked-quantity-unverified");
  if (item?.data?.id !== itemId || item.data.attributes?.active !== true || pricing?.data?.id !== itemId || pricing.data.attributes?.can_purchase !== true) return hold("current-supplier-identity-or-purchase-eligibility-unverified");
  const attrs = item.data.attributes;
  const stock = normalizeItemAvailability(inventory, { itemId, unitsPerSku: attrs.units_per_sku,
    restrictions: { warehouse_availability: attrs.warehouse_availability } });
  if (!stock.known) return hold(stock.reason);
  result.quantityComparison = product.stock.quantity === stock.quantity ? "equal" : "different";
  const sourceAt = date(observedAt);
  const maxSourceAge = policy?.maxSourceAgeSeconds;
  const maxPlanAge = policy?.maxPlanAgeSeconds;
  if (!startedAt || sourceAt === null || sourceAt > now || !Number.isSafeInteger(maxSourceAge) || maxSourceAge < 1 || maxSourceAge > 3600 ||
      now - sourceAt > maxSourceAge * 1000 || !Number.isSafeInteger(maxPlanAge) || maxPlanAge < 1 || maxPlanAge > 3600) return hold("source-or-plan-freshness-unverified");
  if (policy.schemaVersion !== 1 || policy.enabled !== true) return hold("stock-ownership-not-reviewed");
  const ownership = policy.stores?.[site.key];
  if (ownership?.ownershipReviewed !== true || ownership.stockMode !== "supplier-only" || ownership.sharedLocalStock !== false || !https(ownership.evidenceUrl)) return hold("supplier-local-shared-stock-ownership-unresolved");
  const approvals = Array.isArray(ownership.approvals) ? ownership.approvals.filter(row => row?.itemId === itemId && row?.productId === product.id) : null;
  if (!Array.isArray(approvals) || approvals.length !== 1) return hold("exact-inventory-review-missing-or-ambiguous");
  const approval = approvals[0], current = inventoryFingerprints(site, product);
  if (approval.manualQuantityOverride !== false || !https(approval.evidenceUrl) || date(approval.reviewedAt) === null || Date.parse(approval.reviewedAt) > now) return hold("manual-override-or-review-unresolved");
  if (approval.protectedSha256 !== current.protectedSha256 || approval.quantitySha256 !== current.quantitySha256) return hold("merchant-state-changed-since-review");
  return { ...result, status: "reviewable", reason: "read-only-plan-no-write-path",
    privateReview: { siteId: site.siteId, productId: product.id, itemId, expectedSku: product.sku,
      expectedQuantity: product.stock.quantity, proposedSupplierQuantity: stock.quantity,
      ...current, expiresAt: new Date(Math.min(sourceAt + maxSourceAge * 1000, now + maxPlanAge * 1000)).toISOString() } };
}

/** A second live read must still match the plan immediately before any future
 * separately implemented action. This function cannot update inventory. */
export function revalidateInventoryPlan(plan, site, freshProduct, { now = Date.now() } = {}) {
  const review = plan?.privateReview;
  if (plan?.status !== "reviewable" || !review || site?.siteId !== review.siteId) return { status: "held", reason: "reviewable-plan-required" };
  if (!Number.isFinite(now) || date(review.expiresAt) === null || now >= Date.parse(review.expiresAt)) return { status: "held", reason: "inventory-plan-expired" };
  const fresh = inventoryFingerprints(site, freshProduct);
  if (!fresh || fresh.protectedSha256 !== review.protectedSha256 || fresh.quantitySha256 !== review.quantitySha256) return { status: "held", reason: "merchant-state-changed-after-plan" };
  return { status: "reconciled-for-review", reason: "read-only-no-write-path" };
}

export function summarizeInventoryPlans(plans, { completedAt = new Date().toISOString() } = {}) {
  const sites = Object.values(SITES).map(site => {
    const rows = plans.filter(plan => plan.site === site.key);
    const byReason = {};
    for (const row of rows) byReason[row.reason] = (byReason[row.reason] ?? 0) + 1;
    return { site: site.key, checked: rows.length, held: rows.filter(row => row.status === "held").length,
      reviewable: rows.filter(row => row.status === "reviewable").length,
      quantityMismatch: rows.filter(row => row.quantityComparison === "different").length,
      quantityUnknown: rows.filter(row => row.quantityComparison === "unknown").length, byReason };
  });
  return { schemaVersion: 1, purpose: "bounded-wix-inventory-review", readOnly: true, writes: 0, completedAt,
    status: plans.length === 4 && sites.every(site => site.checked === 2) ? "review-complete" : "partial-review", sites,
    stockUpdatesEnabled: false, limitations: ["This plan has no mutation path.", "Ownership, manual overrides and shared/local inventory require merchant review.",
      "Freshness and state fingerprints do not provide a server-side compare-and-set or cross-store reservation ledger."] };
}
