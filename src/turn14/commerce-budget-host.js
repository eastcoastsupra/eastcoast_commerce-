import { appendFile, mkdir, open } from 'node:fs/promises';
import { readFile } from 'node:fs/promises';
import { validateBudgetPolicy } from './budget-ledger-core.mjs';
import { createBudgetLedgerStore, budgetDenialEvidence } from './budget-ledger-store.mjs';
import { createBudgetSession } from './budget-session.mjs';
import { persistBudgetInitializerPause } from './budget-initializer-pause.mjs';

const error = code => Object.assign(new Error(code), { code });
export function reviewCommerceBudgetHost({ policy, hostConfig }) {
  validateBudgetPolicy(policy);
  if (hostConfig?.schemaVersion !== 1 || hostConfig.purpose !== 'repository-turn14-budget-host' ||
      typeof hostConfig.enabled !== 'boolean' || hostConfig.profile !== 'commerce' ||
      hostConfig.ledger?.branch !== 'eci-turn14-budget-commerce-v1' || hostConfig.ledger.path !== 'budget/ledger.json' ||
      hostConfig.scopeMode !== 'two-known-repositories-only' || hostConfig.externalTraffic !== 'unverified' ||
      hostConfig.globalAccountBudgetVerified !== false || hostConfig.enabled !== policy.enabled) throw error('COMMERCE_BUDGET_HOST_INVALID');
  return { enabled: hostConfig.enabled, profile: 'commerce', budgetEnforced: false,
    admission: hostConfig.enabled ? 'requires-authenticated-store-and-session' : 'unchanged-unbudgeted-host' };
}

const initialDenials = new WeakMap();
export const commerceInitialBudgetDefer = error => initialDenials.has(error) ? structuredClone(initialDenials.get(error)) : null;
export async function createCommerceBudgetSession(options) {
  try { return await createBudgetSession(options); } catch (error) {
    const proof = budgetDenialEvidence(error, options?.store);
    if (proof?.noPriorGrantedCapacity === true && error.code === "BUDGET_ROLLING_CAP_EXHAUSTED" &&
        ["hour", "day"].includes(error.window) && Number.isSafeInteger(error.retryNotBeforeMs) && error.retryNotBeforeMs >= 0) {
      initialDenials.set(error, { code: error.code, window: error.window, retryNotBeforeMs: error.retryNotBeforeMs });
    }
    throw error;
  }
}
let initialization;
/** Preserve the original private admission error after its immutable forensic
 * witness is durable. A failed persistence holds instead of claiming zero. */
export async function stopCommerceBudgetInitialization(error, { fileSystem } = {}) {
  await persistBudgetInitializerPause(error, { profile: 'commerce', repository: 'eastcoastsupra/eastcoast_commerce-' },
    fileSystem === undefined ? {} : { fileSystem });
  throw error;
}
/** One process-wide host for both Wix sites and all direct probes. An enabled
 * source config still needs the real store's raw run/genesis/cutover admission;
 * this function mints no session from a caller-ready flag. */
export function initializeCommerceBudgetHost() {
  initialization ??= (async () => {
    const [policy, hostConfig] = await Promise.all(['policy', 'host'].map(async kind =>
      JSON.parse(await readFile(new URL(`../../config/turn14-budget-${kind}.json`, import.meta.url), 'utf8'))));
    const reviewed = reviewCommerceBudgetHost({ policy, hostConfig });
    if (!reviewed.enabled) return null;
    const store = await createBudgetLedgerStore({ policy, profile: 'commerce', hostConfig, env: process.env });
    const directory = new URL('../../reports/budget/', import.meta.url);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const file = new URL(`${store.owner.runId}-${store.owner.processNonce}.jsonl`, directory);
    let writes = Promise.resolve();
    const privateValues = ['TURN14_CLIENT_ID', 'TURN14_CLIENT_SECRET', 'WIX_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN']
      .map(name => process.env[name]).filter(Boolean);
    const record = value => {
      const text = JSON.stringify(value);
      if (privateValues.some(secret => text.includes(secret))) throw error('COMMERCE_BUDGET_PRIVATE_VALUE_REJECTED');
      writes = writes.then(async () => {
        await appendFile(file, `${text}\n`, { mode: 0o600 });
        const handle = await open(file, 'r+'); try { await handle.sync(); } finally { await handle.close(); }
      });
      return writes;
    };
    return createCommerceBudgetSession({ store, owner: store.owner, maxStartsPerChunk: 200, record });
  })().catch(error => stopCommerceBudgetInitialization(error));
  return initialization;
}
