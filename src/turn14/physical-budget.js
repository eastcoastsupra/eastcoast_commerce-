import { assertBudgetSession } from './budget-session.mjs';
import { BudgetAdmissionError } from './budget-ledger-store.mjs';

const admissionStops = new WeakSet(), stoppedSessions = new WeakMap();
export const isCommerceBudgetAdmissionStop = error => typeof error === 'object' && error !== null && admissionStops.has(error);
function stop(session, original) {
  const error = Object.assign(new Error('COMMERCE_BUDGET_ADMISSION_STOP'), { code: 'COMMERCE_BUDGET_ADMISSION_STOP' });
  error.budgetCode = original instanceof BudgetAdmissionError && /^[A-Z][A-Z0-9_]{1,99}$/u.test(original.code ?? '') ? original.code : 'BUDGET_ADMISSION_UNVERIFIED';
  if (Number.isSafeInteger(original?.retryNotBeforeMs) && original.retryNotBeforeMs >= 0) error.retryNotBeforeMs = original.retryNotBeforeMs;
  if (['hour','day'].includes(original?.window)) error.window = original.window;
  admissionStops.add(error); stoppedSessions.set(session, error); return error;
}
const invalid = () => { throw Object.assign(new Error('COMMERCE_BUDGET_SESSION_INVALID'), { code: 'COMMERCE_BUDGET_SESSION_INVALID' }); };
export const validatePhysicalBudgetSession = session => assertBudgetSession(session);

/** Prepare durable allowance before waiting for a lane. Once the lane starts,
 * consume synchronously and invoke fetch without an intervening await. */
export async function startSupplierPhysicalAttempt({ lane, budgetSession = null }, request, start) {
  validatePhysicalBudgetSession(budgetSession);
  if (typeof lane?.wait !== 'function' || typeof lane?.tryStart !== 'function' || typeof start !== 'function') invalid();
  while (true) {
    if (budgetSession !== null) {
      if (stoppedSessions.has(budgetSession)) throw stoppedSessions.get(budgetSession);
      try { await budgetSession.prepareAttempt(request); } catch (error) { throw stop(budgetSession, error); }
    }
    await lane.wait();
    if (!lane.tryStart()) continue;
    if (budgetSession !== null) {
      if (stoppedSessions.has(budgetSession)) throw stoppedSessions.get(budgetSession);
      try { budgetSession.consumeNow(request); } catch (error) {
        // Another concurrent waiter may have consumed the prepared chunk.
        // This exact private error happens before increment/fetch; re-enter
        // admission, never retry a physical request or refund a reservation.
        if (error instanceof BudgetAdmissionError && error.code === 'BUDGET_SYNC_ADMISSION_UNAVAILABLE') continue;
        throw stop(budgetSession, error);
      }
    }
    return start();
  }
}
