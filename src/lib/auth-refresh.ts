import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import type { JWT } from "next-auth/jwt";

import {
  getAuthNeiRoles,
  isAdmin,
  type AuthNeiRole,
} from "@/lib/auth-nei-roles";

export const REFRESH_SKEW_MS = 30_000;
export const REFRESH_GRACE_MS = 15_000;
export const REFRESH_TIMEOUT_MS = 5_000;

const MAX_CACHED_REFRESHES = 500;
const MAX_REVOKED_TOKENS = 2_000;
const MIN_REVOKED_TOKEN_TTL_MS = 15 * 60_000;
const MAX_REVOKED_TOKEN_TTL_MS = 24 * 60 * 60_000;
const REVOKE_TIMEOUT_MS = 3_000;

export type RefreshProviderConfig = {
  issuer?: string;
  clientId?: string;
  clientSecret?: string;
  roleClaim?: string;
  debug?: boolean;
  timeoutMs?: number;
  accessTokenExpiresAt?: number;
  onError?: (error: unknown) => void;
};

type ZitadelRefreshResponse = {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  id_token?: string;
  error?: string;
  error_description?: string;
};

type RefreshedCredentials = {
  accessToken: string;
  accessTokenExpiresAt: number;
  accessTokenRefreshAt: number;
  refreshToken: string;
  idToken?: string;
  authNeiRoles: AuthNeiRole[];
  role: "ADMIN" | "USER";
  zitadelSub?: string;
};

type RefreshOutcome =
  | { ok: true; credentials: RefreshedCredentials }
  | { ok: false; rotatedRefreshToken?: string; transient?: boolean };

type CachedRefresh = {
  credentials: RefreshedCredentials;
  cachedUntil: number;
};

type TrackedRotation = {
  nextToken: string;
  nextKey: string;
  accessTokenExpiresAt?: number;
  succeeded: boolean;
  trackedUntil: number;
};

type SessionUnavailableContext = {
  unavailable: boolean;
  confirmedEnded: boolean;
  rotatedToken?: JWT;
};

type RefreshCoordinatorState = {
  inFlight: Map<string, Promise<RefreshOutcome>>;
  recentSuccess: Map<string, CachedRefresh>;
  rotations: Map<string, TrackedRotation>;
  replacedFrom: Map<string, { prevKey: string; trackedUntil: number }>;
  revokedTokens: Map<string, number>;
  sessionChecks: Map<string, Promise<AuthNeiSessionStatus>>;
  verifiedRequestSessions: Map<string, number>;
};

export type AuthNeiSessionStatus =
  | "active"
  | "ended"
  | "unauthorized"
  | "unavailable";

export const ZITADEL_AUDIENCE_SCOPE =
  "urn:zitadel:iam:org:project:id:zitadel:aud";
const DEFAULT_AUTH_SCOPES = "openid email profile offline_access";

export function buildAuthScopes(rawScopes?: string): string {
  const base = rawScopes?.trim() ? rawScopes : DEFAULT_AUTH_SCOPES;
  return Array.from(
    new Set([...base.split(/\s+/).filter(Boolean), ZITADEL_AUDIENCE_SCOPE])
  ).join(" ");
}

function extractSidFromJwt(jwt: string | undefined): string | undefined {
  if (!jwt) return undefined;
  const parts = jwt.split(".");
  if (parts.length < 2) return undefined;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1], "base64url").toString("utf8")
    ) as Record<string, unknown>;
    return typeof payload.sid === "string" && payload.sid.trim()
      ? payload.sid.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

export function extractAuthNeiSessionId(
  profile?: Record<string, unknown>,
  idToken?: string
): string | undefined {
  const fromProfile =
    typeof profile?.sid === "string" && profile.sid.trim()
      ? profile.sid.trim()
      : undefined;
  return fromProfile ?? extractSidFromJwt(idToken);
}

