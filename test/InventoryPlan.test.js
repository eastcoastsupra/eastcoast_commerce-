import test from "node:test";
import assert from "node:assert/strict";
import { SITES } from "../src/config/sites.js";
import { inventoryFingerprints, planManagedInventory, revalidateInventoryPlan, summarizeInventoryPlans } from "../src/sync/inventoryPlan.js";

const now = Date.parse("2026-12-09T01:00:00Z");
const fixture = () => ({ site: SITES.eastcoastsupra, itemId: "424407", now,
  observedAt: "2026-12-09T00:59:50Z",
  item: { data: { id: "424407", attributes: { active: true, units_per_sku: 1,
    warehouse_availability: [{ location_id: "01", can_place_order: true }], purchase_cost: "PRIVATE_COST" } } },
  pricing: { data: { id: "424407", attributes: { can_purchase: true, purchase_cost: "PRIVATE_COST" } } },
  inventory: { data: [{ id: "424407", attributes: { inventory: { "01": 3 } } }] },
  product: { id: "c4571b7d-5ab4-4aad-a535-3108a3eb4fd4", sku: "T14-424407", name: "PRIVATE_NAME", description: "PRIVATE_DESCRIPTION",
    visible: true, manageVariants: false, price: { price: 349, currency: "USD" }, stock: { trackInventory: true, quantity: 27, inStock: true } },
  policy: { schemaVersion: 1, enabled: false, maxSourceAgeSeconds: 300, maxPlanAgeSeconds: 300, stores: {} }
});

function reviewed(value) {
  value.policy.enabled = true;
  value.policy.stores.eastcoastsupra = { ownershipReviewed: true, stockMode: "supplier-only", sharedLocalStock: false,
    evidenceUrl: "https://merchant.example/stock-policy", approvals: [{ itemId: value.itemId, productId: value.product.id,
      ...inventoryFingerprints(value.site, value.product), manualQuantityOverride: false,
      evidenceUrl: "https://merchant.example/exact-item-review", reviewedAt: "2026-12-09T00:59:00Z" }] };
  return value;
}

test("default read-only stock review exposes mismatch but holds unconfirmed ownership", () => {
  const plan = planManagedInventory(fixture());
  assert.equal(plan.status, "held");
  assert.equal(plan.reason, "stock-ownership-not-reviewed");
  assert.equal(plan.quantityComparison, "different");
  assert.equal(plan.writes, 0);
  assert.equal(plan.privateReview, undefined);
});

test("explicit exact ownership and snapshot review prepares an in-memory plan without a write path", () => {
  const value = reviewed(fixture()), plan = planManagedInventory(value);
  assert.equal(plan.status, "reviewable");
  assert.equal(plan.privateReview.expectedQuantity, 27);
  assert.equal(plan.privateReview.proposedSupplierQuantity, 3);
  assert.equal(plan.privateReview.expiresAt, "2026-12-09T01:04:50.000Z");
  assert.deepEqual(revalidateInventoryPlan(plan, value.site, value.product, { now }),
    { status: "reconciled-for-review", reason: "read-only-no-write-path" });
});

test("wrong site, product and non-simple variants never receive a stock plan", () => {
  for (const alter of [v => { v.site = SITES.ecbmw; }, v => { v.product.id = "wrong"; },
    v => { v.product.sku = "T14-205217"; }, v => { v.product.visible = false; },
    v => { v.product.manageVariants = true; }, v => { v.product.productOptions = { size: {} }; },
    v => { v.product.variants = [{ choices: { Size: "Large" } }]; }]) {
    const value = reviewed(fixture()); alter(value);
    assert.equal(planManagedInventory(value).status, "held");
  }
});

test("incomplete or failed supplier evidence stays unknown instead of proposing zero stock", () => {
  for (const alter of [v => { v.inventory = undefined; }, v => { v.inventory.data = []; },
    v => { v.inventory.data[0].attributes.inventory = {}; }, v => { v.item.data.attributes.units_per_sku = 2; },
    v => { v.item.data.attributes.active = false; }, v => { v.pricing.data.attributes.can_purchase = false; },
    v => { v.inventory.data[0].attributes.inventory["01"] = "0"; }, v => { v.inventory.data[0].attributes.inventory["01"] = -1; }]) {
    const value = reviewed(fixture()); alter(value);
    const plan = planManagedInventory(value);
    assert.equal(plan.status, "held");
    assert.equal(plan.quantityComparison, "unknown");
    assert.equal(plan.privateReview, undefined);
  }
});

