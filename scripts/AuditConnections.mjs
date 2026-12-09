import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { SITES } from "../src/config/sites.js";
import { requiredEnv } from "../src/lib/env.js";
import { Turn14Client } from "../src/turn14/client.js";
import { initializeCommerceBudgetHost } from "../src/turn14/commerce-budget-host.js";
import { WixCommerceClient } from "../src/wix/commerce.js";
import { auditSiteConnection, connectionAuditExitCode, comparisonSummaryTable } from "../src/sync/connectionAudit.js";
import { planManagedInventory, summarizeInventoryPlans } from "../src/sync/inventoryPlan.js";

// No arguments or write controls. Exact bounded GETs plus Wix read-only query.
if (process.argv.length > 2) throw new Error("Connection audit accepts no arguments");
const report = { schemaVersion: 1, readOnly: true, startedAt: new Date().toISOString(), status: "running", sites: [] };
const inventoryPlans = [];
let inventoryReview = summarizeInventoryPlans(inventoryPlans);
const nextRun = new Date(); nextRun.setUTCHours(4, 17, 0, 0);
if (nextRun.getTime() <= Date.now()) nextRun.setUTCDate(nextRun.getUTCDate() + 1);
report.schedule = { cron: "17 4 * * *", timezone: "UTC", nextNominalRun: nextRun.toISOString(), timing: "GitHub Actions schedules may be delayed; this is not an execution guarantee." };
async function save() {
  await mkdir("reports/connections", { recursive: true });
  await writeFile("reports/connections/Summary.json", `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
  // Only allowlisted aggregate stock-review fields leave memory. Keep the
  // private plan and its quantities/fingerprints out of public artifacts/logs.
  inventoryReview = summarizeInventoryPlans(inventoryPlans);
  await writeFile("reports/connections/InventoryPlan.json.tmp", `${JSON.stringify(inventoryReview, null, 2)}\n`, { mode: 0o600 });
  await rename("reports/connections/InventoryPlan.json.tmp", "reports/connections/InventoryPlan.json");
}
try {
  const budgetSession = await initializeCommerceBudgetHost();
  await save();
  const inventoryPolicy = JSON.parse(await readFile(new URL("../config/InventoryOwnership.json", import.meta.url), "utf8"));
  const clientId = requiredEnv("TURN14_CLIENT_ID"), clientSecret = requiredEnv("TURN14_CLIENT_SECRET"), apiKey = requiredEnv("WIX_API_KEY");
  for (const site of Object.values(SITES)) {
    const supplier = new Turn14Client({ clientId, clientSecret, baseUrl: "https://api.turn14.com", httpRuntime: { budgetSession, timeoutMs: 30000, retries: 1, retryBaseMs: 1500 } });
    const storefront = new WixCommerceClient({ apiKey, siteId: site.siteId, httpRuntime: { timeoutMs: 30000, retries: 1 } });
    const result = await auditSiteConnection({ site, supplier, storefront,
      inspectInventorySample: async sample => {
        inventoryPlans.push(planManagedInventory({ ...sample, policy: inventoryPolicy }));
      }, checkpoint: async value => {
      const index = report.sites.findIndex(entry => entry.site === value.site);
      if (index < 0) report.sites.push(value); else report.sites[index] = value;
      await save();
    } });
    console.log(JSON.stringify(result));
  }
  report.status = report.sites.some(site => site.status === "failed") ? "failed" : "partially working";
  report.completedAt = new Date().toISOString();
  await save();
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = ["## ECI production connection audit", "", `Checked: ${report.completedAt}. Read-only; imported 0, updated 0.`, "",
      "| Store | ECI status | Endpoint access | Last successful endpoint check | Failed requests |", "| --- | --- | --- | --- | --- |"];
    for (const site of report.sites) lines.push(`| ${site.site} | ${site.status} | ${site.monitoring.endpointAccessStatus} | ${site.monitoring.lastSuccessfulEndpointCheckAt ?? "unverified"} | ${site.monitoring.failedRequests} |`);
    lines.push("", comparisonSummaryTable(report.sites), "", "Comparison exceptions describe storefront differences or missing evidence. They do not change the endpoint access result, and this read-only check does not resolve synchronization gaps.");
    lines.push("", "### Bounded inventory ownership review", "", "| Store | Checked | Held | Reviewable | Quantity mismatch / unknown |", "| --- | --- | --- | --- | --- |");
    for (const site of inventoryReview.sites) lines.push(`| ${site.site} | ${site.checked} | ${site.held} | ${site.reviewable} | ${site.quantityMismatch} / ${site.quantityUnknown} |`);
    lines.push("", "InventoryPlan.json records fixed hold reasons. Stock writes remain disabled; this review has no mutation path. Supplier-only ownership, local/shared stock and manual overrides must be resolved before any write implementation is enabled.");
    lines.push("", `Next nominal diagnostic run: ${report.schedule.nextNominalRun}.`, "", "Each sample compares the exact managed product against current supplier data. Vehicle IDs do not establish decoded fitment. See Summary.json for price-reference and availability comparisons, source access results and publication blockers.", "");
    await appendFile(process.env.GITHUB_STEP_SUMMARY, lines.join("\n"));
  }
  process.exitCode = connectionAuditExitCode(report);
} catch (error) {
  report.status = "failed";
  report.failure = { reason: "connection-audit-failed", httpStatus: Number.isInteger(error?.status) ? error.status : null };
  await save().catch(() => {});
  console.error(JSON.stringify(report.failure));
  process.exitCode = 1;
}
