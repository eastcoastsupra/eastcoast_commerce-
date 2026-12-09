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

Critical source bytes are bound by an authenticated exact-head Git Commit and complete, nontruncated recursive Git Tree, regular-blob path, Git blob SHA1 and compiled SHA256. This typed tree proof never fabricates a Contents response. Exact-head source and verified ZIP bytes may be reused within one process. Current run status, artifact membership, main enabled policy and CAS state remain fresh. Each normal SDK upload still downloads and independently validates its exact root ZIP bytes before returning an opaque acknowledgement. A clock older than480seconds cannot admit consumption: a new authenticated GitHub response must first re-anchor it against monotonic continuity.

A live/unknown owner is not declared dead from lease expiry. Actual completed owner metadata is required. Unacknowledged intents remain fully charged; recovery can record debt above a cap but grants no transport permission. Missing, expired, deleted, conflicting or incomplete authority stops the worker rather than inventing a zero ledger. A zero-capacity checkpoint is a positive no-new-permission witness, not an accounting reset or physical grant.

## Bounded history and recovery

The latest authenticated immutable full checkpoint carries the original immutable historical-debt receipt, the remaining new-reservation liability tail, unresolved intent witnesses, terminal proofs, workflow scan watermarks and older pending producer runs. It does not recursively embed prior artifact trees. New producer runs and previously pending runs are checked, including failed and canceled origins; a missing required witness holds. Metadata listings are complete and bounded at 10,000 runs per fixed workflow, with unfiltered gap classification; they are not yet a constant-cost incremental API scan. That ceiling and measured GitHub-read/runner overhead require monitoring and review before a long-lived deployment. A bounded repository artifact prefix finds candidates only; complete producer coverage establishes the actual high-water state even when unrelated artifact totals exceed 1,000.

V2 accounting retains the original nonzero residual seed, every initial historical bucket, genesis, cutoff and policy. Known historical jobs keep their actual original latest job/provider-end upper clocks; they are not re-aged to cutover. Both admission and independent transition validation sum residual seed, all unexpired historical buckets and every new grant. The enabled host requires the nonnull receipt digest pinned in source; legacy null/missing overlays are backward-readable only and cannot enable admission. Compaction removes only charges beyond their latest possible start plus a full day and clock safety, with actual terminal-worker evidence. It checks exact hour/day liability before and after. Its global anchor revision never resets even when its strict inner V1 accounting sequence is compacted. The old finite Git-history/branch-protection path remains preview-only and is not a deployable fallback on the current private repository plan.

Local reservation-admission journals are fsynced before use; individual synchronous attempts consume that already charged chunk in memory. The whole chunk remains charged when a journal, runner or final report is interrupted; this version performs no refunds from a local 'finished' flag or unauthenticated usage counter. Commerce's two-process ImportCanary requires a separately reviewed one-owner arrangement before enabling that workflow; the known profile's one-process assumption must not be silently bypassed.

## Seed and cutover procedure

Do not initialize an empty budget during an active day. Before review/activation:

1. Pause further pre-budget dispatches, including older/non-main refs, and drain all pre-budget workers (queued as well as running) in both known repositories. Record actual terminal Jobs/run metadata, including failed/canceled/manual paths. Inventory all known direct supplier probes.
2. Regenerate a conservative rolling-history envelope through the original authenticated cutover boundary, with complete raw run census before/after, terminal Jobs evidence and separately reviewed exact source contracts. Compare prior known-run inventory bytes/digests; a relevant previously known ID missing now holds. Visible scans do not prove that unseen deletions or outside clients are absent. Review a nonzero residual explicitly for local/direct/otherwise unaccounted known traffic; unresolved unbounded history requires a full conservative residual or a hold, never zero. Unidentified external traffic stays explicitly unverified.
3. Pin reviewed evidence, residual seed, cutover, original ledger genesis, nonnull initial historical-debt receipt and initial V2 state digests in source. Each known job bucket expires from its original conservative end plus the hour/day window and clock safety. Only the explicitly reviewed nonzero residual stays lumped at cutover for the full subsequent window. No historical bucket is removed, shortened, reset or re-aged; expiry affects usage, not the immutable receipt.
4. Create the reviewed initial ledger without any provider request. Verify exact readback and the source pin; the first authenticated provider initializer may anchor only that exact initial state after proving no prior eligible budget producer exists. Missing later anchors cannot invoke genesis again.
5. Before merging even with budget OFF, reconcile legacy daily inventory's strict old/new runtime bundle against its real admitted calibration lineage. Merely filling `legacyRuntimeTransitionReference` does not bypass that engine's existing history hashes. Never reset its reviewed failure boundary.