test("a verified zero is deliberate supplier evidence, while local/shared/manual stock remains held", () => {
  const value = fixture(); value.inventory.data[0].attributes.inventory["01"] = 0;
  reviewed(value);
  assert.equal(planManagedInventory(value).privateReview.proposedSupplierQuantity, 0);
  for (const [key, field] of [["stockMode", "local-and-supplier"], ["sharedLocalStock", true], ["ownershipReviewed", false], ["evidenceUrl", null]]) {
    const edited = reviewed(fixture()); edited.policy.stores.eastcoastsupra[key] = field;
    assert.equal(planManagedInventory(edited).reason, "supplier-local-shared-stock-ownership-unresolved");
  }
  value.policy.stores.eastcoastsupra.approvals[0].manualQuantityOverride = true;
  assert.equal(planManagedInventory(value).reason, "manual-override-or-review-unresolved");
});

test("manual content, price and stock edits invalidate reviewed fingerprints and later reconciliation", () => {
  for (const alter of [v => { v.name = "changed"; }, v => { v.description = "changed"; },
    v => { v.price.price = 350; }, v => { v.stock.quantity = 28; },
    v => { v.additionalInfoSections = [{ title: "Manual shipping terms", description: "Custom" }]; }]) {
    const value = reviewed(fixture()), plan = planManagedInventory(value);
    alter(value.product);
    assert.equal(planManagedInventory(value).reason, "merchant-state-changed-since-review");
    assert.equal(revalidateInventoryPlan(plan, value.site, value.product, { now }).reason, "merchant-state-changed-after-plan");
  }
});

test("invalid/future/stale evidence and expired plans cannot be reconciled", () => {
  for (const time of [undefined, "not-a-date", "2026-12-09T01:00:01Z", "2026-12-09T00:54:00Z"]) {
    const value = reviewed(fixture()); value.observedAt = time;
    assert.equal(planManagedInventory(value).reason, "source-or-plan-freshness-unverified");
  }
  const value = reviewed(fixture()), plan = planManagedInventory(value);
  assert.equal(revalidateInventoryPlan(plan, value.site, value.product, { now: Date.parse(plan.privateReview.expiresAt) }).reason, "inventory-plan-expired");
  assert.equal(revalidateInventoryPlan(plan, SITES.ecbmw, value.product, { now }).reason, "reviewable-plan-required");
});

test("missing/duplicate approvals, changed tracking and malformed merchant quantity fail closed", () => {
  for (const quantity of [undefined, null, "27", -1, NaN, 1.5]) {
    const value = reviewed(fixture()); value.product.stock.quantity = quantity;
    assert.equal(planManagedInventory(value).reason, "merchant-tracked-quantity-unverified");
  }
  for (const approvals of [null, {}, [], [1]]) {
    const value = reviewed(fixture()); value.policy.stores.eastcoastsupra.approvals = approvals;
    assert.equal(planManagedInventory(value).reason, "exact-inventory-review-missing-or-ambiguous");
  }
  const value = reviewed(fixture()); value.policy.stores.eastcoastsupra.approvals.push(value.policy.stores.eastcoastsupra.approvals[0]);
  assert.equal(planManagedInventory(value).reason, "exact-inventory-review-missing-or-ambiguous");
});

test("persistable summary contains only aggregate counts and fixed reasons, never raw reviews or catalog data", () => {
  const value = reviewed(fixture()), plan = planManagedInventory(value);
  const summary = summarizeInventoryPlans([plan], { completedAt: "2026-12-09T01:00:00Z" });
  assert.equal(summary.status, "partial-review");
  assert.equal(summary.stockUpdatesEnabled, false);
  assert.equal(summary.sites[0].reviewable, 1);
  assert.equal(summary.sites[0].quantityMismatch, 1);
  assert.doesNotMatch(JSON.stringify(summary), /PRIVATE|c4571b7d|424407|T14-|349|expectedQuantity|proposedSupplierQuantity|Sha256|merchant.example|purchase_cost/);
});
