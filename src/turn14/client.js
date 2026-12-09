import { requestJson } from "../lib/http.js";
import { supplierRequestLane } from "./request-lane.js";
import { startSupplierPhysicalAttempt, validatePhysicalBudgetSession } from "./physical-budget.js";

export class Turn14Client {
  constructor({ clientId, clientSecret, baseUrl, httpRuntime }) {
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.baseUrl = baseUrl.replace(/\/$/u, "");
    const fetcher = httpRuntime?.fetcher ?? globalThis.fetch;
    const lane = fetcher === globalThis.fetch ? supplierRequestLane : httpRuntime?.requestLane ?? supplierRequestLane;
    const budgetSession = validatePhysicalBudgetSession(httpRuntime?.budgetSession ?? null);
    this.httpRuntime = { ...httpRuntime,
      startAttempt: (start, request) => startSupplierPhysicalAttempt({ lane, budgetSession }, request, start),
      // Redirects would issue unpaced hidden HTTP requests.
      fetcher: (url, options) => fetcher(url, { ...options, redirect: "error" })
    };
    this.accessToken = null;
    this.tokenExpiresAt = 0;
    this.tokenRefreshAt = 0;
    this.tokenRequest = null;
  }

  async getAccessToken() {
    const now = (this.httpRuntime.now ?? Date.now)();
    if (this.accessToken && now < this.tokenRefreshAt) return this.accessToken;
    if (this.tokenRequest) return this.tokenRequest;
    // Concurrent readers share one renewal. A failed renewal can be retried by
    // a later caller; no rejected promise or credential response is retained.
    this.tokenRequest = (async () => {
      const response = await requestJson(`${this.baseUrl}/v1/token`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ grant_type: "client_credentials", client_id: this.clientId, client_secret: this.clientSecret })
      }, this.httpRuntime);
      const seconds = response?.expires_in;
      const numeric = typeof seconds === "number" || typeof seconds === "string" && /^\d+(?:\.\d+)?$/u.test(seconds);
      const lifetime = numeric ? Number(seconds) * 1000 : NaN;
      if (typeof response?.access_token !== "string" || !response.access_token.trim() ||
          !Number.isFinite(lifetime) || lifetime <= 0 || !Number.isSafeInteger(Math.ceil(now + lifetime))) {
        throw new Error("Turn 14 token response has an invalid token or expiry.");
      }
      this.accessToken = response.access_token;
      this.tokenExpiresAt = now + lifetime;
      this.tokenRefreshAt = this.tokenExpiresAt - Math.min(60000, lifetime / 10);
      return this.accessToken;
    })();
    try { return await this.tokenRequest; }
    finally { this.tokenRequest = null; }
  }

  async get(path) {
    const read = token => requestJson(`${this.baseUrl}${path}`, {
      method: "GET", headers: { authorization: `Bearer ${token}`, accept: "application/json" }
    }, this.httpRuntime);
    const token = await this.getAccessToken();
    try { return await read(token); }
    catch (error) {
      if (error?.status !== 401) throw error;
      // A late 401 for an older token must not invalidate a newer renewal.
      if (this.accessToken === token) {
        this.accessToken = null;
        this.tokenExpiresAt = 0;
        this.tokenRefreshAt = 0;
      }
      // Only one renewal/replay per GET. 403 is a permission problem, and a
      // second 401 propagates. All physical starts still use the shared lane.
      return read(await this.getAccessToken());
    }
  }
}
