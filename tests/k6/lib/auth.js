import { check } from "k6";
import http from "k6/http";

import {
  BASE_ORIGIN,
  BASE_URL,
  E2E_SECRET,
  REQUEST_TIMEOUT,
} from "./config.js";

const SESSION_COOKIE_PAIR = /^(?:__Secure-)?authjs\.session-token(?:\.\d+)?=[^;\s]+$/;
const SESSION_COOKIE_NAME = /^(?:__Secure-)?authjs\.session-token(?:\.\d+)?$/;
const BATCH_SIZE = 10;

function emptyJar() {
  return new http.CookieJar();
}

export function unauthParams() {
  return {
    jar: emptyJar(),
    timeout: REQUEST_TIMEOUT,
  };
}

function normalizeCookieHeader(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const parts = raw
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  const seenNames = new Set();
  for (const part of parts) {
    if (!SESSION_COOKIE_PAIR.test(part)) return null;
    const name = part.slice(0, part.indexOf("="));
    if (seenNames.has(name)) return null;
    seenNames.add(name);
  }
  return parts.join("; ");
}

function extractSessionCookies(res) {
  const cookies = res?.cookies;
  if (!cookies || typeof cookies !== "object") return [];
  const entries = [];
  for (const [name, list] of Object.entries(cookies)) {
    if (!SESSION_COOKIE_NAME.test(name)) continue;
    const latest = Array.isArray(list) ? list[list.length - 1] : null;
    if (latest && typeof latest.value === "string" && latest.value.length > 0) {
      entries.push([name, latest.value]);
    }
  }
  return entries.sort(([a], [b]) => a.localeCompare(b));
}

function mergeRefreshedCookies(currentHeader, res) {
  const refreshed = extractSessionCookies(res);
  if (refreshed.length === 0) return currentHeader;
  return refreshed.map(([name, value]) => `${name}=${value}`).join("; ");
}

// k6 skips teardown when setup throws, so this scope owns partial cleanup.
export function createScenarioSessions(count) {
  if (__ENV.K6_SESSIONS_JSON) {
    const supplied = JSON.parse(__ENV.K6_SESSIONS_JSON);
    const usedCookies = new Set();
    const result = {};
    for (const key of ["users", "admins"]) {
      if (!Array.isArray(supplied[key]) || supplied[key].length < count) {
        throw new Error(`K6_SESSIONS_JSON requires ${count} ${key} sessions`);
      }
      result[key] = supplied[key].slice(0, count).map((rawCookie) => {
        const cookie = normalizeCookieHeader(rawCookie);
        if (!cookie || usedCookies.has(cookie)) {
          throw new Error(
            "K6_SESSIONS_JSON requires distinct Auth.js session cookies"
          );
        }
        usedCookies.add(cookie);
        return { cookie, owned: false };
      });
    }

    const usedAccounts = new Set();
    for (const [key, role] of [
      ["users", "USER"],
      ["admins", "ADMIN"],
    ]) {
      const pool = result[key];
      for (let start = 0; start < pool.length; start += BATCH_SIZE) {
        const chunk = pool.slice(start, start + BATCH_SIZE);
        const requests = chunk.map((session) => [
          "GET",
          `${BASE_URL}/api/auth/session`,
          null,
          sessionParams(session),
        ]);
        const responses = http.batch(requests);
        for (let i = 0; i < chunk.length; i++) {
          const session = chunk[i];
          const response = responses[i];
          let identity;
          try {
            if (response.status === 200) identity = response.json();
          } catch {
            // Reject an unavailable or invalid session without printing its body.
          }
          const user = identity?.user;
          if (
            identity?.error ||
            typeof user?.id !== "string" ||
            !user.id ||
            user.role !== role
          ) {
            throw new Error(`K6_SESSIONS_JSON requires active ${role} sessions`);
          }
          if (usedAccounts.has(user.id)) {
            throw new Error(
              "K6_SESSIONS_JSON requires a different account for every session"
            );
          }
          usedAccounts.add(user.id);
          session.userId = user.id;
          session.cookie = mergeRefreshedCookies(session.cookie, response);
        }
      }
    }
    return result;
  }

  const users = [];
  const admins = [];
  try {
    createSessions(count, "USER", users);
    createSessions(count, "ADMIN", admins);
    return { users, admins };
  } catch (error) {
    destroySessions([...users, ...admins]);
    throw error;
  }
}

function createSessions(count, role, sessions) {
  if (!E2E_SECRET) {
    throw new Error(
      "Set E2E_TEST_SECRET for next dev or K6_SESSIONS_JSON for hosted staging"
    );
  }
  for (let i = 0; i < count; i++) {
    const res = http.post(
      `${BASE_URL}/api/auth/test-session?role=${role}`,
      null,
      {
        headers: { "x-e2e-secret": E2E_SECRET },
        jar: emptyJar(),
        redirects: 0,
        timeout: REQUEST_TIMEOUT,
      }
    );
    const userId = res.json("userId");
    // Retain the created identity even if its cookie is missing.
    if (userId) sessions.push({ userId, owned: true });
    const cookieEntries = extractSessionCookies(res);
    const cookieHeader = cookieEntries
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
    const valid = res.status === 200 && userId && cookieHeader.length > 0;
    check(res, {
      [`session created (${role} ${i + 1}/${count})`]: () => Boolean(valid),
    });
    if (!valid)
      throw new Error(`Test session creation failed (${role} ${i + 1})`);
    sessions[sessions.length - 1].cookie = cookieHeader;
  }
}

// Supplied hosted sessions belong to their operator and are never deleted.
export function destroySessions(sessions) {
  const owned = sessions.filter((session) => session.owned);
  let failed = false;
  for (let start = 0; start < owned.length; start += BATCH_SIZE) {
    const chunk = owned.slice(start, start + BATCH_SIZE);
    for (const session of chunk) {
      try {
        const response = http.del(
          `${BASE_URL}/api/auth/test-session`,
          JSON.stringify({ userId: session.userId }),
          {
            headers: {
              "x-e2e-secret": E2E_SECRET,
              "Content-Type": "application/json",
            },
            jar: emptyJar(),
            redirects: 0,
            timeout: REQUEST_TIMEOUT,
          }
        );
        failed ||= response.status !== 200;
      } catch {
        failed = true;
      }
    }
  }
  if (failed)
    throw new Error(
      "Test-session cleanup failed; inspect the isolated test database"
    );
}

export function sessionParams(session) {
  return {
    headers: { Cookie: session.cookie },
    jar: emptyJar(),
    redirects: 0,
    timeout: REQUEST_TIMEOUT,
  };
}

export function sessionWriteParams(session, { json = false } = {}) {
  return {
    headers: {
      Cookie: session.cookie,
      Origin: BASE_ORIGIN,
      ...(json ? { "Content-Type": "application/json" } : {}),
    },
    jar: emptyJar(),
    redirects: 0,
    timeout: REQUEST_TIMEOUT,
  };
}