A run created before cutover but completed/updated afterward must still authenticate; creation time alone never clears that late worker from the seed boundary.

Use the read-only `scripts/prepare-budget-cutover.mjs` initializer described below; no initial bundle was generated from live data by these code changes. All enable flags, initial digests and due-wakeup evidence remain OFF/null in the prepared configuration. Activation requires reviewed write permissions, SDK upload/readback canaries, CAS race/interruption/rollback canaries, complete provider-entry coverage, and both repositories' compatible runtime closures.

Dated proposal inputs exist privately for both repositories under `/workspace/eci-audit/turn14-rate-documentation/{offroad,commerce}-cutover-proposal-20261209/`. They are review inputs, not a completed cutover. Offroad's proposal covers251 exact workflow/head contracts and401 previously observed run IDs; all numeric provider caps remain null unless separately proven for the whole step. Its proposed10/hour+10/day residual is explicitly padding for root review. Commerce's earlier93-run snapshot and6 exact source contracts need fresh terminal Jobs and every later run; its full-profile unknown residual is a conservative placeholder, not a zero-usage assertion. Re-run the complete capture only after old workers are drained, and include the later cold intake and all newer jobs before pinning any state.

## Read-only initial bundle generation

Prepare separately reviewed exact source contracts per repository/head/workflow/job, plus a raw prior-known-run inventory and explicit nonzero residual review. A source contract names each actual provider step, the proven1.5-second physical lane/stream count and exact Git-blob SHA256s. Default `maxStarts` and `capEvidence` are null: pacing over actual terminal step duration plus clock padding provides the upper bound. A numeric cap requires separate evidence covering the ENTIRE provider step across all clients/processes/OAuth/retries/direct probes; a per-client candidate cap is insufficient. Missing source/Jobs evidence holds. These reviewed initial inputs are not caller-ready transport flags; root must inspect the captured bytes before pinning any emitted state.

Run after pausing and draining old workers, using the appropriate known profile:

```sh
node scripts/prepare-budget-cutover.mjs --profile offroad \
  --contracts /private/reviewed-source-contracts.json \
  --historical-inventory /private/prior-known-run-inventory.json \
  --residual /private/nonzero-residual-review.json \
  --reference reviewed-cutover-reference \
  --output /workspace/eci-audit/budget-cutover-new
```

Without `--evidence`, the initializer makes fixed-repository GitHub GETs only. It freezes cutoff from the FIRST authenticated server response before either census, so a run inserted during pagination cannot fall before activation merely because the last page was later. It retains the final clock only for capture freshness, rechecks the whole visible census, and requires actual job/run ends plus safety before the original lower boundary. A missing prior known relevant run holds; unobserved deletion absence remains unverified. With `--evidence /private/capture.json`, generation is entirely offline.

The private flat output contains `ledger.json` (the V2 state), `initial-debt.json`, raw evidence/review inputs, `activation-proposal.json` and a review report. All output controls are false; no branch, policy, schedule or provider is changed. Directory/file modes are700/600 outside the checkout; files are fsynced and atomically renamed. No generated bundle or wholesale/customer data belongs in the repository.

## Unattended recovery and source expiry

A budget denial before any provider is a typed zero-provider deferral: no product counter, owned mapping, held exception, source cursor or previous successful data timestamp advances. The lightweight disabled wake observer can later authenticate the exact continuation, wait until its due time without occupying an idle runner, persist a unique dispatch intent acknowledgement and submit once. Unknown dispatch responses are reconciled by the exact marker; they are not blindly resent.

Authenticated GitHub reset/Retry-After errors pause without a busy retry loop. Before the initializer returns a registered session, a private witness can prove that no provider or storefront writer was constructed; an uncertain INTENT/CAS still remains a budget reconciliation liability and is fully charged on terminal-owner recovery. A controller quota pause while a child is pending preserves that child as UNKNOWN until an actual metadata query after reset. A bootstrap pause before the earlier checkpoint can be restored emits only a typed zero-NEW-dispatch report, never an empty checkpoint or invented ownership. Consumers authenticate its actual run, source, Jobs, artifact and raw rate evidence before returning to the earlier genuine checkpoint. This proof cannot waive an ordinary failed controller or an unknown child mutation.