// Next.js can load proxy, App Router renders, and Auth.js routes in separate
// bundles within the same Node.js process. Sharing coordinator state on
// globalThis keeps single-flight deduplication, sign-out coordination, and the
// rotation grace window consistent across all of them.
const globalRefreshState = globalThis as typeof globalThis & {
  unclassedAuthRefreshState?: RefreshCoordinatorState;
  unclassedSessionUnavailableStorage?: AsyncLocalStorage<SessionUnavailableContext>;
};

function getSessionUnavailableStorage(): AsyncLocalStorage<SessionUnavailableContext> {
  if (!globalRefreshState.unclassedSessionUnavailableStorage) {
    globalRefreshState.unclassedSessionUnavailableStorage =
      new AsyncLocalStorage<SessionUnavailableContext>();
  }
  return globalRefreshState.unclassedSessionUnavailableStorage;
}

function getCoordinatorState(): RefreshCoordinatorState {
  if (!globalRefreshState.unclassedAuthRefreshState) {
    globalRefreshState.unclassedAuthRefreshState = {
      inFlight: new Map(),
      recentSuccess: new Map(),
      rotations: new Map(),
      replacedFrom: new Map(),
      revokedTokens: new Map(),
      sessionChecks: new Map(),
      verifiedRequestSessions: new Map(),
    };
  }
  return globalRefreshState.unclassedAuthRefreshState;
}

function hashRefreshToken(refreshToken: string) {
  return createHash("sha256").update(refreshToken).digest("hex");
}

function formUrlEncode(value: string) {
  return new URLSearchParams({ value }).toString().slice("value=".length);
}

function trimOptional(value?: string) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function resolveConfig(config?: RefreshProviderConfig) {
  const issuer = trimOptional(
    config?.issuer ?? process.env.AUTH_ISSUER_URL
  )?.replace(/\/+$/, "");
  const clientId = trimOptional(config?.clientId ?? process.env.AUTH_CLIENT_ID);
  const clientSecret = trimOptional(
    config?.clientSecret ?? process.env.AUTH_CLIENT_SECRET
  );
  const roleClaim = trimOptional(
    config?.roleClaim ?? process.env.AUTH_ROLE_CLAIM
  );
  const debug = config?.debug ?? process.env.AUTH_DEBUG === "true";
  const timeoutMs = config?.timeoutMs ?? REFRESH_TIMEOUT_MS;

  return {
    issuer: issuer || undefined,
    clientId,
    clientSecret,
    roleClaim,
    debug,
    timeoutMs,
    onError: config?.onError,
  };
}

function buildBasicAuthHeader(clientId: string, clientSecret: string) {
  const encoded = Buffer.from(
    `${formUrlEncode(clientId)}:${formUrlEncode(clientSecret)}`
  ).toString("base64");
  return `Basic ${encoded}`;
}

export function computeAccessTokenRefreshAt(
  issuedAt: number,
  expiresAt: number
) {
  const lifetimeMs = Math.max(0, expiresAt - issuedAt);
  const skewMs = Math.min(REFRESH_SKEW_MS, Math.floor(lifetimeMs / 2));
  return expiresAt - skewMs;
}

export function parseEmailVerifiedClaim(claims: Record<string, unknown>) {
  const raw = claims.email_verified;

  if (typeof raw === "boolean") {
    return raw;
  }

  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "true") return true;
    if (normalized === "false") return false;
  }

  return undefined;
}

export function invalidateProviderSession(token: JWT): JWT {
  return {
    ...token,
    accessToken: undefined,
    accessTokenExpiresAt: undefined,
    accessTokenRefreshAt: undefined,
    refreshToken: undefined,
    authNeiRoles: [],
    role: "USER",
    error: "RefreshAccessTokenError",
  };
}

function pruneRevokedTokens(state: RefreshCoordinatorState, now: number) {
  for (const [key, expiresAt] of state.revokedTokens) {
    if (expiresAt <= now) {
      state.revokedTokens.delete(key);
    }
  }
  while (state.revokedTokens.size > MAX_REVOKED_TOKENS) {
    const oldestKey = state.revokedTokens.keys().next().value;
    if (!oldestKey) break;
    state.revokedTokens.delete(oldestKey);
  }
}

