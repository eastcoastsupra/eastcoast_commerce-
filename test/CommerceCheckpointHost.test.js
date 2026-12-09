import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, writeFile, mkdtemp, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMMERCE_CHECKPOINT_RUNTIME_FILES, commerceCheckpointRuntime, createCommerceCheckpointArtifact,
  readVerifiedCommerceCheckpoint } from '../src/turn14/commerce-checkpoint-host.js';
import { createCommerceItemCheckpoint, appendCommerceItemPage, commerceCheckpointDigest, commerceItemCheckpointContext } from '../src/turn14/catalog-item-checkpoint.js';

const NOW = Date.parse('2026-12-09T12:00:00Z'), REPO = 'eastcoastsupra/eastcoast_commerce-', PATH = '.github/workflows/CommerceCatalog.yml';
const NAME = 'Supra and BMW Catalog and Price Check', PROVIDER = 'Check all supplier prices and prepare verified catalog imports';
const SOURCE_HEAD = 'b'.repeat(40), CURRENT_HEAD = 'c'.repeat(40), copy = value => structuredClone(value);
const rawSha = value => createHash('sha256').update(value).digest('hex');
const blob = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const p = runId => ({ repository: REPO, workflowPath: PATH, workflowName: NAME, runId, runAttempt: 1, headSha: SOURCE_HEAD });
const config = () => ({ schemaVersion: 1, enabled: true, mode: 'existing-prices-only', repository: REPO, maxSourceAgeHours: 24, maxPagesPerBrand: 1000, maxCheckpointBytes: 80000000 });
const request = () => ({ schemaVersion: 1, purpose: 'commerce-existing-prices-item-identity-source', mode: 'existing-prices-only', brandNames: null, maxPagesPerBrand: 1000, maxSourceAgeHours: 24 });
const run = (id, number, created = NOW - 20000) => ({ id: Number(id), repository: { full_name: REPO }, path: PATH, head_branch: 'main',
  run_attempt: 1, event: 'workflow_dispatch', head_sha: SOURCE_HEAD, run_number: number, workflow_id: 123,
  status: 'completed', conclusion: 'success', created_at: new Date(created).toISOString(), updated_at: new Date(NOW - 4000).toISOString() });
