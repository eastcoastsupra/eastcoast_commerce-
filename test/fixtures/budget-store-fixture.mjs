import { createHash } from 'node:crypto';
import { createBudgetLedger, budgetDigest, budgetPolicySha256 } from '../../src/turn14/budget-ledger-core.mjs';
import { createBudgetLedgerStore } from '../../src/turn14/budget-ledger-store.mjs';
import { createBudgetSession } from '../../src/turn14/budget-session.mjs';

const copy = value => structuredClone(value);
const sha1 = value => createHash('sha1').update(value).digest('hex');
const blob = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
export const TEST_BUDGET_EPOCH = 1800000000000;

/** Strict virtual GitHub fixture. It never reads source credentials, opens a
 * socket, changes source configuration, or waits in real time. */
export function budgetStoreFixture({ profile = 'offroad', seedKind = 'historical-upper-bound', seedHour = 100, seedDay = 100,
  runId = '1000', workflow = null } = {}) {
  const repository = profile === 'offroad' ? 'eastcoastsupra/East-Coast-Offroad' : 'eastcoastsupra/eastcoast_commerce-';
  const branch = `eci-turn14-budget-${profile}-v1`, workflowFile = workflow ?? (profile === 'offroad' ? 'bulk-drafts.yml' : 'CommerceCatalog.yml');
  const workflowName = profile === 'offroad' ? workflowFile === 'bulk-intake.yml' ? 'Prepare ranked bulk Turn14 intake' : 'Stage ranked Offroad draft shard' : 'Sync East Coast Commerce Catalog';
  const workflowPath = `.github/workflows/${workflowFile}`, headSha = 'b'.repeat(40), genesisCommitSha = 'a'.repeat(40), evidenceSha = 'd'.repeat(64);
  let monotonic = 0, utcDelta = 0, revision = 0, currentCommit = genesisCommitSha;
  const epoch = TEST_BUDGET_EPOCH, waits = [], requests = [], failureQueue = [], responsePatches = [], headerOverrides = new Map(), commits = new Map(), ledgerValues = new Map(), treeCommits = new Map();
  let putBarrier = null;
  const policy = { schemaVersion: 1, purpose: 'known-repository-turn14-budget-policy', enabled: true, allocationId: 'eastcoast-known-repositories-v1',
    vendorEvidence: { reference: 'SYNTHETIC budget-store fixture; not production activation evidence', sha256: 'c'.repeat(64), statementDate: '2026-11-11', accountLabel: 'East Coast Supra',
      limits: { getPerSecond: 5, postPerSecond: 2, getPerHour: 5000, getPerDay: 30000 } },
    profiles: { offroad: { repository: 'eastcoastsupra/East-Coast-Offroad', hour: 2800, day: 18000, discoveryReserve: { hour: 200, day: 400 } },
      commerce: { repository: 'eastcoastsupra/eastcoast_commerce-', hour: 1500, day: 8000, discoveryReserve: { hour: 0, day: 0 } } },
    maxChunkStarts: 200, maxGrantDurationMs: 480000, maxClockIntervalMs: 5000, clockSafetyMs: 5000 };
  const initialLedger = createBudgetLedger(policy, { profile, serverTime: { earliestMs: epoch - 1000, latestMs: epoch + 1000 },
    seed: { kind: seedKind, reference: 'SYNTHETIC independently reviewed known usage ceiling at coordinated cutoff', sourceSha256: evidenceSha,
      latestPossibleStartMs: epoch + 1000, hour: seedKind === 'full-profile-unknown' ? policy.profiles[profile].hour : seedHour,
      day: seedKind === 'full-profile-unknown' ? policy.profiles[profile].day : seedDay } });
  function addCommit(ledger, commitSha = sha1(`synthetic-commit-${++revision}`), parent = currentCommit) {
    const treeSha = sha1(`synthetic-tree-${commitSha}`);
    ledgerValues.set(commitSha, copy(ledger)); commits.set(commitSha, { sha: commitSha, parents: parent ? [{ sha: parent }] : [], tree: { sha: treeSha } });
    treeCommits.set(treeSha, commitSha); currentCommit = commitSha; return commitSha;
  }
  addCommit(initialLedger, genesisCommitSha, null);
  const hostConfig = { schemaVersion: 1, purpose: 'repository-turn14-budget-host', enabled: true, profile,
    scopeMode: 'two-known-repositories-only', externalTraffic: 'unverified', globalAccountBudgetVerified: false,
    ledger: { branch, path: 'budget/ledger.json' }, activation: { policySha256: budgetPolicySha256(policy), genesisCommitSha,
      genesisLedgerSha256: initialLedger.genesisSha256, initialUsageEvidenceSha256: evidenceSha, cutoverEvidenceSha256: 'e'.repeat(64),
      reviewedReference: 'SYNTHETIC TEST ONLY reviewed branch/clock/source proofs', notBeforeMs: epoch - 5000,
      legacyRuntimeTransitionReference: 'SYNTHETIC TEST ONLY legacy source admission' } };
  const env = { GITHUB_ACTIONS: 'true', GITHUB_REPOSITORY: repository, GITHUB_REF: 'refs/heads/main', GITHUB_RUN_ATTEMPT: '1',
    GITHUB_RUN_ID: runId, GITHUB_RUN_NUMBER: '1', GITHUB_SHA: headSha, GITHUB_TOKEN: 'synthetic-github-token', GITHUB_WORKFLOW: workflowName };
  const run = { id: Number(runId), repository: { full_name: repository }, head_branch: 'main', head_sha: headSha, run_attempt: 1,
    event: 'workflow_dispatch', workflow_id: 123, path: workflowPath, status: 'in_progress', conclusion: null,
    name: workflowName, display_title: workflowName, updated_at: new Date(epoch - 10000).toISOString() };
  const priorRuns = new Map();
  function bytesAt(commit) { const value = ledgerValues.get(commit); if (!value) throw Error(`Unknown fixture commit ${commit}`); return Buffer.from(`${JSON.stringify(value)}\n`); }
  const response = (value, status = 200) => ({ ok: status >= 200 && status < 300, status,
    headers: { get(name) { if (headerOverrides.has(name.toLowerCase())) return headerOverrides.get(name.toLowerCase()); if (name.toLowerCase() === 'date') return new Date(epoch + monotonic + utcDelta).toUTCString(); if (name.toLowerCase() === 'age') return '0'; return null; } },
    json: async () => copy(value) });
  async function fetcher(url, options = {}) {
    const parsed = new URL(url), method = options.method ?? 'GET', path = parsed.pathname + parsed.search;
    if (parsed.origin !== 'https://api.github.com') throw Error('No supplier or arbitrary network request is permitted');
    requests.push({ method, path, at: monotonic });
    const queued = failureQueue.findIndex(f => (!f.method || f.method === method) && (!f.path || path.includes(f.path)));
    const failure = queued < 0 ? null : failureQueue.splice(queued, 1)[0];
    if (failure?.mode === 'throw-before-commit') throw Error('Synthetic transport failure before mutation');
    if (failure?.mode === 'unauthorized') return response({ message: 'Synthetic authorization failure' }, 401);
    if (failure?.mode === 'conflict') return response({ message: 'Synthetic SHA conflict' }, 409);
    let value, status = 200;
    const prefix = `/repos/${repository}`;
    if (!path.startsWith(`${prefix}/`)) throw Error('Cross-repository fixture request rejected');
    const suffix = path.slice(prefix.length);
    if (method === 'GET' && suffix.startsWith('/actions/runs/')) {
      const id = suffix.split('/').at(-1); value = id === runId ? run : priorRuns.get(id);
      if (!value) throw Error('Unknown fixture run');
    } else if (method === 'GET' && suffix === `/actions/workflows/${workflowFile}`) value = { id: 123, name: workflowName, path: workflowPath, state: 'active' };
    else if (method === 'GET' && suffix === `/branches/${branch}/protection`) value = { allow_force_pushes: { enabled: false }, allow_deletions: { enabled: false }, enforce_admins: { enabled: true }, required_linear_history: { enabled: true } };
    else if (method === 'GET' && suffix === `/git/ref/heads/${branch}`) value = { ref: `refs/heads/${branch}`, object: { sha: currentCommit, type: 'commit' } };
    else if (method === 'GET' && suffix.startsWith('/compare/')) value = { status: currentCommit === genesisCommitSha ? 'identical' : 'ahead', merge_base_commit: { sha: genesisCommitSha },
      ahead_by: commits.size - 1, total_commits: commits.size - 1, commits: [...commits.values()].slice(1) };
    else if (method === 'GET' && suffix.startsWith('/git/commits/')) value = commits.get(suffix.split('/').at(-1));
    else if (method === 'GET' && suffix.startsWith('/git/trees/')) {
      const tree = suffix.split('/').at(-1).split('?')[0], commit = treeCommits.get(tree);
      if (!commit) throw Error('Unknown fixture tree');
      value = { sha: tree, truncated: false, tree: [{ path: 'budget', mode: '040000', type: 'tree', sha: sha1('budget-directory') },
        { path: 'budget/ledger.json', mode: '100644', type: 'blob', sha: blob(bytesAt(commit)) }] };
    } else if (method === 'GET' && (suffix.startsWith('/contents/config/turn14-budget-policy.json?ref=') || suffix.startsWith('/contents/config/turn14-budget-host.json?ref='))) {
      const selected=suffix.includes('turn14-budget-policy.json')?policy:hostConfig,bytes=Buffer.from(JSON.stringify(selected)+'\n');
      value={type:'file',encoding:'base64',sha:blob(bytes),size:bytes.length,content:bytes.toString('base64')};
    } else if (method === 'GET' && suffix.startsWith('/contents/budget/ledger.json?ref=')) {
      const commit = decodeURIComponent(suffix.split('?ref=')[1]), bytes = bytesAt(commit);
      value = { type: 'file', encoding: 'base64', sha: blob(bytes), size: bytes.length, path: 'budget/ledger.json', content: bytes.toString('base64') };
    } else if (method === 'PUT' && suffix === '/contents/budget/ledger.json') {
      if (putBarrier) { const barrier = putBarrier; barrier.arrived++; if (barrier.arrived === barrier.expected) { putBarrier = null; barrier.release(); } await barrier.promise; }
      const body = JSON.parse(options.body), currentBytes = bytesAt(currentCommit);
      if (body.branch !== branch || body.sha !== blob(currentBytes)) return response({ message: 'Synthetic SHA conflict' }, 409);
      const ledger = JSON.parse(Buffer.from(body.content, 'base64').toString('utf8')), commit = addCommit(ledger);
      value = { content: { sha: blob(bytesAt(commit)), path: 'budget/ledger.json' }, commit: { sha: commit, parents: commits.get(commit).parents } }; status = 200;
      if (failure?.mode === 'commit-then-throw') throw Error('Synthetic lost acknowledgement after commit');
    } else throw Error(`Unreviewed fixture route ${method} ${path}`);
    if (!value) throw Error('Fixture response unavailable');
    for (const patch of responsePatches) if (path.includes(patch.path) && (!patch.method || patch.method === method)) value = patch.transform(copy(value), { method, path });
    return response(value, status);
  }
  const fixture = { policy, hostConfig, env, run, initialLedger: copy(initialLedger), requests, waits, fetcher,
    monotonicNow: () => monotonic, sleep: async ms => { waits.push(ms); fixture.advance(ms); },
    advance(ms) { if (!Number.isFinite(ms)) throw Error('Invalid virtual advance'); monotonic += ms; }, jumpUtc(ms) { utcDelta += ms; },
    ledger: () => copy(ledgerValues.get(currentCommit)), commitSha: () => currentCommit,
    counts: () => ({ gets: requests.filter(r => r.method === 'GET').length, puts: requests.filter(r => r.method === 'PUT').length }),
    failNext(mode, { method = 'PUT', path = null } = {}) { failureQueue.push({ mode, method, path }); },
    barrierNextPuts(expected = 2) { let release; const promise = new Promise(resolve => { release = resolve; }); putBarrier = { expected, arrived: 0, promise, release }; },
    patchHeader(name, value) { headerOverrides.set(name.toLowerCase(), value); },
    patchResponse(path, transform, method = null) { responsePatches.push({ path, transform, method }); },
    addPriorRun(value) { priorRuns.set(String(value.id), copy(value)); },
    replaceLedger(value) { return addCommit(value); },
    async createStore(overrides = {}) { return createBudgetLedgerStore({ policy: copy(policy), profile, hostConfig: copy(hostConfig), env: copy(env), fetcher, monotonicNow: fixture.monotonicNow, ...overrides }); },
    async createSession(store, overrides = {}) { return createBudgetSession({ store, monotonicNow: fixture.monotonicNow, sleep: fixture.sleep, ...overrides }); },
    async create(overrides = {}) { const store = await fixture.createStore(overrides); return { store, session: await fixture.createSession(store) }; },
    reseal(value) { const plain = copy(value); delete plain.sha256; return { ...plain, sha256: budgetDigest(plain) }; }
  };
  return fixture;
}
