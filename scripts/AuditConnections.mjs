import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { SITES } from "../src/config/sites.js";
import { requiredEnv } from "../src/lib/env.js";
import { Turn14Client } from "../src/turn14/client.js";
import { WixCommerceClient } from "../src/wix/commerce.js";
import { auditSiteConnection, connectionAuditExitCode, comparisonSummaryTable } from "../src/sync/connectionAudit.js";

// No arguments or write controls. Exact bounded GETs plus Wix read-only query.
if (process.argv.length > 2) throw new Error("Connection audit accepts no arguments");
const report = { schemaVersion: 1, readOnly: true, startedAt: new Date().toISOString(), status: "running", sites: [] };
const nextRun = new Date(); nextRun.setUTCHours(4, 17, 0, 0);
if (nextRun.getTime() <= Date.now()) nextRun.setUTCDate(nextRun.getUTCDate() + 1);
report.schedule = { cron: "17 4 * * *", timezone: "UTC", nextNominalRun: nextRun.toISOString(), timing: "GitHub Actions schedules may be delayed; this is not an execution guarantee." };
async function save() {
  await mkdir("reports/connections", { recursive: true });
  await writeFile("reports/connections/Summary.json", `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
}
try {
  await save();
  const clientId = requiredEnv("TURN14_CLIENT_ID"), clientSecret = requiredEnv("TURN14_CLIENT_SECRET"), apiKey = requiredEnv("WIX_API_KEY");
  for (const site of Object.values(SITES)) {
    const supplier = new Turn14Client({ clientId, clientSecret, baseUrl: "https://api.turn14.com", httpRuntime: { timeoutMs: 30000, retries: 1, retryBaseMs: 1500 } });
    const storefront = new WixCommerceClient({ apiKey, siteId: site.siteId, httpRuntime: { timeoutMs: 30000, retries: 1 } });
    const result = await auditSiteConnection({ site, supplier, storefront, checkpoint: async value => {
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