function jobs(meta) {
  const names = ['Set up job', 'Run actions/checkout@v4', 'Run actions/setup-node@v4', 'Run npm run validate', 'Prepare immutable physical budget artifact runtime', PROVIDER,
    'Retain resumable supplier identity checkpoint', 'Run actions/upload-artifact@v4', 'Post Run actions/checkout@v4', 'Complete job'];
  return { total_count: 1, jobs: [{ run_id: meta.id, run_attempt: 1, head_sha: meta.head_sha, status: 'completed', conclusion: 'success',
    steps: names.map((name, i) => ({ name, number: i + 1, status: 'completed', conclusion: 'success' })) }] };
}
async function fixture({ originalHoursAgo = 0, complete = false } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'eci-checkpoint-host-test-')), runtimeFiles = new Map(), calls = [], downloads = [], patches = [];
  let mono = 0, now = NOW;
  const cfg = config(), brands = [{ id: '1', name: 'Synthetic Account Brand' }], existingSkus = ['SKU-1'];
  for (const path of COMMERCE_CHECKPOINT_RUNTIME_FILES) runtimeFiles.set(path, Buffer.from(path.endsWith('.json') ? '{}\n' : '// Synthetic reviewed code without network or relative imports.\n'));
  runtimeFiles.set('config/CommerceCatalogCheckpoint.json', Buffer.from(JSON.stringify(cfg)));
  runtimeFiles.set('config/turn14-budget-policy.json', Buffer.from(JSON.stringify({ enabled: true })));
  runtimeFiles.set('config/turn14-budget-host.json', Buffer.from(JSON.stringify({ enabled: true, profile: 'commerce', scopeMode: 'two-known-repositories-only', activation: { notBeforeMs: NOW - 86400000 } })));
  const readCurrentFile = async filename => {
    const path = COMMERCE_CHECKPOINT_RUNTIME_FILES.find(path => filename.endsWith(path));
    if (!path) throw Error('Unreviewed local runtime file'); return runtimeFiles.get(path);
  };
  const runtime = await commerceCheckpointRuntime({ readCurrentFile, repositoryRoot: root }), sourceFiles = new Map([...runtimeFiles].map(([path, bytes]) => [path, Buffer.from(bytes)]));
  const context = commerceItemCheckpointContext({ provenance: p(originalHoursAgo ? '90' : '100'), request: request(), existingSkus, brands, runtimeSha256: runtime.sha256 });
  let checkpoint = createCommerceItemCheckpoint({ context, brands, now: new Date(NOW - originalHoursAgo * 3600000 - 10000) });
  checkpoint = appendCommerceItemPage(checkpoint, { brandId: '1', page: 1, totalPages: 2, recordIds: ['1001'], selectedItems: [], rawPageSha256: 'a'.repeat(64),
    itemsScanned: 1, rejectedBrandMismatchItems: 0, now: new Date(NOW - 10000), producer: p('100') });
  if (complete) checkpoint = appendCommerceItemPage(checkpoint, { brandId: '1', page: 2, totalPages: 2, recordIds: ['1002'], selectedItems: [], rawPageSha256: 'd'.repeat(64),
    itemsScanned: 1, rejectedBrandMismatchItems: 0, now: new Date(NOW - 9000), producer: p('100') });
  const artifact = createCommerceCheckpointArtifact({ checkpoint, provenance: p('100'), runtime, now: new Date(NOW - 5000) });
  const source = run('100', 1), current = { ...run('200', 3, NOW - 1000), head_sha: CURRENT_HEAD, status: 'in_progress', conclusion: null };
  const runs = [current, source], metadata = new Map([[100, source], [200, current]]), sourceArtifacts = new Map([[100, artifact.files]]), summaries = new Map();
  if (originalHoursAgo) { const original = { ...run('90', 1, NOW - originalHoursAgo * 3600000 - 20000),
    updated_at: new Date(NOW - originalHoursAgo * 3600000 + 10000).toISOString() }; source.run_number = 2; runs.push(original); metadata.set(90, original); }
  const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: REPO, GITHUB_REF: 'refs/heads/main', GITHUB_WORKFLOW: NAME, GITHUB_RUN_ATTEMPT: '1',
    GITHUB_RUN_ID: '200', GITHUB_SHA: CURRENT_HEAD, GITHUB_TOKEN: 'synthetic-checkpoint-token' };
  const response = value => ({ ok: true, headers: { get: name => name.toLowerCase() === 'date' ? new Date(now + mono).toUTCString() : name.toLowerCase() === 'age' ? '0' : null }, json: async () => copy(value) });
  async function fetcher(url, options) {
    const u = new URL(url), prefix = `/repos/${REPO}`, path = u.pathname.slice(prefix.length) + u.search;
    assert.equal(u.origin, 'https://api.github.com'); assert(u.pathname.startsWith(`${prefix}/`)); assert.equal(options.redirect, 'error'); calls.push(path);
    let value;
    if (path === '/actions/workflows/CommerceCatalog.yml') value = { id: 123, path: PATH, name: NAME, state: 'active' };
    else if (path.startsWith('/actions/workflows/CommerceCatalog.yml/runs?')) value = { total_count: runs.length, workflow_runs: runs };
    else if (/^\/actions\/runs\/\d+$/u.test(path)) value = metadata.get(Number(path.split('/').at(-1)));
    else if (/\/jobs\?/u.test(path)) value = jobs(metadata.get(Number(path.split('/')[3])));
    else if (/\/artifacts\?/u.test(path)) {
      const id = Number(path.split('/')[3]), meta = metadata.get(id), artifacts = [];
      if (sourceArtifacts.has(id)) artifacts.push({ id: id + 1000, name: `commerce-catalog-checkpoint-${id}`, expired: false, workflow_run: { id, head_sha: meta.head_sha } });
      if (summaries.has(id)) artifacts.push({ id: id + 2000, name: `commerce-summary-${id}`, expired: false, workflow_run: { id, head_sha: meta.head_sha } });
      value = { total_count: artifacts.length, artifacts };
    } else if (path.startsWith('/contents/')) {
      const filePath = path.slice('/contents/'.length).split('?')[0], bytes = sourceFiles.get(filePath); assert(bytes, 'Only fixed runtime files are requested');
      assert.equal(u.searchParams.get('ref'), SOURCE_HEAD);
      value = { type: 'file', encoding: 'base64', content: bytes.toString('base64'), size: bytes.length, sha: blob(bytes) };
    } else throw Error(`Unexpected fixture API path ${path}`);
    if (!value) throw Error('Missing fixture metadata');
    for (const patch of patches) if (path.includes(patch.path)) value = patch.transform(copy(value));
    return response(value);
  }
  async function runCommand(command, args) {
    assert.equal(command, 'gh'); assert.deepEqual(args.slice(0, 2), ['run', 'download']); assert.equal(args[args.indexOf('--repo') + 1], REPO);
    const id = Number(args[2]), name = args[args.indexOf('--name') + 1], directory = args[args.indexOf('--dir') + 1]; downloads.push({ id, name, directory });
    const files = name === `commerce-catalog-checkpoint-${id}` ? sourceArtifacts.get(id) : { 'Summary.json': JSON.stringify(summaries.get(id)) };
    for (const [filename, bytes] of Object.entries(files)) await writeFile(join(directory, filename), bytes);
    return { stdout: '' };
  }
  const f = { root, cfg, runtimeFiles, sourceFiles, runtime, artifact, checkpoint, context, current, source, runs, metadata, sourceArtifacts, summaries, calls, downloads, env,
    args: () => ({ sourceRunId: null, env, config: cfg, currentRequest: request(), existingSkus, brands, now: new Date(now) }),
    deps: { fetcher, runCommand, readCurrentFile, repositoryRoot: root, temporaryRoot: tmpdir(), monotonicNow: () => mono },
    patch(path, transform) { patches.push({ path, transform }); },
    advance(ms) { now += ms; },
    tick(ms) { mono += ms; },
    addSummary(summary, { id = 150, status = 'completed', conclusion = 'success' } = {}) {
      const meta = { ...run(String(id), 2, NOW - 7000), status, conclusion }; runs.splice(1, 0, meta); metadata.set(id, meta); summaries.set(id, summary); return meta;
    },
    async read(overrides = {}) { return readVerifiedCommerceCheckpoint({ ...f.args(), ...overrides }, f.deps); }
  };
  return f;
}

