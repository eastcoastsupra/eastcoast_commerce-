import test from "node:test";
import assert from "node:assert/strict";
import { auditSiteConnection, compareCanary, connectionAuditExitCode, comparisonExceptionCounts, comparisonSummaryTable } from "../src/sync/connectionAudit.js";

const itemId = "100";
const fixture = () => ({ itemId,
  item: { data: { id: itemId, attributes: { active: true, brand: "Example", mfr_part_number: "AB-1", units_per_sku: 1, purchase_cost: "PRIVATE",
    warehouse_availability: [{ location_id: "01", can_place_order: true }] } } },
  pricing: { data: { id: itemId, attributes: { has_map: true, can_purchase: true, purchase_cost: "PRIVATE", pricelists: [{ name: "MAP", price: "10.00" }] } } },
  inventory: { data: [{ id: itemId, attributes: { inventory: { "01": 3 }, manufacturer: { stock: 99 } } }] },
  content: { data: [{ id: itemId, descriptions: [{ type: "marketing", description: "PRIVATE" }], files: [{ id: "image", type: "Image", file_extension: "jpg", links: [{ url: "https://example.test/private.jpg" }] }] }] },
  fitment: { data: { id: itemId, attributes: { vehicle_ids: ["100", "101"], late_models_only: false } } },
  product: { id: "private-product-id", sku: "T14-100", brand: "Example", visible: true, description: "Manufacturer part number: AB-1", priceData: { price: 10 }, stock: { inStock: true, trackInventory: true, quantity: 3 }, media: { items: [{}] } }
});

test("connection comparisons expose relations and counts without source records or wholesale fields", () => {
  const result = compareCanary(fixture());
  assert.equal(result.source.productData, "verified working");
  assert.equal(result.source.pricing, "verified working");
  assert.equal(result.source.inventory, "verified working");
  assert.equal(result.source.images, "verified working");
  assert.equal(result.source.fitmentAccess, "verified working");
  assert.equal(result.source.decodedApplicationsVerified, false);
  assert.equal(result.storefront.priceVersusSupplierRetailReference, "equal");
  assert.equal(result.storefront.availabilityAgrees, true);
  assert.equal(result.storefront.quantityAgrees, true);
  assert.equal(result.storefront.manufacturerPartNumberPresent, true);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE|AB-1|T14-|example.test|purchase_cost|private-product-id/);
});

test("malformed, missing or duplicate supplier evidence never becomes availability or fitment proof", () => {
  const value = fixture();
  value.pricing.data.attributes.pricelists.push({ name: "MAP", price: "1.00" });
  value.inventory.data.push(value.inventory.data[0]);
  value.fitment.data.id = "another";
  value.product.stock = {};
  const result = compareCanary(value);
  assert.equal(result.source.pricing, "unverified");
  assert.equal(result.source.inventory, "unverified");
  assert.equal(result.source.fitmentAccess, "unverified");
  assert.equal(result.storefront.priceVersusSupplierRetailReference, "unverified");
  assert.equal(result.storefront.availabilityAgrees, null);
  assert.equal(result.storefront.quantityAgrees, null);
});

