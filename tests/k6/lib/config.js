// k6 environment variables are passed via --env flags or the K6_ prefix.
// Example: k6 run --env K6_BASE_URL=https://staging.example.com smoke.js
// Load, stress and spike runs send up to 100 VUs of traffic and session
// cookies to the target, so only loopback hosts are accepted by default.
// Remote targets (staging) need HTTPS and an explicit K6_ALLOW_REMOTE=1 opt-in.
export function resolveBaseUrl(url, allowRemote) {
  const raw = (url || "http://localhost:3000").replace(/\/+$/, "");
  const match = /^(https?):\/\/(?:[^/@]*@)?(\[[^\]]+\]|[^/:?#]+)/i.exec(raw);
  const scheme = match?.[1]?.toLowerCase();
  const host = match?.[2];
  const loopback =
    host && /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i.test(host);
  if (!loopback) {
    if (allowRemote !== "1") {
      throw new Error(
        `Refusing non-loopback K6_BASE_URL "${raw}"; set K6_ALLOW_REMOTE=1 to confirm an isolated staging target`
      );
    }
    if (scheme !== "https") {
      throw new Error(
        `Refusing non-HTTPS remote K6_BASE_URL "${raw}"; remote authenticated runs require https://`
      );
    }
  }
  return raw;
}

export function resolveOrigin(url) {
  const match = /^(https?):\/\/(?:[^/@]*@)?(\[[^\]]+\]|[^/:?#]+)(:\d+)?/i.exec(
    url
  );
  if (!match) {
    throw new Error(`Invalid K6_BASE_URL "${url}"`);
  }
  return `${match[1].toLowerCase()}://${match[2]}${match[3] || ""}`;
}

export const BASE_URL = resolveBaseUrl(
  __ENV.K6_BASE_URL,
  __ENV.K6_ALLOW_REMOTE
);
export const BASE_ORIGIN = resolveOrigin(BASE_URL);
export const E2E_SECRET = __ENV.E2E_TEST_SECRET || "";
export const SYNTHETIC_SUBJECT_CODE = (__ENV.K6_SUBJECT_CODE || "")
  .trim()
  .toUpperCase();

// Bounded per-request timeout so in-flight POST -> GET -> DELETE fits inside k6 gracefulStop (30s).
export const REQUEST_TIMEOUT = "10s";

// Keep POST /api/swap-requests/single strictly below its 5 requests/minute/user limit.
export const WRITE_INTERVAL_MS = 16_000;

// Thresholds applied to every scenario.
// Latency thresholds are intentionally absent — establish a staging
// baseline before inventing arbitrary values.
export const THRESHOLDS = {
  // Every check() assertion must pass.
  checks: ["rate==1.0"],
  // Less than 1% of requests may fail (network errors or non-2xx).
  http_req_failed: ["rate<0.01"],
  // Zero server-side errors (5xx). Tracked via custom metric in each scenario.
  server_errors: ["rate==0"],
  // Zero observable integrity/invariant violations across responses.
  invariant_violations: ["rate==0"],
};