test('OFF checkpoint mode performs no HTTP or source download and cannot restore an arbitrary caller-provided source', async () => {
  const f = await fixture(); assert.equal(await f.read({ config: { ...f.cfg, enabled: false } }), null);
  assert.equal(f.calls.length, 0); assert.equal(f.downloads.length, 0);
  await assert.rejects(() => f.read({ sourceRunId: '200' }), { code: 'COMMERCE_CHECKPOINT_HOST_UNVERIFIED' });
  assert.equal(f.calls.length, 0);
  await assert.rejects(() => readVerifiedCommerceCheckpoint(f.args(), { ...f.deps, temporaryRoot: f.root }), { code: 'COMMERCE_CHECKPOINT_CACHE_INSIDE_REPOSITORY' });
  const aliases = await mkdtemp(join(tmpdir(), 'eci-checkpoint-alias-')), alias = join(aliases, 'inside'); await symlink(f.root, alias);
  await assert.rejects(() => readVerifiedCommerceCheckpoint(f.args(), { ...f.deps, temporaryRoot: alias }), { code: 'COMMERCE_CHECKPOINT_CACHE_INSIDE_REPOSITORY' });
  assert.equal(f.calls.length, 0); assert.equal(f.downloads.length, 0);
});

test('authenticated actual3-file sources preserve exact bytes/context and admit only identity data before writes', async () => {
  for (const complete of [false, true]) {
    const f = await fixture({ complete }), result = await f.read();
    assert.equal(result.sourceRunId, '100'); assert.equal(result.checkpoint.startedAt, f.checkpoint.startedAt);
    assert.equal(result.sourceReport.status, complete ? 'items-complete-before-writes' : 'items-paused-before-writes');
    assert.equal(result.sourceReport.wixWrites, 0); assert.equal(result.sourceReceipt.supplierBusinessWrites, 0);
    assert.deepEqual(result.rawEnvelope.rawFileSha256, f.artifact.rawFileSha256); assert.equal(result.checkpoint.context.runtimeSha256, f.runtime.sha256);
    assert.equal(result.rawEnvelope.bytes['checkpoint.json'], f.artifact.files['checkpoint.json']);
    assert.equal(f.downloads.length, 1); assert(!f.downloads[0].directory.includes('reports/catalog-checkpoint'));
    assert.equal(Object.isFrozen(result), true); assert.equal(Object.isFrozen(result.checkpoint), true);
  }
});

test('runtime source-head hashes, raw artifact hashes and the complete ordered provider/upload proof are independent gates', async () => {
  for (const modify of [
    f => f.patch('/contents/', x => ({ ...x, sha: 'f'.repeat(40) })),
    f => { f.runtimeFiles.set('src/sync/updatePrices.js', Buffer.from('// Changed current pricing contract\n')); },
    f => { const files = { ...f.artifact.files, 'checkpoint.json': JSON.stringify(f.checkpoint) }; f.sourceArtifacts.set(100, files); },
    f => f.patch('/jobs?', x => { x.jobs[0].steps = x.jobs[0].steps.filter(s => s.name !== 'Run npm run validate'); return x; }),
    f => f.patch('/jobs?', x => { x.jobs[0].steps.find(s => s.name === PROVIDER).conclusion = 'skipped'; return x; }),
    f => f.patch('/jobs?', x => { x.jobs[0].steps.find(s => s.name === 'Retain resumable supplier identity checkpoint').number = 1; return x; })
  ]) { const f = await fixture(); modify(f); await assert.rejects(() => f.read()); }
});

