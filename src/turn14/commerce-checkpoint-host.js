import { createHash } from 'node:crypto';
import { readFile, mkdir, mkdtemp, readdir, stat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { commerceCheckpointDigest, commerceItemCheckpointContext, validateCommerceItemCheckpoint } from './catalog-item-checkpoint.js';

const execute = promisify(execFile), REPOSITORY = 'eastcoastsupra/eastcoast_commerce-';
const WORKFLOW_PATH = '.github/workflows/CommerceCatalog.yml', WORKFLOW_NAME = 'Supra and BMW Catalog and Price Check';
const PROVIDER = 'Check all supplier prices and prepare verified catalog imports';
const UPLOAD = 'Retain resumable supplier identity checkpoint', SUMMARY_UPLOAD = 'Run actions/upload-artifact@v4';
const SOURCE_STATUSES = ['items-paused-before-writes', 'items-complete-before-writes'];
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const metadataKeys = ['repository', 'workflowPath', 'workflowName', 'runId', 'runAttempt', 'headSha'];
const contextKeys = ['requestSha256', 'existingIdentifiersSha256', 'runtimeSha256', 'brandListSha256'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const sha = value => typeof value === 'string' && /^[a-f0-9]{40}$/u.test(value);
const id = value => typeof value === 'string' && /^[1-9]\d{0,19}$/u.test(value);
const finiteTime = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const fail = code => { throw Object.assign(new Error(code), { code }); };
const exact = (value, keys, code) => { if (!object(value) || Object.keys(value).sort().join(',') !== [...keys].sort().join(',')) fail(code); };
const clone = value => structuredClone(value);
const rawSha = bytes => createHash('sha256').update(bytes).digest('hex');
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };

/** This is a reviewed closure, not a caller-supplied set of convenient files.
 * New transitive relative imports require an explicit closure review. */
export const COMMERCE_CHECKPOINT_RUNTIME_FILES = Object.freeze([
  '.github/workflows/CommerceCatalog.yml',
  'config/CatalogEligibility.json', 'config/CommerceCatalogCheckpoint.json', 'config/Promotions.json', 'config/Shipping.json',
  'config/turn14-budget-host.json', 'config/turn14-budget-policy.json',
  'package.json', 'scripts/SyncCommerce.mjs', 'src/config/sites.js', 'src/lib/env.js', 'src/lib/http.js', 'src/lib/normalize.js',
  'src/sync/catalogMatch.js', 'src/sync/commercePolicy.js', 'src/sync/content.js', 'src/sync/eligibility.js',
  'src/sync/importProducts.js', 'src/sync/promotionCheck.js', 'src/sync/updatePrices.js',
  'src/turn14/availability.js', 'src/turn14/budget-git-history.mjs', 'src/turn14/budget-ledger-core.mjs', 'src/turn14/budget-ledger-store.mjs', 'src/turn14/budget-session.mjs', 'src/turn14/budget-github-rate.mjs', 'src/turn14/budget-initializer-pause.mjs',
  'src/turn14/budget-anchor-core.mjs','src/turn14/budget-actions-store.mjs','src/turn14/budget-artifact-runtime.mjs','src/turn14/budget-producer-source.mjs',
  'src/turn14/catalog-item-checkpoint.js', 'src/turn14/client.js', 'src/turn14/commerce-budget-host.js',
  'src/turn14/commerce-checkpoint-host.js', 'src/turn14/commerce-resumable-catalog.js', 'src/turn14/commerceCatalog.js', 'src/turn14/content.js',
  'src/turn14/physical-budget.js', 'src/turn14/request-lane.js', 'src/wix/client.js', 'src/wix/commerce.js'
].sort());

function provenance(value) {
  exact(value, metadataKeys, 'COMMERCE_CHECKPOINT_HOST_PROVENANCE_INVALID');
  if (value.repository !== REPOSITORY || value.workflowPath !== WORKFLOW_PATH || value.workflowName !== WORKFLOW_NAME ||
      !id(value.runId) || value.runAttempt !== 1 || !sha(value.headSha)) fail('COMMERCE_CHECKPOINT_HOST_PROVENANCE_INVALID');
  return clone(value);
}
function validateRuntime(value) {
  exact(value, ['schemaVersion', 'purpose', 'files', 'sha256'], 'COMMERCE_CHECKPOINT_RUNTIME_INVALID');
  if (value.schemaVersion !== 1 || value.purpose !== 'commerce-item-runtime-closure' || !Array.isArray(value.files) ||
      value.files.length !== COMMERCE_CHECKPOINT_RUNTIME_FILES.length || !hash(value.sha256)) fail('COMMERCE_CHECKPOINT_RUNTIME_INVALID');
  for (const [index, row] of value.files.entries()) {
    exact(row, ['path', 'sha256'], 'COMMERCE_CHECKPOINT_RUNTIME_INVALID');
    if (row.path !== COMMERCE_CHECKPOINT_RUNTIME_FILES[index] || !hash(row.sha256)) fail('COMMERCE_CHECKPOINT_RUNTIME_INVALID');
  }
  if (commerceCheckpointDigest(value.files) !== value.sha256) fail('COMMERCE_CHECKPOINT_RUNTIME_INVALID');
  return clone(value);
}
export async function commerceCheckpointRuntime({ readCurrentFile = readFile, repositoryRoot = ROOT } = {}) {
  if (typeof readCurrentFile !== 'function' || typeof repositoryRoot !== 'string') fail('COMMERCE_CHECKPOINT_RUNTIME_INVALID');
  const files = [];
  for (const path of COMMERCE_CHECKPOINT_RUNTIME_FILES) {
    let bytes; try { bytes = Buffer.from(await readCurrentFile(resolve(repositoryRoot, path))); } catch { fail('COMMERCE_CHECKPOINT_RUNTIME_FILE_UNAVAILABLE'); }
    if (bytes.length > 2000000) fail('COMMERCE_CHECKPOINT_RUNTIME_FILE_INVALID');
    // Code cannot introduce an unreviewed local dependency outside the closure.
    if (/\.(?:mjs|js)$/u.test(path)) {
      const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      for (const match of source.matchAll(/(?:from\s*|import\s*(?:\(\s*)?)['"](\.[^'"]+)['"]/gu)) {
        const target = resolve(repositoryRoot, path, '..', match[1]);
        if (!COMMERCE_CHECKPOINT_RUNTIME_FILES.some(p => resolve(repositoryRoot, p) === target)) fail('COMMERCE_CHECKPOINT_RUNTIME_CLOSURE_CHANGED');
      }
    }
    files.push({ path, sha256: rawSha(bytes) });
  }
  return freeze({ schemaVersion: 1, purpose: 'commerce-item-runtime-closure', files, sha256: commerceCheckpointDigest(files) });
}

export function createCommerceCheckpointArtifact({ checkpoint, provenance: inputProvenance, runtime, now = new Date() } = {}) {
  const p = provenance(inputProvenance), trustedRuntime = validateRuntime(runtime);
  const state = validateCommerceItemCheckpoint(checkpoint, { context: checkpoint?.context, brands: checkpoint?.brands, now, maxAgeHours: 24 });
  if (commerceCheckpointDigest(state.producer) !== commerceCheckpointDigest(p) || state.context.runtimeSha256 !== trustedRuntime.sha256) fail('COMMERCE_CHECKPOINT_PRODUCER_CONTEXT_INVALID');
  const status = state.status === 'items-complete' ? 'items-complete-before-writes' : 'items-paused-before-writes';
  const report = { schemaVersion: 1, purpose: 'commerce-item-identity-source-report', catalogRole: 'item-identity-source', status,
    readOnly: true, wixWrites: 0, supplierBusinessWrites: 0, provenance: p, originalStartedAt: state.startedAt,
    completedAt: now.toISOString(), checkpointSha256: state.sha256, checkpointStatus: state.status,
    contextDigests: Object.fromEntries(contextKeys.map(k => [k, state.context[k]])) };
  const checkpointBytes = `${JSON.stringify(state, null, 2)}\n`, reportBytes = `${JSON.stringify(report, null, 2)}\n`;
  const receipt = { schemaVersion: 1, purpose: 'commerce-item-identity-source-receipt', readOnly: true, wixWrites: 0,
    supplierBusinessWrites: 0, provenance: p, status, originalStartedAt: state.startedAt, checkpointSha256: state.sha256,
    checkpointFileSha256: rawSha(checkpointBytes), reportFileSha256: rawSha(reportBytes), runtime: trustedRuntime };
  const files = { 'checkpoint.json': checkpointBytes, 'report.json': reportBytes, 'receipt.json': `${JSON.stringify(receipt, null, 2)}\n` };
  return freeze({ checkpoint: state, report, receipt, files, rawFileSha256: Object.fromEntries(Object.entries(files).map(([name, bytes]) => [name, rawSha(bytes)])) });
}

function configValue(input) {
  exact(input, ['schemaVersion', 'enabled', 'mode', 'repository', 'maxSourceAgeHours', 'maxPagesPerBrand', 'maxCheckpointBytes'], 'COMMERCE_CHECKPOINT_HOST_CONFIG_INVALID');
  if (input.schemaVersion !== 1 || typeof input.enabled !== 'boolean' || input.mode !== 'existing-prices-only' || input.repository !== REPOSITORY ||
      input.maxSourceAgeHours !== 24 || input.maxPagesPerBrand !== 1000 || !Number.isSafeInteger(input.maxCheckpointBytes) ||
      input.maxCheckpointBytes < 1 || input.maxCheckpointBytes > 80000000) fail('COMMERCE_CHECKPOINT_HOST_CONFIG_INVALID');
  return clone(input);
}
function verifyRun(run, runId, workflow, { current = false } = {}) {
  if (String(run?.id) !== runId || run.repository?.full_name !== REPOSITORY || run.path !== WORKFLOW_PATH || run.head_branch !== 'main' ||
      run.run_attempt !== 1 || !['workflow_dispatch', 'schedule', 'push'].includes(run.event) || !sha(run.head_sha) ||
      !Number.isSafeInteger(run.run_number) || run.run_number < 1 || !finiteTime(run.created_at) || !finiteTime(run.updated_at) ||
      workflow?.id !== run.workflow_id || workflow.path !== WORKFLOW_PATH || workflow.name !== WORKFLOW_NAME || workflow.state !== 'active' ||
      (current ? run.status !== 'in_progress' || run.conclusion !== null : run.status !== 'completed' || run.conclusion !== 'success')) fail('COMMERCE_CHECKPOINT_RUN_UNVERIFIED');
  return { repository: REPOSITORY, workflowPath: WORKFLOW_PATH, workflowName: WORKFLOW_NAME, runId, runAttempt: 1, headSha: run.head_sha };
}
function verifyJobs(raw, run, { beforeProvider = false } = {}) {
  if (raw?.total_count !== 1 || raw.jobs?.length !== 1) fail('COMMERCE_CHECKPOINT_JOBS_UNVERIFIED');
  const job = raw.jobs[0], required = ['Set up job', 'Run actions/checkout@v4', 'Run actions/setup-node@v4', 'Run npm run validate', 'Prepare immutable physical budget artifact runtime', PROVIDER, UPLOAD, SUMMARY_UPLOAD];
  const cleanup = new Set(['Post Run actions/setup-node@v4', 'Post Run actions/checkout@v4', 'Complete job']);
  if (job.run_id !== run.id || job.run_attempt !== 1 || job.head_sha !== run.head_sha || job.status !== 'completed' ||
      !Array.isArray(job.steps) || job.steps.some(s => !required.includes(s.name) && !cleanup.has(s.name)) ||
      new Set(job.steps.map(s => s.number)).size !== job.steps.length) fail('COMMERCE_CHECKPOINT_JOBS_UNVERIFIED');
  let previous = -1;
  for (const name of required) {
    const matches = job.steps.filter(s => s.name === name), step = matches[0];
    if (matches.length !== 1 || !Number.isSafeInteger(step.number) || step.number <= previous || step.status !== 'completed' ||
        (beforeProvider && name === PROVIDER ? step.conclusion !== 'skipped' : beforeProvider && step.number < job.steps.find(s => s.name === PROVIDER)?.number
          ? !['success', 'failure', 'skipped'].includes(step.conclusion) : step.conclusion !== 'success')) fail('COMMERCE_CHECKPOINT_JOBS_UNVERIFIED');
    previous = step.number;
  }
  if (!beforeProvider && job.conclusion !== 'success') fail('COMMERCE_CHECKPOINT_JOBS_UNVERIFIED');
  return true;
}

/** Only the normal existing-price workflow may restore these read-only sources.
 * An OFF source configuration returns before any GitHub, filesystem download or
 * supplier call. No supplier transport is imported by this host. */
export async function readVerifiedCommerceCheckpoint({ sourceRunId = null, env = process.env, config: inputConfig, currentRequest,
  existingSkus, brands, now = new Date() } = {}, { fetcher = globalThis.fetch, runCommand = execute,
  readCurrentFile = readFile, repositoryRoot = ROOT, temporaryRoot = tmpdir(), monotonicNow = () => performance.now() } = {}) {
  const config = configValue(inputConfig); if (!config.enabled) return null;
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_REPOSITORY !== REPOSITORY || env.GITHUB_REF !== 'refs/heads/main' ||
      env.GITHUB_WORKFLOW !== WORKFLOW_NAME || env.GITHUB_RUN_ATTEMPT !== '1' || !id(env.GITHUB_RUN_ID) || !sha(env.GITHUB_SHA) ||
      typeof env.GITHUB_TOKEN !== 'string' || !env.GITHUB_TOKEN || !(now instanceof Date) || !Number.isFinite(now.getTime()) ||
      sourceRunId !== null && (!id(sourceRunId) || BigInt(sourceRunId) >= BigInt(env.GITHUB_RUN_ID))) fail('COMMERCE_CHECKPOINT_HOST_UNVERIFIED');
  exact(currentRequest, ['schemaVersion', 'purpose', 'mode', 'brandNames', 'maxPagesPerBrand', 'maxSourceAgeHours'], 'COMMERCE_CHECKPOINT_REQUEST_INVALID');
  if (currentRequest.schemaVersion !== 1 || currentRequest.purpose !== 'commerce-existing-prices-item-identity-source' ||
      currentRequest.mode !== 'existing-prices-only' || currentRequest.maxPagesPerBrand !== 1000 || currentRequest.maxSourceAgeHours !== 24 ||
      currentRequest.brandNames !== null && (!Array.isArray(currentRequest.brandNames) || currentRequest.brandNames.some(v => typeof v !== 'string' || !v.trim()))) fail('COMMERCE_CHECKPOINT_REQUEST_INVALID');
  if (typeof monotonicNow !== 'function') fail('COMMERCE_CHECKPOINT_SERVER_CLOCK_UNVERIFIED');
  const monotonicStart = monotonicNow(); let previousMonotonic = monotonicStart;
  if (!Number.isFinite(monotonicStart) || monotonicStart < 0) fail('COMMERCE_CHECKPOINT_SERVER_CLOCK_UNVERIFIED');
  const currentInstant = () => { const observed = monotonicNow();
    if (!Number.isFinite(observed) || observed < previousMonotonic || observed < monotonicStart) fail('COMMERCE_CHECKPOINT_SERVER_CLOCK_UNVERIFIED');
    previousMonotonic = observed; const value = new Date(now.getTime() + Math.ceil(observed - monotonicStart));
    if (!Number.isFinite(value.getTime())) fail('COMMERCE_CHECKPOINT_SERVER_CLOCK_UNVERIFIED'); return value; };
  const runtime = await commerceCheckpointRuntime({ readCurrentFile, repositoryRoot });
  let policy, budgetHost;
  try { const sourceConfig = configValue(JSON.parse(await readCurrentFile(resolve(repositoryRoot, 'config/CommerceCatalogCheckpoint.json'))));
    if (commerceCheckpointDigest(sourceConfig) !== commerceCheckpointDigest(config)) fail('COMMERCE_CHECKPOINT_SOURCE_CONFIG_CHANGED');
    policy = JSON.parse(await readCurrentFile(resolve(repositoryRoot, 'config/turn14-budget-policy.json')));
    budgetHost = JSON.parse(await readCurrentFile(resolve(repositoryRoot, 'config/turn14-budget-host.json'))); } catch { fail('COMMERCE_CHECKPOINT_BUDGET_CONFIG_REQUIRED'); }
  if (policy.enabled !== true || budgetHost.enabled !== true || budgetHost.profile !== 'commerce' || budgetHost.scopeMode !== 'two-known-repositories-only' ||
      !Number.isSafeInteger(budgetHost.activation?.notBeforeMs) || budgetHost.activation.notBeforeMs > now.getTime()) fail('COMMERCE_CHECKPOINT_BUDGET_CONFIG_REQUIRED');
  let cacheRoot;
  try { const repositoryReal = await realpath(repositoryRoot); cacheRoot = await realpath(temporaryRoot);
    const from = relative(repositoryReal, cacheRoot);
    if (from === '' || from !== '..' && !from.startsWith(`..${sep}`) && !isAbsolute(from)) fail('COMMERCE_CHECKPOINT_CACHE_INSIDE_REPOSITORY');
  } catch (error) { if (error?.code === 'COMMERCE_CHECKPOINT_CACHE_INSIDE_REPOSITORY') throw error; fail('COMMERCE_CHECKPOINT_CACHE_UNAVAILABLE'); }
  // An expired latest producer still has to be authenticated before beginning
  // a wholly fresh baseline. A metadata-createdAt filter is not its source TTL.
  const cutoffMs = budgetHost.activation.notBeforeMs;
  let serverNow = null;
  const api = async path => {
    let response, value; try { response = await fetcher(`https://api.github.com/repos/${REPOSITORY}${path}`, {
      headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`, accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
      redirect: 'error', signal: AbortSignal.timeout(30000) }); if (!response.ok) fail('COMMERCE_CHECKPOINT_GITHUB_UNAVAILABLE');
      const dated = Date.parse(response.headers?.get?.('date'));
      if (!Number.isFinite(dated) || Number(response.headers?.get?.('age') ?? 0) !== 0 || Math.abs(dated - currentInstant().getTime()) > 5000 ||
          serverNow !== null && dated < serverNow - 1000) fail('COMMERCE_CHECKPOINT_SERVER_CLOCK_UNVERIFIED');
      serverNow = Math.max(serverNow ?? dated, dated); value = await response.json(); }
    catch (error) { if (error?.code === 'COMMERCE_CHECKPOINT_SERVER_CLOCK_UNVERIFIED') throw error; fail('COMMERCE_CHECKPOINT_GITHUB_UNAVAILABLE'); }
    return value;
  };
  const workflow = await api('/actions/workflows/CommerceCatalog.yml'), current = await api(`/actions/runs/${env.GITHUB_RUN_ID}`);
  verifyRun(current, env.GITHUB_RUN_ID, workflow, { current: true });
  if (current.head_sha !== env.GITHUB_SHA) fail('COMMERCE_CHECKPOINT_CURRENT_HEAD_CHANGED');
  const seen = new Set(), runs = [], beforeProviderRuns = []; let expectedTotal = null;
  for (let page = 1; page <= 100; page++) {
    const listing = await api(`/actions/workflows/CommerceCatalog.yml/runs?branch=main&per_page=100&page=${page}`);
    if (!Array.isArray(listing.workflow_runs) || !Number.isSafeInteger(listing.total_count) || listing.total_count < 0 ||
        expectedTotal !== null && listing.total_count !== expectedTotal || listing.workflow_runs.length > 100) fail('COMMERCE_CHECKPOINT_HISTORY_INCOMPLETE');
    expectedTotal = listing.total_count;
    for (const row of listing.workflow_runs) {
      if (!Number.isSafeInteger(row.id) || seen.has(row.id) || !Number.isSafeInteger(row.run_number) || !finiteTime(row.created_at)) fail('COMMERCE_CHECKPOINT_HISTORY_INCOMPLETE');
      seen.add(row.id);
      if (String(row.id) === env.GITHUB_RUN_ID || Date.parse(row.created_at) < cutoffMs) continue;
      if (row.repository?.full_name !== REPOSITORY || row.head_branch !== 'main' || row.path !== WORKFLOW_PATH || row.workflow_id !== workflow.id || row.run_attempt !== 1) fail('COMMERCE_CHECKPOINT_HISTORY_UNVERIFIED');
      if (['queued', 'pending'].includes(row.status) && row.conclusion === null) continue;
      if (row.status !== 'completed' || row.conclusion !== 'success') {
        const jobs = await api(`/actions/runs/${row.id}/jobs?filter=all&per_page=100`);
        verifyJobs(jobs, row, { beforeProvider: true }); beforeProviderRuns.push(row); continue;
      }
      runs.push(row);
    }
    if (seen.size === expectedTotal) break;
    if (seen.size > expectedTotal || listing.workflow_runs.length !== 100 || page === 100) fail('COMMERCE_CHECKPOINT_HISTORY_INCOMPLETE');
  }
  runs.sort((a, b) => b.run_number - a.run_number);
  const verifiedRuntimeHeads = new Set();
  async function verifyRuntimeAt(headSha, claimed = runtime) {
    if (commerceCheckpointDigest(validateRuntime(claimed)) !== commerceCheckpointDigest(runtime)) fail('COMMERCE_CHECKPOINT_RUNTIME_CHANGED');
    if (verifiedRuntimeHeads.has(headSha)) return;
    for (const row of runtime.files) {
      const file = await api(`/contents/${row.path}?ref=${headSha}`); let bytes;
      try { const encoded = file.content.replace(/\s/gu, ''); bytes = Buffer.from(encoded, 'base64');
        if (bytes.toString('base64') !== encoded) fail('COMMERCE_CHECKPOINT_RUNTIME_SOURCE_UNVERIFIED'); } catch { fail('COMMERCE_CHECKPOINT_RUNTIME_SOURCE_UNVERIFIED'); }
      const blobSha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
      if (file.type !== 'file' || file.encoding !== 'base64' || bytes.length !== file.size || bytes.length > 2000000 || file.sha !== blobSha || rawSha(bytes) !== row.sha256) fail('COMMERCE_CHECKPOINT_RUNTIME_SOURCE_UNVERIFIED');
    }
    verifiedRuntimeHeads.add(headSha);
  }
  for (const prior of beforeProviderRuns) await verifyRuntimeAt(prior.head_sha);
  const directory = await mkdtemp(join(cacheRoot, 'eci-commerce-item-source-'));
  async function artifactFor(run, name) {
    const listing = await api(`/actions/runs/${run.id}/artifacts?per_page=100`);
    if (!Array.isArray(listing.artifacts) || listing.total_count !== listing.artifacts.length || listing.artifacts.length > 100) fail('COMMERCE_CHECKPOINT_ARTIFACT_LIST_UNVERIFIED');
    const matches = listing.artifacts.filter(a => a.name === name);
    if (matches.length > 1) fail('COMMERCE_CHECKPOINT_ARTIFACT_MEMBERSHIP_INVALID');
    const a = matches[0];
    if (a && (!Number.isSafeInteger(a.id) || a.id < 1 || a.expired !== false || String(a.workflow_run?.id) !== String(run.id) || a.workflow_run.head_sha !== run.head_sha)) fail('COMMERCE_CHECKPOINT_ARTIFACT_MEMBERSHIP_INVALID');
    return a ?? null;
  }
  async function download(run, name, subdirectory, expectedFiles, maximumBytes) {
    const path = join(directory, subdirectory); await mkdir(path, { recursive: true, mode: 0o700 });
    try { await runCommand('gh', ['run', 'download', String(run.id), '--repo', REPOSITORY, '--name', name, '--dir', path], { timeout: 120000, maxBuffer: 2000000 }); }
    catch { fail('COMMERCE_CHECKPOINT_ARTIFACT_UNAVAILABLE'); }
    const entries = await readdir(path, { withFileTypes: true });
    if (entries.some(e => !e.isFile()) || entries.map(e => e.name).sort().join(',') !== [...expectedFiles].sort().join(',')) fail('COMMERCE_CHECKPOINT_ARTIFACT_LAYOUT_INVALID');
    const bytes = {}; let total = 0;
    for (const filename of expectedFiles) {
      const file = join(path, filename), info = await stat(file); total += info.size;
      if (info.size < 1 || total > maximumBytes) fail('COMMERCE_CHECKPOINT_ARTIFACT_SIZE_INVALID');
      const raw = await readFile(file);
      try { const decoded = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
        if (!Buffer.from(decoded).equals(raw)) fail('COMMERCE_CHECKPOINT_ARTIFACT_UTF8_INVALID'); bytes[filename] = decoded; }
      catch { fail('COMMERCE_CHECKPOINT_ARTIFACT_UTF8_INVALID'); }
    }
    return bytes;
  }
  const newerSummaries = []; let selected = null;
  for (const row of runs) {
    if (BigInt(String(row.id)) >= BigInt(env.GITHUB_RUN_ID)) fail('COMMERCE_CHECKPOINT_FUTURE_PRODUCER_UNVERIFIED');
    const p = verifyRun(row, String(row.id), workflow), name = `commerce-catalog-checkpoint-${row.id}`, artifact = await artifactFor(row, name);
    const jobs = await api(`/actions/runs/${row.id}/jobs?filter=all&per_page=100`); verifyJobs(jobs, row);
    if (artifact) {
      if (sourceRunId !== null && String(row.id) !== sourceRunId) fail('COMMERCE_CHECKPOINT_OLDER_SOURCE_REJECTED');
      await verifyRuntimeAt(row.head_sha);
      selected = { row, p, artifact, jobs, bytes: await download(row, name, `source-${row.id}`, ['checkpoint.json', 'receipt.json', 'report.json'], config.maxCheckpointBytes) };
      break;
    }
    const summaryName = `commerce-summary-${row.id}`, summaryArtifact = await artifactFor(row, summaryName);
    if (!summaryArtifact) fail('COMMERCE_CHECKPOINT_NEWER_RUN_UNCLASSIFIED');
    await verifyRuntimeAt(row.head_sha);
    const bytes = await download(row, summaryName, `summary-${row.id}`, ['Summary.json'], 2000000); let summary;
    try { summary = JSON.parse(bytes['Summary.json']); } catch { fail('COMMERCE_CHECKPOINT_NEWER_RUN_UNCLASSIFIED'); }
    newerSummaries.push({ row, summary });
  }
  const safeDeferred = summary => summary.status === 'catalog-budget-deferred-before-writes' && summary.noWixWrites === true &&
    ['pre-provider-budget-hold', 'existing-price-maintenance'].includes(summary.catalogRole) && summary.budgetDefer?.code === 'BUDGET_ROLLING_CAP_EXHAUSTED' &&
    ['hour', 'day'].includes(summary.budgetDefer.window) && Number.isSafeInteger(summary.budgetDefer.retryNotBeforeMs) && summary.budgetDefer.retryNotBeforeMs >= 0;
  const safeWriter = (summary, source = null) => summary.catalogRole === 'existing-price-maintenance' && summary.status === 'complete' &&
    id(summary.checkpointSource?.runId) && hash(summary.checkpointSource?.checkpointFileSha256) &&
    (!source || summary.checkpointSource.runId === String(source.row.id) && summary.checkpointSource.checkpointFileSha256 === rawSha(source.bytes['checkpoint.json'])) &&
    Array.isArray(summary.sites) && summary.sites.length === 2 && new Set(summary.sites.map(s => s.site)).size === 2 &&
    summary.sites.every(s => ['eastcoastsupra', 'ecbmw'].includes(s.site) && s.pricing?.errors === 0 && s.pricing.unverifiedWrites === 0 &&
      s.pricing.stoppedAuthorization === 0 && s.pricing.stoppedErrorLimit === 0 && s.imports?.attemptedCreates === 0 && s.imports.errors === 0);
  if (!selected) {
    if (sourceRunId !== null) fail('COMMERCE_CHECKPOINT_SOURCE_NOT_CURRENT');
    if (newerSummaries.some(({ summary }) => !safeDeferred(summary))) fail('COMMERCE_CHECKPOINT_NEWER_RUN_UNCLASSIFIED');
    return null; // A genuinely fresh baseline may begin; no cached facts are admitted.
  }
  let checkpoint, sourceReceipt, sourceReport;
  try { checkpoint = JSON.parse(selected.bytes['checkpoint.json']); sourceReceipt = JSON.parse(selected.bytes['receipt.json']); sourceReport = JSON.parse(selected.bytes['report.json']); }
  catch { fail('COMMERCE_CHECKPOINT_SOURCE_JSON_INVALID'); }
  const rebuilt = createCommerceCheckpointArtifact({ checkpoint, provenance: selected.p, runtime, now: new Date(sourceReport.completedAt) });
  if (commerceCheckpointDigest(sourceReceipt) !== commerceCheckpointDigest(rebuilt.receipt) || commerceCheckpointDigest(sourceReport) !== commerceCheckpointDigest(rebuilt.report) ||
      sourceReceipt.checkpointFileSha256 !== rawSha(selected.bytes['checkpoint.json']) || sourceReceipt.reportFileSha256 !== rawSha(selected.bytes['report.json']) ||
      !SOURCE_STATUSES.includes(sourceReport.status) || Date.parse(sourceReport.completedAt) < Date.parse(selected.row.created_at) - 2000 ||
      Date.parse(sourceReport.completedAt) > Date.parse(selected.row.updated_at) + 2000 || Date.parse(sourceReport.completedAt) > currentInstant().getTime()) fail('COMMERCE_CHECKPOINT_SOURCE_BINDING_INVALID');
  await verifyRuntimeAt(selected.row.head_sha, sourceReceipt.runtime);
  const expectedContext = commerceItemCheckpointContext({ provenance: selected.p, request: currentRequest, existingSkus, brands, runtimeSha256: runtime.sha256 });
  // Context/runtime mismatches are not an excuse to reset an expired source.
  checkpoint = validateCommerceItemCheckpoint(checkpoint, { context: expectedContext, brands, now: new Date(sourceReport.completedAt), maxAgeHours: config.maxSourceAgeHours });
  const origin = provenance(checkpoint.context.provenance);
  if (BigInt(origin.runId) > BigInt(String(selected.row.id))) fail('COMMERCE_CHECKPOINT_ORIGINAL_PRODUCER_UNVERIFIED');
  const originalRun = origin.runId === String(selected.row.id) ? selected.row : await api(`/actions/runs/${origin.runId}`);
  const originalProvenance = verifyRun(originalRun, origin.runId, workflow);
  if (commerceCheckpointDigest(originalProvenance) !== commerceCheckpointDigest(origin) ||
      Date.parse(checkpoint.startedAt) < Date.parse(originalRun.created_at) - 2000 || Date.parse(checkpoint.startedAt) > Date.parse(originalRun.updated_at) + 2000 ||
      Date.parse(checkpoint.startedAt) < cutoffMs) fail('COMMERCE_CHECKPOINT_ORIGINAL_PRODUCER_UNVERIFIED');
  await verifyRuntimeAt(origin.headSha);
  for (const { summary } of newerSummaries) {
    if (!safeDeferred(summary) && !safeWriter(summary, selected)) fail('COMMERCE_CHECKPOINT_NEWER_RUN_UNCLASSIFIED');
  }
  const validationTime = new Date(Math.max(currentInstant().getTime(), (serverNow ?? -Infinity) + 1000));
  if (validationTime.getTime() - Date.parse(checkpoint.startedAt) > config.maxSourceAgeHours * 3600000) {
    if (sourceRunId !== null) fail('COMMERCE_CHECKPOINT_SOURCE_EXPIRED');
    return null; // Verified expiry permits a complete reread from page1, never reused pages or a rewritten origin clock.
  }
  checkpoint = validateCommerceItemCheckpoint(checkpoint, { context: expectedContext, brands, now: validationTime, maxAgeHours: config.maxSourceAgeHours });
  const rawFileSha256 = Object.fromEntries(Object.entries(selected.bytes).map(([name, bytes]) => [name, rawSha(bytes)]));
  return freeze({ checkpoint, sourceReceipt, sourceReport, sourceRunId: String(selected.row.id), rawEnvelope: { metadata: selected.row,
    workflowDefinition: workflow, artifact: selected.artifact, jobs: selected.jobs, bytes: selected.bytes, rawFileSha256, runtimeSha256: runtime.sha256 } });
}