test("tracked stock quantity compares safely including zero without exposing numbers", () => {
  const value = fixture();
  value.product.stock.quantity = 2;
  assert.equal(compareCanary(value).storefront.quantityAgrees, false);
  value.inventory.data[0].attributes.inventory["01"] = 0;
  value.product.stock.quantity = 0;
  assert.equal(compareCanary(value).storefront.quantityAgrees, true);
  for (const quantity of [undefined, null, "0", -1, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    value.product.stock.quantity = quantity;
    assert.equal(compareCanary(value).storefront.quantityAgrees, null);
  }
  value.product.stock.quantity = 0;
  value.product.stock.trackInventory = false;
  assert.equal(compareCanary(value).storefront.quantityAgrees, null);
  value.product.stock.trackInventory = true;
  value.inventory.data = [];
  assert.equal(compareCanary(value).storefront.quantityAgrees, null);
});

test("Wix read price and write priceData representations agree or remain unverified on conflict", () => {
  const value = fixture();
  value.product.price = { price: 10, currency: "USD" };
  delete value.product.priceData;
  assert.equal(compareCanary(value).storefront.priceVersusSupplierRetailReference, "equal");
  value.product.priceData = { price: 11 };
  assert.equal(compareCanary(value).storefront.priceVersusSupplierRetailReference, "unverified");
});

test("audit reads exact selected endpoints, records independent failures, and never writes or infers vehicle applications", async () => {
  const paths = [];
  const supplier = { async getAccessToken() { return "SECRET"; }, async get(path) {
    paths.push(path);
    if (path.startsWith("/v1/pricing/")) throw Object.assign(new Error("SECRET"), { status: 403, body: "SECRET" });
    return {};
  } };
  const storefront = { async findProductsBySku() { return []; } };
  const result = await auditSiteConnection({ site: { key: "ecbmw" }, supplier, storefront, itemIds: ["100", "101"] });
  assert.equal(paths.length, 10);
  assert.deepEqual(paths.slice(0, 5), ["/v1/items/100", "/v1/pricing/100", "/v1/inventory/100", "/v1/items/data/100", "/v1/items/fitment/100"]);
  assert.equal(result.canaries[0].requests.pricing.httpStatus, 403);
  assert.equal(result.canaries[1].requests.fitment.status, "verified working");
  assert.equal(result.status, "partially working");
  assert.doesNotMatch(JSON.stringify(result), /SECRET|\/v1\/|100|101/);
});

test("authentication failure stops supplier reads but independently tests store access", async () => {
  let queries = 0;
  const result = await auditSiteConnection({ site: { key: "ecbmw" }, itemIds: ["100", "101"],
    supplier: { async getAccessToken() { throw Object.assign(new Error("PRIVATE"), { status: 401 }); }, get() { throw new Error("must not read"); } },
    storefront: { async findProductsBySku() { queries++; return []; } }
  });
  assert.equal(result.status, "failed");
  assert.equal(result.authenticationHttpStatus, 401);
  assert.equal(queries, 2);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
});

test("successful HTTP with invalid dataset shapes fails health while valid access with comparison exceptions does not", async () => {
  const result = await auditSiteConnection({ site: { key: "ecbmw" }, itemIds: ["100", "101"],
    supplier: { async getAccessToken() { return "SECRET"; }, async get() { return {}; } },
    storefront: { async findProductsBySku() { return []; } }
  });
  assert.ok(result.canaries.every(sample => Object.values(sample.requests).every(request => request.status !== "failed")));
  assert.equal(result.monitoring.endpointAccessStatus, "degraded");
  assert.deepEqual(result.monitoring.comparisonExceptions, { priceReferenceMismatch: 0, stockQuantityMismatch: 0,
    availabilityStateMismatch: 0, unknownPriceReference: 2, unknownStockQuantity: 2, unknownAvailabilityState: 2 });
  assert.equal(connectionAuditExitCode({ status: "partially working", sites: [result, result] }), 1);
  const verified = { monitoring: { endpointAccessStatus: "verified working" },
    canaries: [{ comparison: { storefront: { priceVersusSupplierRetailReference: "above", availabilityAgrees: false } } }] };
  assert.equal(connectionAuditExitCode({ status: "partially working", sites: [verified, verified] }), 0);
  assert.equal(connectionAuditExitCode({ status: "failed", sites: [verified, verified] }), 1);
  assert.equal(connectionAuditExitCode({ status: "partially working", sites: [verified] }), 1);
});

test("monitoring counts mismatches separately from unknown comparisons and renders only aggregate exceptions", () => {
  const canaries = [
    { comparison: { storefront: { priceVersusSupplierRetailReference: "above", quantityAgrees: false, availabilityAgrees: true } } },
    { comparison: { storefront: { priceVersusSupplierRetailReference: "below", quantityAgrees: true, availabilityAgrees: false } } },
    { comparison: { storefront: { priceVersusSupplierRetailReference: "equal", quantityAgrees: false, availabilityAgrees: false } } },
    { comparison: { storefront: { priceVersusSupplierRetailReference: "unverified", quantityAgrees: null, availabilityAgrees: null } } },
    {}
  ];
  const counts = comparisonExceptionCounts(canaries);
  assert.deepEqual(counts, { priceReferenceMismatch: 2, stockQuantityMismatch: 2, availabilityStateMismatch: 2,
    unknownPriceReference: 2, unknownStockQuantity: 2, unknownAvailabilityState: 2 });
  const text = comparisonSummaryTable([{ site: "eastcoastsupra", monitoring: { comparisonExceptions: counts } }]);
  assert.match(text, /Stock quantity mismatch \/ unknown/);
  assert.match(text, /\| eastcoastsupra \| 2 \/ 2 \| 2 \/ 2 \| 2 \/ 2 \|/);
  assert.doesNotMatch(text, /above|below|quantityAgrees|PRIVATE|T14-|price:|quantity:/);
});

test("inventory review reuses ephemeral reads once per canary without adding requests or leaking raw data", async () => {
  let reads = 0, inspected = 0;
  const result = await auditSiteConnection({ site: { key: "eastcoastsupra" }, itemIds: ["100", "101"],
    supplier: { async getAccessToken() { return "SECRET"; }, async get() { reads++; return { private: "RAW_PRIVATE" }; } },
    storefront: { async findProductsBySku() { return []; } },
    inspectInventorySample: async sample => { inspected++; assert.equal(sample.item.private, "RAW_PRIVATE"); assert.ok(sample.observedAt); }
  });
  assert.equal(reads, 10);
  assert.equal(inspected, 2);
  assert.doesNotMatch(JSON.stringify(result), /RAW_PRIVATE|SECRET|observedAt/);
});