test('incomplete/misbound metadata, artifact membership, repository and workflow provenance fail closed', async () => {
  const cases = [
    ['/actions/workflows/CommerceCatalog.yml', x => ({ ...x, id: 456 })],
    ['/actions/workflows/CommerceCatalog.yml/runs?', x => ({ ...x, total_count: 99 })],
    ['/actions/workflows/CommerceCatalog.yml/runs?', x => { x.workflow_runs[1].run_attempt = 2; return x; }],
    ['/actions/runs/100/artifacts?', x => { x.artifacts[0].workflow_run.head_sha = 'f'.repeat(40); return x; }],
    ['/actions/runs/100/artifacts?', x => { x.artifacts[0].expired = true; return x; }],
    ['/actions/runs/100/jobs?', x => { x.jobs[0].head_sha = 'f'.repeat(40); return x; }]
  ];
  for (const [path, transform] of cases) { const f = await fixture(); f.patch(path, transform); await assert.rejects(() => f.read()); }
});

test('a newer failed/active/unknown producer or a manually selected older source cannot be skipped as an empty catalog', async () => {
  for (const [status, conclusion] of [['completed', 'failure'], ['completed', 'cancelled'], ['in_progress', null]]) {
    const f = await fixture(); f.addSummary({}, { status, conclusion }); await assert.rejects(() => f.read());
  }
  const unknown = await fixture(); unknown.addSummary({ status: 'complete' });
  await assert.rejects(() => unknown.read(), { code: 'COMMERCE_CHECKPOINT_NEWER_RUN_UNCLASSIFIED' });
  const older = await fixture(); await assert.rejects(() => older.read({ sourceRunId: '90' }), { code: 'COMMERCE_CHECKPOINT_OLDER_SOURCE_REJECTED' });
});

test('only a positively skipped provider under the exact runtime can clear a known pre-provider failure', async () => {
  const f = await fixture(); f.addSummary({}, { status: 'completed', conclusion: 'failure' });
  f.patch('/actions/runs/150/jobs?', x => { x.jobs[0].conclusion = 'failure';
    x.jobs[0].steps.find(s => s.name === 'Run npm run validate').conclusion = 'failure';
    x.jobs[0].steps.find(s => s.name === PROVIDER).conclusion = 'skipped'; return x; });
  assert.equal((await f.read()).sourceRunId, '100');
  const unknown = await fixture(); unknown.addSummary({}, { status: 'completed', conclusion: 'failure' });
  unknown.patch('/actions/runs/150/jobs?', x => { x.jobs[0].steps = [{ name: PROVIDER, number: 1, status: 'completed', conclusion: 'skipped' }]; return x; });
  await assert.rejects(() => unknown.read(), { code: 'COMMERCE_CHECKPOINT_JOBS_UNVERIFIED' });
});

test('a genuine safe newer budget defer is classified from actual successful runtime/jobs while retaining the original source', async () => {
  const f = await fixture(); f.addSummary({ catalogRole: 'pre-provider-budget-hold', status: 'catalog-budget-deferred-before-writes', noWixWrites: true,
    budgetDefer: { code: 'BUDGET_ROLLING_CAP_EXHAUSTED', window: 'hour', retryNotBeforeMs: NOW + 3600000 } });
  const result = await f.read(); assert.equal(result.sourceRunId, '100'); assert.equal(result.checkpoint.startedAt, f.checkpoint.startedAt);
  const unsafe = await fixture(); unsafe.addSummary({ catalogRole: 'pre-provider-budget-hold', status: 'catalog-budget-deferred-before-writes', noWixWrites: true,
    budgetDefer: { code: 'BUDGET_GITHUB_UNAVAILABLE', window: 'hour', retryNotBeforeMs: NOW + 3600000 } });
  await assert.rejects(() => unsafe.read(), { code: 'COMMERCE_CHECKPOINT_NEWER_RUN_UNCLASSIFIED' });
});

