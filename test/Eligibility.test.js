import test from "node:test";
import assert from "node:assert/strict";
import { checkImportAuthorization } from "../src/sync/eligibility.js";
const evidence = { verified: true, evidenceUrl: "https://manufacturer.example/fitment" };
const site = { key: "ecbmw" };
const item = { itemId: "10", brandId: "20", description: "BMW shared engine Supra", category: "Brakes" };
const coverage = { ...evidence, coverageKey: "reviewed-f87-n55", make: "BMW", model: "M2", chassis: "F87", engine: "N55", yearStart: 2016, yearEnd: 2018 };
function fixture() {
  return { schemaVersion: 1, enabled: true, stores: { ecbmw: {
    authorizedBrands: [{ ...evidence, brandId: "20", imagesLicensed: true }],
    supportedVehicleCoverage: [coverage],
    approvedItems: [{ ...evidence, itemId: "10", brandId: "20", universal: false, applications: [coverage] }],
    commercialRules: { ...evidence, retailReferenceRule: "verified-map-otherwise-manufacturer-retail", shippingCostsResolved: true, feesResolved: true, marginRequirementsResolved: true, roundingResolved: true }
  } } };
}
test("new imports require reviewed brand, image rights, commercial rules and authoritative exact application", () => {
  assert.equal(checkImportAuthorization(item, site, fixture()), null);
  assert.equal(checkImportAuthorization(item, site, {}), "catalog-authorization-policy-not-enabled");
  for (const [field, expected] of [["authorizedBrands", "brand-resale-authorization-unverified"], ["approvedItems", "authoritative-item-fitment-review-required"], ["supportedVehicleCoverage", "vehicle-coverage-not-confirmed"]]) {
    const policy = fixture(); policy.stores.ecbmw[field] = [];
    assert.equal(checkImportAuthorization(item, site, policy), expected);
  }
  const policy = fixture(); policy.stores.ecbmw.commercialRules.feesResolved = false;
  assert.equal(checkImportAuthorization(item, site, policy), "commercial-pricing-rules-unresolved");
  policy.stores.ecbmw.authorizedBrands[0].imagesLicensed = false;
  assert.equal(checkImportAuthorization(item, site, policy), "supplier-image-license-unverified");
});
test("shared engine, title text, duplicate authorization, or mismatched chassis cannot expand fitment", () => {
  const policy = fixture();
  policy.stores.ecbmw.approvedItems[0].applications = [{ ...coverage, chassis: "G87" }];
  assert.equal(checkImportAuthorization(item, site, policy), "vehicle-coverage-not-confirmed");
  policy.stores.ecbmw.approvedItems[0].applications = [{ ...coverage, make: "Toyota", model: "Supra" }];
  assert.equal(checkImportAuthorization(item, site, policy), "authoritative-item-fitment-review-required");
  policy.stores.ecbmw.authorizedBrands.push(policy.stores.ecbmw.authorizedBrands[0]);
  assert.equal(checkImportAuthorization(item, site, policy), "brand-resale-authorization-unverified");
});
test("universal approval is exact, requires labeling and cannot carry inferred vehicle applications", () => {
  const policy = fixture();
  policy.stores.ecbmw.approvedItems[0] = { ...evidence, itemId: "10", brandId: "20", universal: true, universalCategory: "Detailing & Care", labelUniversal: true, applications: [] };
  assert.equal(checkImportAuthorization({ ...item, category: "Detailing & Care" }, site, policy), null);
  assert.equal(checkImportAuthorization(item, site, policy), "universal-product-label-or-category-unverified");
  policy.stores.ecbmw.approvedItems[0].applications = [coverage];
  assert.equal(checkImportAuthorization({ ...item, category: "Detailing & Care" }, site, policy), "universal-product-label-or-category-unverified");
});
