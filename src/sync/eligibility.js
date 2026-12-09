const text = value => typeof value === "string" && value.trim() === value && value.length > 0;
const same = (left, right) => text(left) && text(right) && left.toUpperCase() === right.toUpperCase();
const evidence = entry => {
  if (entry?.verified !== true || !text(entry.evidenceUrl)) return false;
  try { const url = new URL(entry.evidenceUrl); return url.protocol === "https:" && !url.username && !url.password; } catch { return false; }
};
const unique = (entries, predicate) => {
  if (!Array.isArray(entries)) return null;
  const matches = entries.filter(predicate);
  return matches.length === 1 ? matches[0] : null;
};

/** Explicit merchant-reviewed import authorizations. Supplier description text
 * and engine similarity cannot satisfy these gates. This does not change the
 * established exact-identity pricing policy for existing merchandise. */
export function checkImportAuthorization(item, site, policy) {
  if (policy?.schemaVersion !== 1 || policy.enabled !== true) return "catalog-authorization-policy-not-enabled";
  const config = policy.stores?.[site?.key];
  if (!config) return "store-authorization-policy-missing";
  const brand = unique(config.authorizedBrands, entry => text(item?.brandId) && entry?.brandId === item.brandId);
  if (!evidence(brand)) return "brand-resale-authorization-unverified";
  if (brand.imagesLicensed !== true) return "supplier-image-license-unverified";
  const rules = config.commercialRules;
  if (!evidence(rules) || rules.retailReferenceRule !== "verified-map-otherwise-manufacturer-retail" ||
      ["shippingCostsResolved", "feesResolved", "marginRequirementsResolved", "roundingResolved"].some(key => rules[key] !== true)) return "commercial-pricing-rules-unresolved";
  const approved = unique(config.approvedItems, entry => text(item?.itemId) && entry?.itemId === item.itemId && entry.brandId === item.brandId);
  if (!evidence(approved)) return "authoritative-item-fitment-review-required";
  if (approved.universal === true) {
    if (!text(approved.universalCategory) || !["DETAILING & CARE", "TOOLS"].includes(approved.universalCategory.toUpperCase()) ||
        !same(approved.universalCategory, item.category) || approved.labelUniversal !== true || (approved.applications?.length ?? 0) !== 0) return "universal-product-label-or-category-unverified";
    return null;
  }
  if (approved.universal !== false || !Array.isArray(approved.applications) || approved.applications.length === 0) return "authoritative-item-fitment-review-required";
  const coverage = config.supportedVehicleCoverage;
  for (const application of approved.applications) {
    if (!evidence(application) || !text(application.make) || !text(application.model) ||
        (site.key === "ecbmw" && !same(application.make, "BMW"))) return "authoritative-item-fitment-review-required";
    // The exact reviewed coverage key includes chassis/model/engine/year terms
    // when applicable. It cannot be expanded by a title or a shared engine.
    const supported = unique(coverage, entry => text(application.coverageKey) && entry?.coverageKey === application.coverageKey);
    if (!evidence(supported) || !same(supported.make, application.make) || !same(supported.model, application.model)) return "vehicle-coverage-not-confirmed";
    for (const field of ["chassis", "engine", "yearStart", "yearEnd"]) {
      if (supported[field] !== application[field]) return "vehicle-coverage-not-confirmed";
    }
  }
  return null;
}