test('newer successful existing-price maintenance requires exact source binding and zero unknown writes/errors', async () => {
  const make = f => ({ catalogRole: 'existing-price-maintenance', status: 'complete', checkpointSource: { runId: '100', checkpointFileSha256: rawSha(f.artifact.files['checkpoint.json']) },
    sites: ['eastcoastsupra', 'ecbmw'].map(site => ({ site, pricing: { errors: 0, unverifiedWrites: 0, stoppedAuthorization: 0, stoppedErrorLimit: 0 }, imports: { attemptedCreates: 0, errors: 0 } })) });
  const f = await fixture(); f.addSummary(make(f)); assert.equal((await f.read()).sourceRunId, '100');
  for (const modify of [s => { s.status = 'partial'; }, s => { s.checkpointSource.checkpointFileSha256 = 'f'.repeat(64); },
    s => { s.sites[0].pricing.unverifiedWrites = 1; }, s => { s.sites[0].imports.attemptedCreates = 1; }]) {
    const g = await fixture(), summary = make(g); modify(summary); g.addSummary(summary); await assert.rejects(() => g.read());
  }
});

test('a recent resume cannot extend the original24-hour source clock and changedSKU/brand/request contexts are not reused', async () => {
  const f = await fixture({ originalHoursAgo: 23 }); f.advance(2 * 3600000);
  assert.equal(await f.read(), null, 'verified original expiry admits no old pages and permits only a new cold baseline');
  await assert.rejects(() => f.read({ sourceRunId: '100' }), { code: 'COMMERCE_CHECKPOINT_SOURCE_EXPIRED' });
  await assert.rejects(() => f.read({ existingSkus: ['DIFFERENT'] }), { code: 'COMMERCE_CHECKPOINT_CONTEXT_CHANGED' });
  assert.equal(f.checkpoint.startedAt, new Date(NOW - 23 * 3600000 - 10000).toISOString());
  const g = await fixture();
  for (const override of [{ existingSkus: ['NEW-SKU'] }, { brands: [{ id: '1', name: 'Renamed Brand' }] },
    { currentRequest: { ...request(), brandNames: ['Different Brand'] } }]) await assert.rejects(() => g.read(override));
  assert.equal((await g.read()).checkpoint.startedAt, g.checkpoint.startedAt);
});

test('clock discontinuities, elapsed download time and a mismatched actual original producer cannot extend freshness', async () => {
  const f = await fixture(), delegate = f.deps.fetcher;
  f.deps.fetcher = async (...args) => { const response = await delegate(...args); return { ...response,
    headers: { get: name => name.toLowerCase() === 'date' ? new Date(NOW - 60000).toUTCString() : response.headers.get(name) } }; };
  await assert.rejects(() => f.read(), { code: 'COMMERCE_CHECKPOINT_SERVER_CLOCK_UNVERIFIED' });
  const g = await fixture({ originalHoursAgo: 23 }), download = g.deps.runCommand;
  g.deps.runCommand = async (...args) => { const value = await download(...args); g.tick(2 * 3600000); return value; };
  assert.equal(await g.read(), null, 'time spent downloading does not freeze the24-hour age check');
  const h = await fixture({ originalHoursAgo: 23 }); h.metadata.get(90).head_sha = 'f'.repeat(40);
  await assert.rejects(() => h.read(), { code: 'COMMERCE_CHECKPOINT_ORIGINAL_PRODUCER_UNVERIFIED' });
});

test('extra archive files, raw commercial fields or unreviewed runtime imports never become a source receipt', async () => {
  const f = await fixture(); f.sourceArtifacts.set(100, { ...f.artifact.files, 'cost-export.json': '{}' });
  await assert.rejects(() => f.read(), { code: 'COMMERCE_CHECKPOINT_ARTIFACT_LAYOUT_INVALID' });
  const invalid = await fixture(); invalid.sourceArtifacts.set(100, { ...invalid.artifact.files, 'report.json': Buffer.from([0xff, 0xfe]) });
  await assert.rejects(() => invalid.read(), { code: 'COMMERCE_CHECKPOINT_ARTIFACT_UTF8_INVALID' });
  const g = await fixture(), modified = { ...g.checkpoint, cost: 10 }; delete modified.sha256; modified.sha256 = commerceCheckpointDigest(modified);
  await assert.rejects(async () => createCommerceCheckpointArtifact({ checkpoint: modified, provenance: p('100'), runtime: g.runtime, now: new Date(NOW - 5000) }));
  const h = await fixture(); h.runtimeFiles.set('scripts/SyncCommerce.mjs', Buffer.from("import './unreviewed-helper.js';\n"));
  await assert.rejects(() => h.read(), { code: 'COMMERCE_CHECKPOINT_RUNTIME_CLOSURE_CHANGED' });
});
