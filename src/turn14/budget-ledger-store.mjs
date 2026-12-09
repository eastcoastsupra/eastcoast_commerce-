import { createHash, randomBytes } from 'node:crypto';
import { budgetDigest, budgetPolicySha256, validateBudgetPolicy, validateBudgetLedger,
  reserveBudgetChunk, recordBudgetOwnerTerminal, verifyBudgetLedgerTransition } from './budget-ledger-core.mjs';
import { createBudgetGitHistory } from './budget-git-history.mjs';
import { createBudgetArtifactRuntime, isBudgetArtifactAck } from './budget-artifact-runtime.mjs';
import {githubRatePause,githubRatePauseEvidence,githubRateObservation,GITHUB_PROVIDER_REST_HEADROOM} from './budget-github-rate.mjs';
import { createBudgetProducerSourceLoader } from './budget-producer-source.mjs';

const stores = new WeakSet();
const denials = new WeakMap(),bootstrapPauses=new WeakMap();
export const budgetBootstrapPauseEvidence=error=>{const value=bootstrapPauses.get(error);return value?structuredClone(value):null;};
const scopes = Object.freeze({ offroad: { repository: 'eastcoastsupra/East-Coast-Offroad', branch: 'eci-turn14-budget-offroad-v1' },
  commerce: { repository: 'eastcoastsupra/eastcoast_commerce-', branch: 'eci-turn14-budget-commerce-v1' } });
const workflows = Object.freeze({ offroad: new Set(['bulk-intake.yml','bulk-drafts.yml','bulk-publication.yml','bulk-refresh.yml',
  'curated-drafts.yml','curated-publication.yml','curated-refresh.yml','brand-index-diagnostic.yml','gorhino-media-diagnostic.yml',
  'inventory-pair-diagnostic.yml','inventory-recovery.yml','legacy-daily-inventory.yml','legacy-eight-facts.yml',
  'legacy-inventory-supplement.yml','live-connection.yml','market-candidates.yml','selected-inventory.yml','supplier-warning-diagnostic.yml']),
  commerce: new Set(['CommerceCatalog.yml','ConnectionAudit.yml','CatalogDiscovery.yml','CommerceRecovery.yml','ImportCanary.yml',
    'ImportMediaCheck.yml','turn14-map-dry-run.yml']) });
const hash = s => typeof s === 'string' && /^[a-f0-9]{64}$/u.test(s);
const sha = s => typeof s === 'string' && /^[a-f0-9]{40}$/u.test(s);
const id = s => typeof s === 'string' && /^[1-9]\d{0,19}$/u.test(s);
const text = s => typeof s === 'string' && s.trim().length > 0 && s.length <= 2000;
const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
export class BudgetAdmissionError extends Error {
  constructor(code, details = {}) { super(code); this.name = 'BudgetAdmissionError'; this.code = code; Object.assign(this, details); }
}
const fail = (code, details) => { throw new BudgetAdmissionError(code, details); };
export const isBudgetLedgerStore = value => stores.has(value);
export function budgetDenialEvidence(error,store) {
  const proof=denials.get(error);return stores.has(store)&&proof?.store===store?structuredClone(proof.evidence):null;
}

export function validateBudgetHostConfig(config, policy, profile) {
  const s = scopes[profile];
  if (!s || config?.schemaVersion !== 1 || config.purpose !== 'repository-turn14-budget-host' || typeof config.enabled !== 'boolean' ||
      config.profile !== profile || config.scopeMode !== 'two-known-repositories-only' || config.externalTraffic !== 'unverified' ||
      config.globalAccountBudgetVerified !== false || config.ledger?.branch !== s.branch || config.ledger.path !== 'budget/ledger.json') fail('BUDGET_HOST_SCOPE_INVALID');
  const mode=config.authorityMode??'protected-branch-preview-only';
  if(!['protected-branch-preview-only','immutable-actions-highwater-v1'].includes(mode))fail('BUDGET_HOST_AUTHORITY_INVALID');
  if (!config.enabled || !policy.enabled) fail('BUDGET_DISABLED');
  const a = config.activation;
  if (!a || a.policySha256 !== budgetPolicySha256(policy) || !hash(a.genesisLedgerSha256) ||
      !hash(a.initialUsageEvidenceSha256) || !hash(a.cutoverEvidenceSha256) || !text(a.reviewedReference) ||
      !Number.isSafeInteger(a.notBeforeMs) || a.notBeforeMs < 0 || profile === 'offroad' && !text(a.legacyRuntimeTransitionReference)) fail('BUDGET_ACTIVATION_PROOF_REQUIRED');
  if(mode==='protected-branch-preview-only'&&!sha(a.genesisCommitSha)||mode==='immutable-actions-highwater-v1'&&!hash(a.initialAnchoredStateSha256))fail('BUDGET_ACTIVATION_PROOF_REQUIRED');
  return structuredClone(config);
}

