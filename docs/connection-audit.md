# ECI production connection checks

The read-only `ConnectionAudit.yml` workflow tests the existing production Turn 14 OAuth credentials separately for Supra and BMW, then reads product, account pricing, inventory, images/descriptions, and vehicle-ID fitment for two previously imported managed products per store. It compares each with a fresh Wix SKU query and exact product read. It makes no product, pricing, stock, order, or fulfillment writes.

Run manually with the workflow dispatch button, or on its configured daily UTC schedule `17 4 * * *`. The schedule takes effect on the default branch and may be delayed by GitHub. The workflow shares `eastcoast-commerce-writes` with all existing supplier readers. Existing catalog pricing remains on `37 */6 * * *`, with `max-creates 0`; this diagnostic does not duplicate a catalog import job.

`reports/connections/Summary.json` and the Actions step summary contain per-store check times, endpoint-access status, last successful endpoint check for that run, failed-request counts, comparison relations, and next nominal diagnostic run. Artifacts retain 30 days. The existing GitHub Actions checks surface failed requests; notification delivery depends on the owner's existing GitHub notification settings. No external recipient or new notification service is configured.

Reports intentionally include only allowlisted statuses, boolean comparisons, fixed reason codes and counts. They omit credentials, raw bodies, supplier/store identifiers, source text, image URLs, prices and dealer costs. `equal`, `above` and `below` compare the published product price with the unique current MAP, otherwise the supported manufacturer retail reference. They do not prove margin sufficiency. Availability agreement compares explicit supplier orderable on-hand stock with an observed store stock flag; a missing store flag remains unverified. Supplier stock is not local stock.

Successful HTTP access and recognized response schemas are reported separately. Vehicle IDs prove access to fitment data, not the accuracy of decoded chassis/model/engine/year applications. The overall ECI status remains partially working until the explicit catalog authorization, pricing decisions, ongoing inventory synchronization, and application mapping are resolved. A successful diagnostic is not a successful synchronization or a freshness guarantee for every store product. The previous successful endpoint-check timestamp is retained in its dated workflow artifact, not invented from the presence of an old listing.

For a bounded local read using an already authorized environment:

```sh
node scripts/AuditConnections.mjs
```

Required secret names are `TURN14_CLIENT_ID`, `TURN14_CLIENT_SECRET` and `WIX_API_KEY`. Production uses the existing GitHub Actions repository secrets. Do not copy or print their values.

# New-product authorization holds

`config/CatalogEligibility.json` defaults to disabled. This preserves the existing `max-creates 0` schedule and explicitly prevents a future positive cap from bypassing missing commercial or fitment decisions. Existing exact-identity, raise-only pricing continues unchanged.

Enabling new imports requires reviewed evidence per store:

- Exactly one authorization for the supplier brand ID, an HTTPS evidence reference, and licensed image rights.
- Approved commercial policy using the existing retail reference rule, plus resolved shipping costs, fees, margin requirements and rounding. “Resolved” records an actual business decision, including an explicit decision that no additional floor applies; it must not be inferred.
- Exactly one reviewed approval for the supplier item ID and brand ID. Vehicle applications need authoritative evidence and must match a separately reviewed existing coverage key, make/model, and the same chassis, engine and year bounds where supplied. Names and shared engines cannot establish compatibility.
- Universal products need an explicit approved detailing/tools category, no vehicle applications, and an explicit universal label. The importer adds that label to the product description.

Duplicate or incomplete authorizations hold the product. The existing identity, restriction, shipping, image, inventory and hidden-before-publication safeguards still run. This authorization layer does not grant legal resale rights or verify the truth of an unreviewed manifest entry. Keep private agreements outside the public repository and reference only an appropriate non-secret evidence location.

# Recovery and rollback

Transport recovery now honors numeric or HTTP-date `Retry-After`; absent headers use bounded exponential backoff with jitter. One GET may renew its token and replay once after 401. A second 401 or any 403 propagates. Every supplier attempt still joins the existing request lane. Explicit no-retry mutation paths remain unchanged.

The audit and authorization change performs no storefront writes. To stop diagnostics, disable `ConnectionAudit.yml`. To roll back these code changes, revert the reviewed integration commit and validate before deployment. Keep the import policy disabled and creation cap zero while unresolved gates remain. Do not roll back by replaying uncertain product mutations.
