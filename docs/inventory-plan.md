# Bounded Wix inventory ownership review

`node scripts/AuditConnections.mjs` now produces `reports/connections/InventoryPlan.json` beside the existing connection report. It reuses the same supplier and storefront reads for the four exact prior imports, adds no provider requests, and uses the existing daily 04:17 UTC workflow and concurrency group. It never writes inventory, changes tracking, creates products or modifies prices.

The persistable artifact contains per-site counts and fixed hold reasons only. Supplier quantities, product identifiers, catalog text, costs, private review fingerprints and raw provider responses remain in memory. The artifact is atomically replaced after each checkpoint and uploaded with the existing health report. A partial/interrupted review is marked partial; it cannot establish completed synchronization.

## Why the current default holds inventory changes

`STATUS.md` records the November 3/4 creation canary and explicitly says inventory was initialized during import, not continuously synchronized. `src/sync/importProducts.js` initialized tracked quantity from the supplier but stored no durable last-applied stock/ownership marker. That proves how the initial quantity was populated, not whether later merchant stock edits, local inventory or cross-store allocation should be overwritten.

`config/InventoryOwnership.json` therefore defaults to disabled. Current valid source/product comparisons are reported, and every otherwise suitable item is held as `stock-ownership-not-reviewed`. Do not turn the flag on merely to remove a warning.

Before any write implementation is enabled, the merchant must establish whether each store's tracked stock is supplier-only, includes local inventory, or represents stock shared across sites. This planner supports only explicitly reviewed supplier-only stock with no shared local allocation. A combined or shared mode needs a separate allocation/reservation design.

## Review and preservation rules

- Exact store ID, known original product ID and `T14-<itemId>` must agree. Hidden products, choices/managed variants, unknown tracking or invalid quantities are held.
- Supplier item and pricing IDs must agree, current item must be active/purchasable, selling unit must be one, and every explicitly orderable warehouse must have a valid observed quantity. Missing/failed/incomplete supplier evidence is unknown; it never proposes zero. A verified observed zero remains zero.
- Supplier observations and plans expire within explicitly configured bounds. The checked-in 300-second limits govern only read-only plan freshness, not write authorization or a refresh promise.
- A future ownership review needs exactly one per-item approval, a dated HTTPS evidence reference, explicit absence of a manual quantity override, and current protected-field/quantity hashes from `inventoryFingerprints`. The fingerprint includes store identity and preserves price, description, media, variants and other merchant fields. Do not publish those private review snapshots.
- `revalidateInventoryPlan` requires a second fresh merchant read to match the original quantity and protected-field fingerprints and rejects expired plans. It performs no mutation. This narrows a future race window; it is not a Wix transaction, a server-side compare-and-set, a distributed lock or a reservation ledger.

There is intentionally no apply flag, mutation transport, automated approval, execution receipt or inventory write schedule. Even after ownership review, the result is only `reviewable`. A safe writer would additionally require durable before/after execution state, overlap prevention, current source eligibility, reconciliation of uncertain mutations and a deliberate stock-source design.

Rollback of this feature: revert its commit and the workflow artifact-path change. It makes no storefront mutations, so never restore stock from this aggregate review. Existing price synchronization and connection health behavior are unchanged.