/** Fixed repository/profile transport. Creation never initializes an empty
 * ledger. Every grant is SHA-CAS committed before an opaque session can use it.
 * GITHUB_TOKEN contents:write is a job permission, never a step permission. */
export async function createBudgetLedgerStore({ policy: inputPolicy, profile, hostConfig, env = process.env,
  fetcher = globalThis.fetch, monotonicNow = () => performance.now(), artifactClientFactory = null, artifactRunCommand } = {}) {
  const policy = freeze(validateBudgetPolicy(inputPolicy)), config = freeze(validateBudgetHostConfig(hostConfig, policy, profile)), scope = scopes[profile];
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_REPOSITORY !== scope.repository || env.GITHUB_REF !== 'refs/heads/main' ||
      env.GITHUB_RUN_ATTEMPT !== '1' || !id(env.GITHUB_RUN_ID) || !sha(env.GITHUB_SHA) || !text(env.GITHUB_TOKEN) ||
      typeof fetcher !== 'function' || typeof monotonicNow !== 'function') fail('BUDGET_HOST_UNVERIFIED');
  const owner = Object.freeze({ runId: env.GITHUB_RUN_ID, headSha: env.GITHUB_SHA, runAttempt: 1, processNonce: randomBytes(16).toString('hex') });
  let anchor = null, lastMonotonic = null, pending = null, stopped = null, gitHistory = null, issuedCapacity = false,apiStarts=0,ledgerWriteAttempted=false,ledgerCasAttempts=0,verifiedCurrentRun=null,verifiedDefinition=null,pendingBudgetAdmission=null,artifactRuntimeMetrics=null,rateFirst=null,rateLast=null,lowestRemaining=null;
  const verifiedCommits = new Map(), immutableResponses=new Map(), MAX_HISTORY_REVISIONS = 1000, MAX_LEDGER_BYTES = 750000;
  const clock = () => { const n = monotonicNow(); if (!Number.isFinite(n) || n < 0 || lastMonotonic !== null && n < lastMonotonic) fail('BUDGET_MONOTONIC_CLOCK_INVALID'); lastMonotonic = n; return n; };
  // A stale projection is continuity evidence only. It is never usable
  // physical-start authority until an authenticated bounded Date re-anchors it.
  const projectClock = (allowStale=false,at=clock()) => {
    if (!anchor) fail('BUDGET_SERVER_CLOCK_REQUIRED');
    const elapsed = Math.ceil(at - anchor.monotonic);
    if (!Number.isSafeInteger(elapsed) || elapsed < 0) fail('BUDGET_MONOTONIC_CLOCK_INVALID');
    if (!allowStale && elapsed > policy.maxGrantDurationMs) fail('BUDGET_CLOCK_ANCHOR_EXPIRED');
    const earliestMs=anchor.interval.earliestMs+elapsed,latestMs=anchor.interval.latestMs+elapsed;
    if(!Number.isSafeInteger(earliestMs)||!Number.isSafeInteger(latestMs))fail('BUDGET_GITHUB_CLOCK_UNVERIFIED');
    return {earliestMs,latestMs};
  };
  const nowInterval = () => projectClock(false);
  const githubUsage=()=>{const a=artifactRuntimeMetrics?.()??{archiveDownloads:0,sdkUploadInvocations:0};return structuredClone({metadataRestStarts:apiStarts,archiveDownloads:a.archiveDownloads,githubRestStarts:apiStarts+a.archiveDownloads,ledgerCasAttempts,sdkUploadInvocations:a.sdkUploadInvocations,rateFirst,rateLast,lowestRemaining});};
  function bootstrapPauseContext(error){
    const rateProof=githubRatePauseEvidence(error);if(!rateProof)return;
    const prefix=`${scope.repository}/.github/workflows/`,ref=env.GITHUB_WORKFLOW_REF;
    const name=typeof ref==='string'&&ref.startsWith(prefix)&&ref.endsWith('@refs/heads/main')?ref.slice(prefix.length,-'@refs/heads/main'.length):null;
    const workflowPath=verifiedCurrentRun?.path??(workflows[profile].has(name)?`.github/workflows/${name}`:null),workflowName=verifiedDefinition?.name??env.GITHUB_WORKFLOW;
    if(!workflowPath||!text(workflowName))return;
    bootstrapPauses.set(error,freeze({schemaVersion:1,policy,config,owner,noPriorGrantedCapacity:!issuedCapacity,ledgerMutationMayHaveOccurred:ledgerWriteAttempted,budgetLedgerReconciliationRequired:ledgerWriteAttempted||pendingBudgetAdmission!==null,budgetAdmission:pendingBudgetAdmission,
      githubUsage:githubUsage(),provenance:{repository:scope.repository,ref:'refs/heads/main',workflowPath,workflowName,runId:owner.runId,runAttempt:1,headSha:owner.headSha},rateProof}));
  }
  async function api(path, method = 'GET', body) {
    if (!path.startsWith(`/repos/${scope.repository}/`) || /[\r\n#]/u.test(path)) fail('BUDGET_GITHUB_ROUTE_REJECTED');
    // Only exact commit-addressed Git/Contents responses are immutable. Never
    // cache main policy, branch CAS state, run status, Jobs or artifact lists.
    const immutable=method==='GET'&&(new RegExp(`^/repos/${scope.repository}/contents/[^?]+\\?ref=[a-f0-9]{40}$`,'u').test(path)||
      new RegExp(`^/repos/${scope.repository}/git/(?:commits/[a-f0-9]{40}|trees/[a-f0-9]{40}\\?recursive=1)$`,'u').test(path));
    if(immutable&&immutableResponses.has(path))return structuredClone(immutableResponses.get(path));
    const started = clock(); let response;apiStarts++;if(method==='PUT'){ledgerWriteAttempted=true;ledgerCasAttempts++;}
    try { response = await fetcher(`https://api.github.com${path}`, { method, headers: { authorization: `Bearer ${env.GITHUB_TOKEN}`,
      accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), redirect: 'error', signal: AbortSignal.timeout(30000) }); }
    catch { fail(method === 'PUT' ? 'BUDGET_CAS_RESPONSE_UNKNOWN' : 'BUDGET_GITHUB_UNAVAILABLE'); }
    const ended = clock(), duration = Math.ceil(ended - started), date = Date.parse(response.headers?.get?.('date'));
    if (!Number.isFinite(date) || duration > policy.maxClockIntervalMs - 2000 || Number(response.headers?.get?.('age') ?? 0) !== 0) fail('BUDGET_GITHUB_CLOCK_UNVERIFIED');
    const observed = { earliestMs: date - 1000, latestMs: date + 1000 + duration };
    if (observed.earliestMs < 0 || observed.latestMs - observed.earliestMs > policy.maxClockIntervalMs) fail('BUDGET_GITHUB_CLOCK_UNVERIFIED');
    if (anchor) { const before = projectClock(true,ended);
      if (observed.latestMs < before.earliestMs || observed.earliestMs > before.latestMs + policy.clockSafetyMs) fail('BUDGET_GITHUB_CLOCK_DISCONTINUITY');
      observed.earliestMs = Math.max(observed.earliestMs, before.earliestMs);
      observed.latestMs = Math.max(observed.latestMs, before.latestMs);
    }
    anchor = { monotonic: ended, interval: observed };
    rateLast=githubRateObservation(response,observed);rateFirst??=rateLast;if(rateLast.remaining!==null)lowestRemaining=lowestRemaining===null?rateLast.remaining:Math.min(lowestRemaining,rateLast.remaining);
    const quotaPause=githubRatePause(response,{method,path,serverClock:observed,clockSafetyMs:policy.clockSafetyMs,reserveRemaining:apiStarts===1?GITHUB_PROVIDER_REST_HEADROOM:0});
    if(quotaPause){bootstrapPauseContext(quotaPause);await response.body?.cancel?.().catch(()=>{});throw quotaPause;}
    let value; try { value = await response.json(); } catch { fail(method === 'PUT' ? 'BUDGET_CAS_RESPONSE_UNKNOWN' : 'BUDGET_GITHUB_JSON_INVALID'); }
    if (!response.ok) fail(response.status === 409 || response.status === 422 ? 'BUDGET_CAS_CONFLICT' : 'BUDGET_GITHUB_REJECTED', { status: response.status });
    if(immutable)immutableResponses.set(path,structuredClone(value));return value;
  }
  async function runMetadata(runId = owner.runId) {
    const r = await api(`/repos/${scope.repository}/actions/runs/${runId}`);
    if (String(r.id) !== runId || r.repository?.full_name !== scope.repository || r.head_branch !== 'main' || r.run_attempt !== 1 ||
        !['workflow_dispatch','schedule','push'].includes(r.event) || !sha(r.head_sha) || !Number.isSafeInteger(r.workflow_id) ||
        !workflows[profile].has(r.path?.replace(/^\.github\/workflows\//u,''))) fail('BUDGET_RUN_METADATA_UNVERIFIED');
    if(runId===owner.runId)verifiedCurrentRun=r;return r;
  }
  async function refreshClock(){
    const current=await runMetadata();
    if(current.status!=='in_progress'||current.conclusion!==null||current.head_sha!==owner.headSha)fail('BUDGET_RUN_NOT_ACTIVE');
    return nowInterval();
  }
  const run = await runMetadata();
  if (run.status !== 'in_progress' || run.conclusion !== null || run.head_sha !== owner.headSha) fail('BUDGET_RUN_METADATA_UNVERIFIED');
  const definition = await api(`/repos/${scope.repository}/actions/workflows/${run.path.split('/').at(-1)}`);
  if (definition.id !== run.workflow_id || definition.path !== run.path || definition.name !== env.GITHUB_WORKFLOW || definition.state !== 'active') fail('BUDGET_WORKFLOW_UNVERIFIED');
  verifiedDefinition=definition;
  async function sourceConfig(name, ref) {
    const file = await api(`/repos/${scope.repository}/contents/config/${name}.json?ref=${ref}`);
    if (file.type !== 'file' || file.encoding !== 'base64' || !sha(file.sha) || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > 100000 || typeof file.content !== 'string') fail('BUDGET_SOURCE_CONFIG_UNVERIFIED');
    try {
      const encoded=file.content.replace(/\s/gu,''),bytes=Buffer.from(encoded,'base64');
      if(bytes.toString('base64')!==encoded||bytes.length!==file.size||createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')!==file.sha)fail('BUDGET_SOURCE_CONFIG_UNVERIFIED');
      return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    } catch { fail('BUDGET_SOURCE_CONFIG_UNVERIFIED'); }
  }
  const committedPolicy=await sourceConfig('turn14-budget-policy',owner.headSha),committedHost=await sourceConfig('turn14-budget-host',owner.headSha);
  if(budgetDigest(committedPolicy)!==budgetDigest(policy)||budgetDigest(committedHost)!==budgetDigest(config))fail('BUDGET_SOURCE_CONFIG_UNVERIFIED');
  const requestClass = profile === 'offroad' && run.path === '.github/workflows/bulk-intake.yml' ? 'discovery' : 'normal';
  if(config.authorityMode==='immutable-actions-highwater-v1') {
    const artifactRuntime=await createBudgetArtifactRuntime({env,repository:scope.repository,profile,policy,hostConfig:config,fetcher,
      artifactClientFactory,githubGet:path=>api(path),...(artifactRunCommand?{runCommand:artifactRunCommand}:{})});
    artifactRuntimeMetrics=artifactRuntime.metrics;
    const loadProducerHeader=createBudgetProducerSourceLoader({profile,repository:scope.repository,api});
    const verifyCurrentPolicy=async()=>({policyFile:await api(`/repos/${scope.repository}/contents/config/turn14-budget-policy.json?ref=main`),
      hostFile:await api(`/repos/${scope.repository}/contents/config/turn14-budget-host.json?ref=main`)});
    const {createAnchoredBudgetStoreImplementation}=await import('./budget-actions-store.mjs');
    const impl=await createAnchoredBudgetStoreImplementation({policy,profile,config,scope,owner,run,definition,api,clock:{nowInterval},
      artifactRuntime,loadProducerHeader,verifyCurrentPolicy,requestClass,onBudgetIntent:value=>{pendingBudgetAdmission=freeze(structuredClone(value));},fail});
    let issued=false,stoppedError=null;
    const store=Object.freeze({...impl,owner,policy,profile,requestClass,config,nowInterval,refreshClock,githubUsage,
      provenance:freeze({repository:scope.repository,ref:'refs/heads/main',workflowPath:run.path,workflowName:definition.name,
        runId:owner.runId,runAttempt:1,headSha:owner.headSha}),
      async reserve(maxStarts) {
        if(stoppedError)throw stoppedError;
        try {
          const result=await impl.reserve(maxStarts),row=result?.reservation;
          if(!isBudgetArtifactAck(result?.grantAck)||budgetDigest(row?.owner)!==budgetDigest(owner)||row.maxStarts!==maxStarts||
            !hash(result.ledgerSha256)||!hash(result.anchoredStateSha256))fail('BUDGET_ACTIONS_GRANT_ACK_REQUIRED');
          issued=true;issuedCapacity=true;return freeze(structuredClone({...result,grantAck:undefined}));
        }catch(error){
          stoppedError=error instanceof BudgetAdmissionError?error:new BudgetAdmissionError(error.code||'BUDGET_ADMISSION_STOPPED',
            Object.fromEntries(['window','used','limit','fullLimit','requestClass','retryNotBeforeMs'].filter(k=>['string','number'].includes(typeof error[k])).map(k=>[k,error[k]])));
          if(bootstrapPauses.has(error))bootstrapPauses.set(stoppedError,bootstrapPauses.get(error));
          denials.set(stoppedError,{store,evidence:{requestedStarts:maxStarts,noPriorGrantedCapacity:!issued,code:stoppedError.code}});throw stoppedError;
        }
      }
    });
    stores.add(store);return store;
  }
  const protection = await api(`/repos/${scope.repository}/branches/${scope.branch}/protection`);
  if (protection.allow_force_pushes?.enabled !== false || protection.allow_deletions?.enabled !== false ||
      protection.enforce_admins?.enabled !== true || protection.required_linear_history?.enabled !== true) fail('BUDGET_BRANCH_PROTECTION_REQUIRED');
  async function fileAt(commitSha) {
    const file = await api(`/repos/${scope.repository}/contents/${config.ledger.path}?ref=${commitSha}`);
    if (file.type !== 'file' || file.encoding !== 'base64' || !sha(file.sha) || !Number.isSafeInteger(file.size) || file.size < 1 || file.size > MAX_LEDGER_BYTES || typeof file.content !== 'string') fail('BUDGET_LEDGER_FILE_UNVERIFIED');
    let bytes, ledger;
    try { const encoded = file.content.replace(/\s/gu,''); bytes = Buffer.from(encoded,'base64');
      if (bytes.toString('base64') !== encoded) fail('BUDGET_LEDGER_FILE_UNVERIFIED');
      ledger = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)); } catch { fail('BUDGET_LEDGER_JSON_INVALID'); }
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    if (bytes.length !== file.size || blob !== file.sha) fail('BUDGET_LEDGER_FILE_UNVERIFIED');
    ledger = validateBudgetLedger(ledger, policy, { profile, expectedGenesisSha256: config.activation.genesisLedgerSha256 });
    if (ledger.seed.sourceSha256 !== config.activation.initialUsageEvidenceSha256) fail('BUDGET_INITIAL_LIABILITY_UNVERIFIED');
    return { ledger, fileSha: file.sha, commitSha };
  }
  async function verifyCommitChain(value) {
    if (verifiedCommits.size === 0 && fetcher === globalThis.fetch) {
      gitHistory ??= await createBudgetGitHistory({repository:scope.repository,branch:scope.branch,githubToken:env.GITHUB_TOKEN,policy,profile});
      const values=await gitHistory.verify({commitSha:value.commitSha,genesisCommitSha:config.activation.genesisCommitSha,
        genesisLedgerSha256:config.activation.genesisLedgerSha256,expectedCurrent:value});
      for(const verified of values)verifiedCommits.set(verified.commitSha,freeze(verified));
      if(!verifiedCommits.has(value.commitSha))fail('BUDGET_GIT_HEAD_MISMATCH');
      return;
    }
    const pendingLinks = []; let current = value;
    for (let depth = 0; !verifiedCommits.has(current.commitSha); depth++) {
      if (depth > MAX_HISTORY_REVISIONS) fail('BUDGET_HISTORY_REVIEW_REQUIRED');
      const commit = await api(`/repos/${scope.repository}/git/commits/${current.commitSha}`);
      if (commit.sha !== current.commitSha || !Array.isArray(commit.parents) || !sha(commit.tree?.sha)) fail('BUDGET_LEDGER_COMMIT_UNVERIFIED');
      const tree = await api(`/repos/${scope.repository}/git/trees/${commit.tree.sha}?recursive=1`);
      if (tree.truncated !== false || !Array.isArray(tree.tree) || tree.tree.length !== 2 ||
          tree.tree.filter(n=>n.path === 'budget' && n.type === 'tree').length !== 1 ||
          tree.tree.filter(n=>n.path === config.ledger.path && n.type === 'blob' && n.sha === current.fileSha).length !== 1) fail('BUDGET_ORPHAN_LEDGER_TREE_REQUIRED');
      if (current.commitSha === config.activation.genesisCommitSha) {
        if (commit.parents.length !== 0 || current.ledger.sequence !== 0) fail('BUDGET_GENESIS_COMMIT_UNVERIFIED');
        verifiedCommits.set(current.commitSha,current); break;
      }
      if (commit.parents.length !== 1 || !sha(commit.parents[0]?.sha)) fail('BUDGET_LEDGER_LINEAR_HISTORY_REQUIRED');
      const parent = verifiedCommits.get(commit.parents[0].sha) ?? await fileAt(commit.parents[0].sha);
      verifyBudgetLedgerTransition(parent.ledger,current.ledger,policy);
      pendingLinks.push(current); current = parent;
    }
    for (const link of pendingLinks.reverse()) verifiedCommits.set(link.commitSha,link);
  }
  async function read() {
    const ref = await api(`/repos/${scope.repository}/git/ref/heads/${scope.branch}`);
    if (!sha(ref.object?.sha)) fail('BUDGET_LEDGER_REF_UNVERIFIED');
    const comparison = await api(`/repos/${scope.repository}/compare/${config.activation.genesisCommitSha}...${ref.object.sha}?per_page=1`);
    if (!['ahead','identical'].includes(comparison.status) || comparison.merge_base_commit?.sha !== config.activation.genesisCommitSha) fail('BUDGET_LEDGER_ANCESTRY_UNVERIFIED');
    const current = verifiedCommits.get(ref.object.sha) ?? await fileAt(ref.object.sha);
    if (Number.isSafeInteger(comparison.total_commits) && comparison.total_commits !== current.ledger.sequence) fail('BUDGET_LEDGER_REVISION_COUNT_MISMATCH');
    await verifyCommitChain(current);
    if (nowInterval().earliestMs < config.activation.notBeforeMs) fail('BUDGET_INITIAL_LIABILITY_UNVERIFIED');
    return current;
  }
  async function put(previous, ledger) {
    if (Buffer.byteLength(JSON.stringify(ledger)+'\n') > MAX_LEDGER_BYTES) fail('BUDGET_LEDGER_REVIEW_REQUIRED');
    return api(`/repos/${scope.repository}/contents/${config.ledger.path}`, 'PUT', { branch: scope.branch, sha: previous.fileSha,
      message: `Reserve known ${profile} supplier capacity revision ${ledger.sequence}`, content: Buffer.from(JSON.stringify(ledger)+'\n').toString('base64') });
  }
  async function closeFinishedOwner(value) {
    const active = value.ledger.activeOwner;
    if (!active || budgetDigest(active.owner) === budgetDigest(owner)) return value;
    const prior = await runMetadata(active.owner.runId);
    if (prior.head_sha !== active.owner.headSha || prior.status !== 'completed' || !['success','failure','cancelled','timed_out'].includes(prior.conclusion)) return value;
    const completedAtMs = Date.parse(prior.updated_at);
    if (!Number.isSafeInteger(completedAtMs) || completedAtMs > nowInterval().earliestMs - policy.clockSafetyMs) return value;
    const ledger = recordBudgetOwnerTerminal(value.ledger, policy, { owner: active.owner, serverTime: nowInterval(), receipt: {
      repository: scope.repository, runId: active.owner.runId, runAttempt: 1, headSha: prior.head_sha, completedAtMs,
      conclusion: prior.conclusion, proofSha256: budgetDigest(prior) } });
    await put(value, ledger); return read();
  }
  const initial = await read();
  let serialized = Promise.resolve();
  const store = Object.freeze({ owner, policy, profile, requestClass, config, nowInterval, refreshClock, githubUsage,
    provenance: freeze({ repository: scope.repository, ref: 'refs/heads/main', workflowPath: run.path,
      workflowName: definition.name, runId: owner.runId, runAttempt: 1, headSha: owner.headSha }),
    async reserve(maxStarts) {
      const task = serialized.then(async () => {
        if (stopped) throw stopped;
        const currentRun = await runMetadata();
        if (currentRun.status !== 'in_progress' || currentRun.head_sha !== owner.headSha) fail('BUDGET_RUN_NOT_ACTIVE');
        const currentPolicy=validateBudgetPolicy(await sourceConfig('turn14-budget-policy','main'));
        const currentHost=validateBudgetHostConfig(await sourceConfig('turn14-budget-host','main'),currentPolicy,profile);
        if(!currentPolicy.enabled||!currentHost.enabled||budgetPolicySha256(currentPolicy)!==budgetPolicySha256(policy)||
          budgetDigest(currentHost.activation)!==budgetDigest(config.activation))fail('BUDGET_CURRENT_POLICY_CHANGED');
        let previous = await read();
        previous = await closeFinishedOwner(previous);
        const observed = nowInterval(), notBeforeMs = observed.latestMs + policy.clockSafetyMs;
        const chunkId = `r${owner.runId}-${owner.processNonce}-${previous.ledger.sequence+1}`;
        const options = { owner, chunkId, requestClass, maxStarts, notBeforeMs, notAfterMs: notBeforeMs + policy.maxGrantDurationMs, serverTime: observed };
        const reduction = reserveBudgetChunk(previous.ledger, policy, options);
        pending = { previous, reduction, options };
        try { await put(previous, reduction.ledger); }
        catch (error) {
          // A lost response may be reconciled by an exact committed chunk.
          // Absence is not proof the outstanding PUT failed; never replay it.
          if (!['BUDGET_CAS_RESPONSE_UNKNOWN','BUDGET_CAS_CONFLICT'].includes(error.code)) throw error;
          const actual = await read(), match = actual.ledger.reservations.find(r => r.chunkId === chunkId);
          if (!match || budgetDigest(match) !== budgetDigest(reduction.reservation)) fail(error.code === 'BUDGET_CAS_CONFLICT' ? 'BUDGET_CAS_CONFLICT' : 'BUDGET_CAS_RECONCILIATION_REQUIRED');
          pending = null; issuedCapacity=true; return freeze({ reservation: structuredClone(match), ledgerSha256: actual.ledger.sha256, reconciledResponse: true });
        }
        const actual = await read(), match = actual.ledger.reservations.find(r => r.chunkId === chunkId);
        if (!match || budgetDigest(match) !== budgetDigest(reduction.reservation) || actual.ledger.sequence < reduction.ledger.sequence) fail('BUDGET_CAS_RECONCILIATION_REQUIRED');
        pending = null; issuedCapacity=true; return freeze({ reservation: structuredClone(match), ledgerSha256: actual.ledger.sha256, reconciledResponse: false });
      }).catch(error => { stopped = error instanceof BudgetAdmissionError ? error : new BudgetAdmissionError(error.code || 'BUDGET_ADMISSION_STOPPED',
        Object.fromEntries(['window','used','limit','fullLimit','requestClass','retryNotBeforeMs'].filter(k=>['string','number'].includes(typeof error[k])).map(k=>[k,error[k]])));
        if(bootstrapPauses.has(error))bootstrapPauses.set(stopped,bootstrapPauses.get(error));
        denials.set(stopped,{store,evidence:{requestedStarts:maxStarts,noPriorGrantedCapacity:!issuedCapacity,code:stopped.code}});throw stopped; });
      serialized = task.catch(()=>{}); return task;
    },
    async finish() { // No unverified app-done flag releases a live owner or refunds capacity.
      return { scopeMode: config.scopeMode, globalAccountBudgetVerified: false, owner, pendingChunkId: pending?.options.chunkId ?? null, chargesRefunded: 0,
        release: 'requires-independent-completed-run-metadata-or-lease-expiry' };
    },
    initialLedgerSha256: initial.ledger.sha256 });
  stores.add(store); return store;
}
