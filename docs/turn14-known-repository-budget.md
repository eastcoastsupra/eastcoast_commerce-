# Prepared Turn14 budget for the two known repositories

This implementation is **disabled, not deployed, and not verified running**. It prepares enforcement for Offroad and the shared Supra/BMW Commerce repository. It does not cover unidentified clients, prove those repositories use the same supplier account, or certify total account headroom. Braman and Windsor are excluded.

Dated supplier support evidence (2026-11-11, reference in `config/turn14-budget-policy.json`) states 5 GET/second, 2 POST/second, 5,000 GET/hour and 30,000 GET/day for the named East Coast Supra account. The fixed technical allocations are:

| Profile | Rolling hour | Rolling 24 hours | Discovery portion reserved within those limits |
| --- | ---: | ---: | ---: |
| Offroad | 2,800 | 18,000 | 200/hour and 400/day |
| Supra/BMW Commerce | 1,500 | 8,000 | None |
| Combined known repositories | 4,300 | 26,000 | Included above |

Every physical attempt is conservatively charged as a GET, including OAuth POST, retries and failed requests. These allocations are request ceilings, not invented pricing or margin rules. Neither workflow start times nor a daily UTC reset determine the rolling accounting windows. Normal Offroad work cannot spend the protected discovery portion. A single job cannot reserve more than 200 starts per chunk; Commerce renews bounded chunks while preserving its existing catalog checkpoint.

## Durable admission without a paid branch-protection feature

Each repository has a fixed ledger branch and `budget/ledger.json`; the other repository's token is unnecessary. The ledger is a cache of accounting state, not independent high-water authority. The enabled host uses the `immutable-actions-highwater-v1` path:

1. Authenticate the actual first-attempt main-branch provider run, workflow definition, positive Jobs steps and source Git blobs, including the critical physical-budget closure. Use bounded GitHub server-Date intervals plus a monotonic process clock.
2. Persist an immutable, uniquely named INTENT artifact and verify the exact server artifact membership, archive bytes and acknowledgement **before** a single Contents-SHA CAS attempt.
3. Re-read the exact committed state. A lost CAS response is reconciled only by the identical intended transition; an absent/unknown result stops without replay.
4. Persist and verify a unique GRANT artifact containing the exact state and intent. Only its opaque acknowledgement allows the private session to admit physical starts. A CAS or upload-shaped caller object grants nothing.
5. The synchronous final hook checks the owned reservation, clock, start ordinal and 1.5-second spacing immediately before every fetch. The client also checks its existing job cap before obtaining another chunk or renewing OAuth.

The SDK is pinned to `@actions/artifact@2.3.2` in a private runner-temp directory. The existing provider step runs inside `actions/github-script@v7` to make the official ephemeral Actions runtime available. Provider secrets remain scoped to that step. The source-OFF preparation step installs nothing. Contents-write is needed only for the fixed profile ledger branch; Actions read authenticates existing evidence. No root session token is installed as a secret.

A live/unknown owner is not declared dead from lease expiry. Actual completed owner metadata is required. Unacknowledged intents remain fully charged; recovery can record debt above a cap but grants no transport permission. Missing, expired, deleted, conflicting or incomplete authority stops the worker rather than inventing a zero ledger. A zero-capacity checkpoint is a positive no-new-permission witness, not an accounting reset or physical grant.

## Bounded history and recovery

The latest authenticated immutable full checkpoint carries the remaining rolling-liability tail, unresolved intent witnesses, terminal proofs, workflow scan watermarks and older pending producer runs. It does not recursively embed prior artifact trees. New producer runs and previously pending runs are checked, including failed and canceled origins; a missing required witness holds. Metadata listings are complete and bounded at 10,000 runs per fixed workflow, with unfiltered gap classification; they are not yet a constant-cost incremental API scan. That ceiling and measured GitHub-read/runner overhead require monitoring and review before a long-lived deployment. A bounded repository artifact prefix finds candidates only; complete producer coverage establishes the actual high-water state even when unrelated artifact totals exceed 1,000.

V2 accounting retains the original seed, genesis, cutoff and policy. Compaction removes only charges beyond their latest possible start plus a full day and clock safety, with actual terminal-worker evidence. It checks exact hour/day liability before and after. Its global anchor revision never resets even when its strict inner V1 accounting sequence is compacted. The old finite Git-history/branch-protection path remains preview-only and is not a deployable fallback on the current private repository plan.

Local reservation-admission journals are fsynced before use; individual synchronous attempts consume that already charged chunk in memory. The whole chunk remains charged when a journal, runner or final report is interrupted; this version performs no refunds from a local 'finished' flag or unauthenticated usage counter. Commerce's two-process ImportCanary requires a separately reviewed one-owner arrangement before enabling that workflow; the known profile's one-process assumption must not be silently bypassed.