function isKeyRevoked(
  state: RefreshCoordinatorState,
  key: string,
  now = Date.now()
) {
  const expiresAt = state.revokedTokens.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    state.revokedTokens.delete(key);
    return false;
  }
  return true;
}

function resolveRevokedTtlMs(
  accessTokenExpiresAt: number | undefined,
  now: number
) {
  const remainingMs =
    typeof accessTokenExpiresAt === "number" &&
    Number.isFinite(accessTokenExpiresAt)
      ? Math.max(0, accessTokenExpiresAt - now)
      : 0;
  return Math.min(
    MAX_REVOKED_TOKEN_TTL_MS,
    Math.max(MIN_REVOKED_TOKEN_TTL_MS, remainingMs)
  );
}

function markKeyRevoked(
  state: RefreshCoordinatorState,
  key: string,
  now = Date.now(),
  ttlMs = MIN_REVOKED_TOKEN_TTL_MS
) {
  const nextExpiry = now + ttlMs;
  const existingExpiry = state.revokedTokens.get(key) ?? 0;
  state.revokedTokens.set(key, Math.max(existingExpiry, nextExpiry));
  pruneRevokedTokens(state, now);
}

export function isRefreshTokenRevoked(
  refreshToken?: string | null,
  now = Date.now()
): boolean {
  if (!refreshToken) return false;
  const state = getCoordinatorState();
  return isKeyRevoked(state, hashRefreshToken(refreshToken), now);
}

export function isSupersededRefreshToken(
  refreshToken?: string | null,
  now = Date.now()
): boolean {
  if (!refreshToken) return false;
  const state = getCoordinatorState();
  pruneRotationTracking(state, now);
  pruneRecentCache(state, now);
  const key = hashRefreshToken(refreshToken);
  return (
    state.rotations.get(key)?.succeeded === true &&
    !isKeyRevoked(state, key, now) &&
    !state.recentSuccess.has(key)
  );
}

export function hasRotatedRefreshToken(
  refreshToken?: string | null,
  now = Date.now()
): boolean {
  if (!refreshToken) return false;
  const state = getCoordinatorState();
  pruneRotationTracking(state, now);
  const key = hashRefreshToken(refreshToken);
  return (
    !isKeyRevoked(state, key, now) &&
    state.rotations.get(key)?.succeeded === true
  );
}

export function needsProviderTokenRefresh(
  token: JWT,
  now = Date.now()
): boolean {
  if (token.error) {
    return false;
  }

  const accessTokenExpiresAt = token.accessTokenExpiresAt;
  if (
    typeof accessTokenExpiresAt !== "number" ||
    !Number.isFinite(accessTokenExpiresAt)
  ) {
    return true;
  }

  const refreshAt =
    typeof token.accessTokenRefreshAt === "number" &&
    Number.isFinite(token.accessTokenRefreshAt)
      ? Math.min(token.accessTokenRefreshAt, accessTokenExpiresAt)
      : accessTokenExpiresAt - REFRESH_SKEW_MS;

  return now >= refreshAt;
}

function applyRefreshedCredentials(
  token: JWT,
  credentials: RefreshedCredentials
): JWT {
  const refreshedIdToken = credentials.idToken ?? token.idToken;
  return {
    ...token,
    accessToken: credentials.accessToken,
    accessTokenExpiresAt: credentials.accessTokenExpiresAt,
    accessTokenRefreshAt: credentials.accessTokenRefreshAt,
    refreshToken: credentials.refreshToken,
    idToken: refreshedIdToken,
    idTokenHint: credentials.idToken ?? token.idTokenHint,
    authNeiRoles: credentials.authNeiRoles,
    role: credentials.role,
    error: undefined,
  };
}