The wake controller remains disabled until actual manual and genuine schedule evidence has been authenticated. Offroad's current timer delivery is still unverified. Source freshness is a separate gate: the observer reports the earliest authenticated source origin/index expiry and a four-hour planning deadline. It never rewrites observation timestamps or approves a source-epoch bridge. The currently manual cold-source/epoch bridge remains an activation prerequisite for unattended operation. Age-preserving historical buckets avoid holding the whole known day total until cutover plus24h, but quota pauses can still outlive a source. The separately typed read-only expired-source recovery quarantines unchanged owned DRAFTs with their original IDs, hashes, receipts and cursor journal, then installs one reviewed fresh SAME-request cold-source bridge. No product is recreated, rebased or counted published. The permanent queue requires fresh review before any separately authorized writer adoption. Actual recovery/source-bridge canaries and the operational source-expiry procedure remain activation gates; do not fabricate a clean boundary or publish stale evidence.

The repository lock serializes only this repository. The two known profiles plus verified pacing bound their managed traffic; this is not a distributed account-wide lock. Actual supplier account binding, unidentified clients, vendor changes, token/Actions permissions, unexpected history growth, oldest quota evidence and budget denial/retry times remain operational monitoring items. The prepared wake observer holds after 2,000 historical runs (about seven days at a nominal five-minute cadence); reviewed history compaction/continuity is an additional activation prerequisite for service beyond that horizon. Its timer witnesses also require retention planning. These are explicit holds, not silent pruning. Exact provider entry and workflow bytes are pinned with the physical critical closure; changing them after cutover requires reviewed compatible-source admission, not an old-history skip.

## GitHub request cost and retained evidence

The assembled fake-provider test measures75 REST starts for a first cold grant and99 for the next cold worker including terminal-owner accounting. This includes archive downloads and keeps the complete18-workflow scan. A nominal20 such workers/hour would use about1,980 REST starts before controller, diagnostics, pagination and other repository traffic. It is a capacity estimate, not observed sustained throughput. The exact authenticated Offroad runner diagnostic48338233457/job148425130486 reported a5,000/hour core limit,4,882 remaining and118 used at2026-12-09 15:37:28UTC. This supersedes the earlier assumed1,000 limit for that observed token; it does not establish every future token or Commerce's limit. Record actual limit/remaining/reset and SDK/CAS/archive counts in canaries before enabling either profile. Invalid or missing rate evidence never invents a reset time.

Provider workflows retain a separate small `eci-turn14-budget-evidence-<runId>` artifact containing only `artifacts/request-budget/*.jsonl` (Commerce: `reports/budget/*.jsonl`). It does not add source caches to business refresh ZIPs or alter their exact root report/journal/metrics authority. Missing/unknown grant evidence remains charged and held; the evidence upload is forensic retention, not a transport permission. Unbounded external callers, long-run wake history pagination and the source-expiry/manual bridge gate remain explicit limitations.

A genuine pre-session GitHub pause also retains one flat, no-overwrite `github-control-pause.json` in `eci-t14-<profile>-initializer-pause-<runId>`. The next worker re-authenticates the terminal run, positive source/Jobs/upload proof and exact raw ZIP before accepting zero provider activity. Any same-run INTENT, GRANT or accounting checkpoint conflicts with a zero marker, across all process nonces; a GENESIS-only record must have the same nonce. Uncertain admission remains fully charged or held for missing INTENT evidence. The marker is neither an empty ledger nor a grant, and cannot waive an ordinary failed provider run.

## Validation and rollback

Offline tests use fake CAS/GitHub/SDK/ZIP providers, injected clocks and no real sleeps. They exercise grant boundaries, OAuth/retry accounting, raced/lost/unknown CAS and upload responses, failed/canceled history, rollback, missing anchors, compaction beyond 1,000 revisions, nonzero seed liability, denied continuations and preserved storefront ownership. No mock or local result proves live admission or timed delivery.

Before an eventual deployment, run credential-free clean archives in both repositories, then bounded read-only provider and serial writer canaries. Preserve all existing commercial/fitment/stock holds. This budget does not authorize additional products, price policies, stock activation or manual-field overwrites.

To pause, source-disable both host and policy together and stop future dispatches. Do not delete budget branches, artifacts, intents, journals, source checkpoints or original publication receipts. Drain already granted workers and re-account their full liability before any reviewed replacement. A disabled budget path restores the prior transport behavior, so it is not an emergency account-wide throttle by itself; supplier-capable schedules must also be paused at the reviewed cutover boundary if no admitted replacement is active.