## Seed and cutover procedure

Do not initialize an empty budget during an active day. Before review/activation:

1. Pause further pre-budget dispatches, including older/non-main refs, and drain all pre-budget workers (queued as well as running) in both known repositories. Record actual terminal Jobs/run metadata, including failed/canceled/manual paths. Inventory all known direct supplier probes.
2. Regenerate a nonzero conservative rolling-history envelope through the exact cutover, with raw proof digests. Missing history receives the full profile allocation, not zero. Unidentified external traffic stays explicitly unverified.
3. Pin reviewed seed, cutover, original ledger genesis and initial V2 state digests in source. The existing conservative seed is lumped at cutover and remains charged for the **entire subsequent rolling day**; it does not individually age old jobs out. Overstatement can delay work safely.
4. Create the reviewed initial ledger without any provider request. Verify exact readback and the source pin; the first authenticated provider initializer may anchor only that exact initial state after proving no prior eligible budget producer exists. Missing later anchors cannot invoke genesis again.
5. Reconcile legacy daily inventory's strict old/new runtime bundle against its real admitted calibration lineage. Merely filling `legacyRuntimeTransitionReference` does not bypass that engine's existing history hashes. Never reset its reviewed failure boundary.

A run created before cutover but completed/updated afterward must still authenticate; creation time alone never clears that late worker from the seed boundary.

All enable flags, initial digests and due-wakeup evidence remain OFF/null in the prepared configuration. Activation requires reviewed write permissions, SDK upload/readback canaries, CAS race/interruption/rollback canaries, complete provider-entry coverage, and both repositories' compatible runtime closures.

## Unattended recovery and source expiry

A budget denial before any provider is a typed zero-provider deferral: no product counter, owned mapping, held exception, source cursor or previous successful data timestamp advances. The lightweight disabled wake observer can later authenticate the exact continuation, wait until its due time without occupying an idle runner, persist a unique dispatch intent acknowledgement and submit once. Unknown dispatch responses are reconciled by the exact marker; they are not blindly resent.

The wake controller remains disabled until actual manual and genuine schedule evidence has been authenticated. Offroad's current timer delivery is still unverified. Source freshness is a separate gate: the observer reports the earliest authenticated source origin/index expiry and a four-hour planning deadline. It never rewrites observation timestamps or approves a source-epoch bridge. The currently manual cold-source/epoch bridge remains an activation prerequisite for unattended operation. A lumped historical DAY seed can delay normal work until cutover plus a full day. Bridging just before enable does not prevent an old source expiring after staging while quota is exhausted. Current V2 has no age-preserving historical buckets, transferable finish-shard reserve, or approved mid-shard rebase/abandon receipt. Therefore automatic stage/publication activation remains blocked on that recovery/admission design; read-only quota canaries can proceed separately after review. If a source expires mid-shard, preserve every owned DRAFT, receipt and count and hold—do not reset its cursor, fabricate a clean boundary, replay creation or publish stale evidence. Waiting out the seed before collecting a genuinely fresh cold source removes that initial-seed timing conflict, but later source/finish-budget controls still require review.

The repository lock serializes only this repository. The two known profiles plus verified pacing bound their managed traffic; this is not a distributed account-wide lock. Actual supplier account binding, unidentified clients, vendor changes, token/Actions permissions, unexpected history growth, oldest quota evidence and budget denial/retry times remain operational monitoring items. The prepared wake observer holds after 2,000 historical runs (about seven days at a nominal five-minute cadence); reviewed history compaction/continuity is an additional activation prerequisite for service beyond that horizon. Its timer witnesses also require retention planning. These are explicit holds, not silent pruning. Exact provider entry and workflow bytes are pinned with the physical critical closure; changing them after cutover requires reviewed compatible-source admission, not an old-history skip.

## Validation and rollback

Offline tests use fake CAS/GitHub/SDK/ZIP providers, injected clocks and no real sleeps. They exercise grant boundaries, OAuth/retry accounting, raced/lost/unknown CAS and upload responses, failed/canceled history, rollback, missing anchors, compaction beyond 1,000 revisions, nonzero seed liability, denied continuations and preserved storefront ownership. No mock or local result proves live admission or timed delivery.

Before an eventual deployment, run credential-free clean archives in both repositories, then bounded read-only provider and serial writer canaries. Preserve all existing commercial/fitment/stock holds. This budget does not authorize additional products, price policies, stock activation or manual-field overwrites.

To pause, source-disable both host and policy together and stop future dispatches. Do not delete budget branches, artifacts, intents, journals, source checkpoints or original publication receipts. Drain already granted workers and re-account their full liability before any reviewed replacement. A disabled budget path restores the prior transport behavior, so it is not an emergency account-wide throttle by itself; supplier-capable schedules must also be paused at the reviewed cutover boundary if no admitted replacement is active.