function pruneRotationTracking(state: RefreshCoordinatorState, now: number) {
  for (const [key, entry] of state.rotations) {
    if (entry.trackedUntil <= now) {
      state.rotations.delete(key);
    }
  }
  while (state.rotations.size > MAX_REVOKED_TOKENS) {
    const oldestKey = state.rotations.keys().next().value;
    if (!oldestKey) break;
    state.rotations.delete(oldestKey);
  }

  for (const [key, entry] of state.replacedFrom) {
    if (entry.trackedUntil <= now) {
      state.replacedFrom.delete(key);
    }
  }
  while (state.replacedFrom.size > MAX_REVOKED_TOKENS) {
    const oldestKey = state.replacedFrom.keys().next().value;
    if (!oldestKey) break;
    state.replacedFrom.delete(oldestKey);
  }
}

function recordRotation(
  state: RefreshCoordinatorState,
  prevKey: string,
  nextToken: string,
  accessTokenExpiresAt: number | undefined,
  succeeded: boolean,
  now = Date.now()
) {
  const nextKey = hashRefreshToken(nextToken);
  if (nextKey === prevKey) return;
  const ttlMs = resolveRevokedTtlMs(accessTokenExpiresAt, now);
  const trackedUntil = now + ttlMs;
  state.rotations.set(prevKey, {
    nextToken,
    nextKey,
    accessTokenExpiresAt,
    succeeded,
    trackedUntil,
  });
  state.replacedFrom.set(nextKey, { prevKey, trackedUntil });
  pruneRotationTracking(state, now);
}

function pruneRecentCache(state: RefreshCoordinatorState, now: number) {
  for (const [key, entry] of state.recentSuccess) {
    if (entry.cachedUntil <= now) {
      state.recentSuccess.delete(key);
    }
  }

  while (state.recentSuccess.size > MAX_CACHED_REFRESHES) {
    const oldestKey = state.recentSuccess.keys().next().value;
    if (!oldestKey) break;
    state.recentSuccess.delete(oldestKey);
  }
}

class TransientRefreshError extends Error {}

