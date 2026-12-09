function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function shouldRetry(status) {
  return status === 408 || status === 429 || status >= 500;
}

// Missing headers are not zero seconds. HTTP-date is also a valid Retry-After.
// Do not cap a supplier cooldown: a local backoff cap must never shorten it.
function retryDelay(header, attempt, { now, random, retryBaseMs }) {
  if (typeof header === "string" && header.trim()) {
    const value = header.trim();
    if (/^\d+(?:\.\d+)?$/u.test(value)) {
      const milliseconds = Number(value) * 1000;
      if (Number.isSafeInteger(Math.ceil(milliseconds))) return Math.ceil(milliseconds);
      throw new Error("Retry-After exceeds the supported waiting range.");
    }
    if (/^[A-Za-z]{3},\s/u.test(value)) {
      const at = Date.parse(value);
      if (Number.isFinite(at)) return Math.max(0, at - now());
    }
  }
  const base = Math.min(30000, retryBaseMs * 2 ** attempt);
  return Math.min(30000, Math.ceil(base * (1 + random() * 0.25)));
}

async function readResponseBody(response) {
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) return response.json();
  const text = await response.text();
  return text ? { message: text } : null;
}

export class HttpError extends Error {
  constructor(message, { status, url, body }) {
    super(message);
    this.name = "HttpError";
    this.status = status;
    this.url = url;
    this.body = body;
  }
}

export async function requestJson(url, options = {}, runtime = {}) {
  const timeoutMs = runtime.timeoutMs ?? 30000;
  const retries = runtime.retries ?? 3;
  const retryBaseMs = runtime.retryBaseMs ?? 750;
  const now = runtime.now ?? Date.now;
  const random = runtime.random ?? Math.random;
  const pause = runtime.sleep ?? sleep;
  // Node timers overflow at 2^31 milliseconds. Chunk long supplier cooldowns.
  const wait = async (milliseconds) => {
    let remaining = milliseconds;
    while (remaining > 0) {
      const chunk = Math.min(remaining, 2147483647);
      await pause(chunk);
      remaining -= chunk;
    }
  };

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let timeout;
    let delay;
    try {
      const start = () => {
        const controller = new AbortController();
        timeout = setTimeout(() => controller.abort(), timeoutMs);
        return (runtime.fetcher ?? globalThis.fetch)(url, { ...options, signal: controller.signal });
      };
      // Admission waits consume neither the HTTP timeout nor a retry attempt.
      const response = await (runtime.startAttempt ? runtime.startAttempt(start, { method: options.method ?? "GET", url }) : start());
      const body = await readResponseBody(response);
      if (response.ok) return body;
      if (attempt < retries && shouldRetry(response.status)) {
        delay = retryDelay(response.headers.get("retry-after"), attempt, { now, random, retryBaseMs });
      } else {
        throw new HttpError(`HTTP ${response.status} for ${url}`, { status: response.status, url, body });
      }
    } catch (error) {
      const isAbort = error && typeof error === "object" && error.name === "AbortError";
      if (attempt < retries && (isAbort || error instanceof TypeError)) {
        delay = retryDelay(null, attempt, { now, random, retryBaseMs });
      } else {
        if (isAbort) throw new Error(`Request timed out after ${timeoutMs}ms: ${url}`);
        throw error;
      }
    } finally {
      // The completed attempt must not abort later while backoff is waiting.
      clearTimeout(timeout);
    }
    await wait(delay);
  }
  throw new Error(`Request failed after ${retries + 1} attempts: ${url}`);
}