async function fetchUserInfo(
  issuer: string,
  accessToken: string,
  timeoutMs: number
) {
  const response = await fetch(`${issuer}/oidc/v1/userinfo`, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${accessToken}`,
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  if (!response.ok) {
    if (response.status >= 500 || response.status === 429) {
      throw new TransientRefreshError(
        `ZITADEL userinfo temporarily failed with status ${response.status}`
      );
    }
    throw new Error(`ZITADEL userinfo failed with status ${response.status}`);
  }

  const payload = (await response.json()) as unknown;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("ZITADEL userinfo returned a non-object payload");
  }

  return payload as Record<string, unknown>;
}

async function executeProviderRefresh(
  token: JWT,
  refreshToken: string,
  resolved: ReturnType<typeof resolveConfig>
): Promise<RefreshOutcome> {
  const {
    issuer,
    clientId,
    clientSecret,
    roleClaim,
    debug,
    timeoutMs,
    onError,
  } = resolved;

  if (!issuer || !clientId || !clientSecret) {
    return { ok: false };
  }

  let rotatedRefreshToken: string | undefined;
  let transientFailure = false;

  try {
    const response = await fetch(`${issuer}/oauth/v2/token`, {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: buildBasicAuthHeader(clientId, clientSecret),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    let refreshed: ZitadelRefreshResponse;
    try {
      refreshed = (await response.json()) as ZitadelRefreshResponse;
    } catch (parseError) {
      if (
        parseError instanceof Error &&
        (parseError.name === "TimeoutError" ||
          parseError.name === "AbortError" ||
          parseError instanceof TypeError)
      ) {
        transientFailure = true;
        throw parseError;
      }
      refreshed = {};
    }
    if (
      !response.ok ||
      typeof refreshed.access_token !== "string" ||
      refreshed.access_token.length === 0 ||
      typeof refreshed.expires_in !== "number" ||
      !Number.isFinite(refreshed.expires_in) ||
      refreshed.expires_in <= 0
    ) {
      if (response.status >= 500 || response.status === 429) {
        transientFailure = true;
      }
      throw new Error(
        refreshed.error_description ||
          refreshed.error ||
          `ZITADEL token refresh failed with status ${response.status}`
      );
    }

    if (
      typeof refreshed.refresh_token === "string" &&
      refreshed.refresh_token.length > 0 &&
      refreshed.refresh_token !== refreshToken
    ) {
      rotatedRefreshToken = refreshed.refresh_token;
    }

    // Re-read userinfo with the newly issued provider token instead of carrying
    // the Auth.js JWT's cached authorization forward. This makes role changes
    // and email-verification revocations effective no later than the provider
    // access-token lifetime.
    const userInfo = await fetchUserInfo(
      issuer,
      refreshed.access_token,
      timeoutMs
    );
    const userInfoSub =
      typeof userInfo.sub === "string" && userInfo.sub.length > 0
        ? userInfo.sub
        : undefined;
    if (token.zitadelSub && userInfoSub !== token.zitadelSub) {
      throw new Error(
        "ZITADEL userinfo subject missing or mismatched during token refresh"
      );
    }
    if (parseEmailVerifiedClaim(userInfo) !== true) {
      throw new Error("ZITADEL user email is not verified");
    }

    const authNeiRoles = getAuthNeiRoles(userInfo, roleClaim);
    const nextRefreshToken = rotatedRefreshToken ?? refreshToken;
    const rotatedIdToken =
      typeof refreshed.id_token === "string" && refreshed.id_token.length > 0
        ? refreshed.id_token
        : undefined;

    const issuedAt = Date.now();
    const accessTokenExpiresAt = issuedAt + refreshed.expires_in * 1000;
    const accessTokenRefreshAt = computeAccessTokenRefreshAt(
      issuedAt,
      accessTokenExpiresAt
    );

    return {
      ok: true,
      credentials: {
        accessToken: refreshed.access_token,
        accessTokenExpiresAt,
        accessTokenRefreshAt,
        refreshToken: nextRefreshToken,
        idToken: rotatedIdToken,
        authNeiRoles,
        role: isAdmin({ authNeiRoles }) ? "ADMIN" : "USER",
        zitadelSub: userInfoSub ?? token.zitadelSub,
      },
    };
  } catch (error) {
    if (onError) {
      onError(error);
    } else if (debug) {
      console.warn("[auth][refresh] Failed to refresh ZITADEL session");
    }
    const isNetworkOrTimeout =
      error instanceof TransientRefreshError ||
      (error instanceof Error &&
        (error.name === "TimeoutError" ||
          error.name === "AbortError" ||
          error instanceof TypeError));
    return {
      ok: false,
      rotatedRefreshToken,
      transient: transientFailure || isNetworkOrTimeout,
    };
  }
}

export async function refreshProviderToken(
  token: JWT,
  config?: RefreshProviderConfig
): Promise<JWT> {
  const resolved = resolveConfig(config);
  const refreshToken = token.refreshToken;

  if (
    !resolved.issuer ||
    !resolved.clientId ||
    !resolved.clientSecret ||
    !refreshToken
  ) {
    return invalidateProviderSession(token);
  }

  const state = getCoordinatorState();
  const tokenKey = hashRefreshToken(refreshToken);
  const now = Date.now();
  pruneRecentCache(state, now);
  pruneRotationTracking(state, now);

  if (isKeyRevoked(state, tokenKey, now)) {
    return invalidateProviderSession(token);
  }

  const cached = state.recentSuccess.get(tokenKey);
  if (
    cached &&
    cached.cachedUntil > now &&
    cached.credentials.accessTokenRefreshAt > now &&
    !isKeyRevoked(state, hashRefreshToken(cached.credentials.refreshToken), now) &&
    (!cached.credentials.zitadelSub ||
      !token.zitadelSub ||
      cached.credentials.zitadelSub === token.zitadelSub)
  ) {
    return applyRefreshedCredentials(token, cached.credentials);
  }

  // Never resubmit a known already-rotated predecessor after its grace window
  // expires, or the provider's reuse detection can revoke the active grant.
  if (state.rotations.has(tokenKey)) {
    return invalidateProviderSession(token);
  }

  let pending = state.inFlight.get(tokenKey);
  if (!pending) {
    pending = executeProviderRefresh(token, refreshToken, resolved).then(
      (outcome) => {
        const completedAt = Date.now();
        if (outcome.ok) {
          const nextKey = hashRefreshToken(outcome.credentials.refreshToken);
          recordRotation(
            state,
            tokenKey,
            outcome.credentials.refreshToken,
            outcome.credentials.accessTokenExpiresAt,
            true,
            completedAt
          );
          if (
            isKeyRevoked(state, tokenKey, completedAt) ||
            isKeyRevoked(state, nextKey, completedAt)
          ) {
            state.recentSuccess.delete(tokenKey);
            return outcome;
          }

          const remainingUsableMs =
            outcome.credentials.accessTokenRefreshAt - completedAt;
          const graceMs = Math.min(
            REFRESH_GRACE_MS,
            Math.max(0, remainingUsableMs)
          );
          if (graceMs > 0) {
            state.recentSuccess.set(tokenKey, {
              credentials: outcome.credentials,
              cachedUntil: completedAt + graceMs,
            });
            pruneRecentCache(state, completedAt);
          }
        } else {
          if (outcome.rotatedRefreshToken) {
            recordRotation(
              state,
              tokenKey,
              outcome.rotatedRefreshToken,
              undefined,
              outcome.transient === true,
              completedAt
            );
          }
          state.recentSuccess.delete(tokenKey);
        }
        return outcome;
      }
    );

    state.inFlight.set(tokenKey, pending);
    pending.finally(() => {
      if (state.inFlight.get(tokenKey) === pending) {
        state.inFlight.delete(tokenKey);
      }
    });
  }

  const outcome = await pending;
  const settledAt = Date.now();
  if (!outcome.ok) {
    if (outcome.transient && !isKeyRevoked(state, tokenKey, settledAt)) {
      return {
        ...token,
        ...(outcome.rotatedRefreshToken
          ? {
              refreshToken: outcome.rotatedRefreshToken,
              accessTokenExpiresAt: 0,
              accessTokenRefreshAt: 0,
            }
          : {}),
        error: "RefreshAccessTokenTransientError",
      };
    }
    return invalidateProviderSession(token);
  }
  if (
    isKeyRevoked(state, tokenKey, settledAt) ||
    isKeyRevoked(
      state,
      hashRefreshToken(outcome.credentials.refreshToken),
      settledAt
    )
  ) {
    return invalidateProviderSession(token);
  }

  return applyRefreshedCredentials(token, outcome.credentials);
}

export function evictRefreshTokenCache(
  refreshToken?: string | null,
  options?: { markRevoked?: boolean; ttlMs?: number }
) {
  if (!refreshToken) return;
  const state = getCoordinatorState();
  const now = Date.now();
  let key: string | undefined = hashRefreshToken(refreshToken);
  const visited = new Set<string>();

  while (key && !visited.has(key)) {
    visited.add(key);
    if (options?.markRevoked) {
      markKeyRevoked(state, key, now, options.ttlMs);
    }
    state.recentSuccess.delete(key);
    state.rotations.delete(key);
    const previous: string | undefined = state.replacedFrom.get(key)?.prevKey;
    state.replacedFrom.delete(key);
    key = previous;
  }
}

async function sendRevocationRequest(
  refreshToken: string,
  resolved: ReturnType<typeof resolveConfig>
) {
  if (!resolved.issuer || !resolved.clientId || !resolved.clientSecret) {
    return;
  }

  try {
    const response = await fetch(`${resolved.issuer}/oauth/v2/revoke`, {
      method: "POST",
      headers: {
        accept: "application/json",
        authorization: buildBasicAuthHeader(
          resolved.clientId,
          resolved.clientSecret
        ),
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        token: refreshToken,
        token_type_hint: "refresh_token",
      }),
      signal: AbortSignal.timeout(REVOKE_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(
        `ZITADEL token revocation failed with status ${response.status}`
      );
    }
  } catch (error) {
    if (resolved.onError) {
      resolved.onError(error);
    } else if (resolved.debug) {
      console.warn("[auth][revoke] Failed to revoke ZITADEL refresh token");
    }
  }
}

export async function revokeProviderRefreshToken(
  refreshToken?: string | null,
  config?: RefreshProviderConfig
) {
  if (!refreshToken) {
    return;
  }

  const state = getCoordinatorState();
  const now = Date.now();
  pruneRotationTracking(state, now);
  const tokenKey = hashRefreshToken(refreshToken);
  const cachedEntry = state.recentSuccess.get(tokenKey);

  // Walk completed rotations forward and await any in-flight refresh at the
  // tail of the chain so sign-out revokes the latest active provider token
  // even across multi-hop rotations or post-rotation userinfo failures.
  let latestToken = refreshToken;
  let maxExpiresAt = Math.max(
    config?.accessTokenExpiresAt ?? 0,
    cachedEntry?.credentials.accessTokenExpiresAt ?? 0
  );
  const chainTokens: string[] = [refreshToken];
  let cursorKey = tokenKey;
  const visitedKeys = new Set<string>([cursorKey]);
  const initialRevokeTtlMs = resolveRevokedTtlMs(maxExpiresAt, now);

  // Mark the incoming token revoked immediately before awaiting any in-flight
  // rotation so concurrent refreshes cannot repopulate the grace cache.
  markKeyRevoked(state, tokenKey, now, initialRevokeTtlMs);

  while (true) {
    const tracked = state.rotations.get(cursorKey);
    if (tracked && !visitedKeys.has(tracked.nextKey)) {
      visitedKeys.add(tracked.nextKey);
      state.rotations.delete(cursorKey);
      chainTokens.push(tracked.nextToken);
      latestToken = tracked.nextToken;
      if (tracked.accessTokenExpiresAt) {
        maxExpiresAt = Math.max(maxExpiresAt, tracked.accessTokenExpiresAt);
      }
      markKeyRevoked(
        state,
        tracked.nextKey,
        Date.now(),
        resolveRevokedTtlMs(maxExpiresAt, Date.now())
      );
      cursorKey = tracked.nextKey;
      continue;
    }

    const pending = state.inFlight.get(cursorKey);
    if (!pending) {
      break;
    }

    const outcome = await pending.catch(() => null);
    let nextToken: string | undefined;
    if (outcome?.ok) {
      nextToken = outcome.credentials.refreshToken;
      maxExpiresAt = Math.max(
        maxExpiresAt,
        outcome.credentials.accessTokenExpiresAt
      );
    } else if (outcome && !outcome.ok && outcome.rotatedRefreshToken) {
      nextToken = outcome.rotatedRefreshToken;
    }

    if (!nextToken) {
      break;
    }

    const nextKey = hashRefreshToken(nextToken);
    state.rotations.delete(cursorKey);
    if (visitedKeys.has(nextKey)) {
      break;
    }
    visitedKeys.add(nextKey);
    chainTokens.push(nextToken);
    latestToken = nextToken;
    markKeyRevoked(
      state,
      nextKey,
      Date.now(),
      resolveRevokedTtlMs(maxExpiresAt, Date.now())
    );
    cursorKey = nextKey;
  }

  const finalRevokeTtlMs = resolveRevokedTtlMs(maxExpiresAt, Date.now());
  for (const tokenInChain of chainTokens) {
    evictRefreshTokenCache(tokenInChain, {
      markRevoked: true,
      ttlMs: finalRevokeTtlMs,
    });
  }

  const tokenToRevoke = latestToken;

  const resolved = resolveConfig(config);
  await sendRevocationRequest(tokenToRevoke, resolved);
  if (tokenToRevoke !== refreshToken) {
    await sendRevocationRequest(refreshToken, resolved);
  }
}

const REQUEST_VERIFIED_TTL_MS = 5_000;

function pruneTimestampMap(map: Map<string, number>, now: number, maxSize: number) {
  for (const [key, expiresAt] of map) {
    if (expiresAt <= now) map.delete(key);
  }
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function markRequestSessionVerified(
  requestId: string | null | undefined,
  sessionId: string | undefined,
  accessToken: string | undefined
) {
  if (!requestId || !sessionId?.trim() || !accessToken?.trim()) return;
  const state = getCoordinatorState();
  const now = Date.now();
  pruneTimestampMap(state.verifiedRequestSessions, now, MAX_CACHED_REFRESHES);
  const key = `${requestId}:${sessionId.trim()}:${hashRefreshToken(accessToken)}`;
  state.verifiedRequestSessions.set(key, now + REQUEST_VERIFIED_TTL_MS);
}

export function consumeRequestSessionVerified(
  requestId: string | null | undefined,
  sessionId: string | undefined,
  accessToken: string | undefined
): boolean {
  if (!requestId || !sessionId?.trim() || !accessToken?.trim()) return false;
  const state = getCoordinatorState();
  const key = `${requestId}:${sessionId.trim()}:${hashRefreshToken(accessToken)}`;
  const expiresAt = state.verifiedRequestSessions.get(key);
  state.verifiedRequestSessions.delete(key);
  return typeof expiresAt === "number" && expiresAt > Date.now();
}

export async function runWithSessionUnavailableContext<T>(
  fn: () => Promise<T>
): Promise<{ result: T } & SessionUnavailableContext> {
  const ctx: SessionUnavailableContext = { unavailable: false, confirmedEnded: false };
  const result = await getSessionUnavailableStorage().run(ctx, fn);
  return {
    result,
    ...ctx,
  };
}

export function markSessionCheckUnavailable(rotatedToken?: JWT) {
  const ctx = getSessionUnavailableStorage().getStore();
  if (!ctx) return;
  ctx.unavailable = true;
  if (rotatedToken) {
    ctx.rotatedToken = rotatedToken;
  }
}

export function markSessionCheckEnded() {
  const ctx = getSessionUnavailableStorage().getStore();
  if (ctx) ctx.confirmedEnded = true;
}

export async function checkAuthNeiSession(
  sessionId: string | undefined,
  accessToken: string | undefined,
  config?: { issuer?: string; timeoutMs?: number }
): Promise<AuthNeiSessionStatus> {
  const normalizedSessionId = trimOptional(sessionId);
  const normalizedAccessToken = trimOptional(accessToken);
  if (!normalizedSessionId || !normalizedAccessToken) return "ended";
  const issuer = trimOptional(
    config?.issuer ?? process.env.AUTH_ISSUER_URL
  )?.replace(/\/+$/, "");
  if (!issuer) return "unavailable";

  const state = getCoordinatorState();
  const key = `${issuer}:${normalizedSessionId}:${hashRefreshToken(normalizedAccessToken)}`;
  const inFlight = state.sessionChecks.get(key);
  if (inFlight) return inFlight;

  const timeoutMs = config?.timeoutMs ?? REFRESH_TIMEOUT_MS;
  const request = (async (): Promise<AuthNeiSessionStatus> => {
    try {
      const response = await fetch(
        `${issuer}/v2/sessions/${encodeURIComponent(normalizedSessionId)}`,
        {
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
          headers: { Authorization: `Bearer ${normalizedAccessToken}` },
        }
      );
      if (response.status === 401) return "unauthorized";
      if (response.status === 404) return "ended";
      if (!response.ok) return "unavailable";

      const payload = (await response.json()) as {
        session?: { id?: string; expirationDate?: string };
      } | null;
      if (!payload || typeof payload !== "object") return "ended";
      if (payload.session?.id !== normalizedSessionId) return "ended";
      if (payload.session.expirationDate !== undefined) {
        const expiresAt = Date.parse(payload.session.expirationDate);
        if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
          return "ended";
        }
      }
      return "active";
    } catch {
      return "unavailable";
    }
  })().finally(() => {
    if (state.sessionChecks.get(key) === request) {
      state.sessionChecks.delete(key);
    }
  });

  state.sessionChecks.set(key, request);
  return request;
}

export function resetRefreshStateForTests() {
  const state = getCoordinatorState();
  state.inFlight.clear();
  state.recentSuccess.clear();
  state.rotations.clear();
  state.replacedFrom.clear();
  state.revokedTokens.clear();
  state.sessionChecks.clear();
  state.verifiedRequestSessions.clear();
}
