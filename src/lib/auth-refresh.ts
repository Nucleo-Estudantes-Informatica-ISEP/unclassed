import { createHash } from "node:crypto";
import type { JWT } from "next-auth/jwt";

import {
  getAuthNeiRoles,
  isAdmin,
  type AuthNeiRole,
} from "@/lib/auth-nei-roles";

export const REFRESH_SKEW_MS = 30_000;
export const REFRESH_GRACE_MS = 15_000;

const MAX_CACHED_REFRESHES = 500;
const REVOKE_TIMEOUT_MS = 3_000;

export type RefreshProviderConfig = {
  issuer?: string;
  clientId?: string;
  clientSecret?: string;
  roleClaim?: string;
  debug?: boolean;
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
  refreshToken: string;
  idToken?: string;
  authNeiRoles: AuthNeiRole[];
  role: "ADMIN" | "USER";
  zitadelSub?: string;
};

type RefreshOutcome =
  | { ok: true; credentials: RefreshedCredentials }
  | { ok: false };

type CachedRefresh = {
  credentials: RefreshedCredentials;
  cachedUntil: number;
};

type RefreshCoordinatorState = {
  inFlight: Map<string, Promise<RefreshOutcome>>;
  recentSuccess: Map<string, CachedRefresh>;
  replacedFrom: Map<string, string>;
};

// Next.js can load proxy, App Router renders, and Auth.js routes in separate
// bundles within the same Node.js process. Sharing coordinator state on
// globalThis keeps single-flight deduplication and the rotation grace window
// consistent across all of them.
const globalRefreshState = globalThis as typeof globalThis & {
  unclassedAuthRefreshState?: RefreshCoordinatorState;
};

function getCoordinatorState(): RefreshCoordinatorState {
  if (!globalRefreshState.unclassedAuthRefreshState) {
    globalRefreshState.unclassedAuthRefreshState = {
      inFlight: new Map(),
      recentSuccess: new Map(),
      replacedFrom: new Map(),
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

function resolveConfig(config?: RefreshProviderConfig) {
  const issuer = (config?.issuer ?? process.env.AUTH_ISSUER_URL)?.replace(
    /\/+$/,
    ""
  );
  const clientId = config?.clientId ?? process.env.AUTH_CLIENT_ID;
  const clientSecret = config?.clientSecret ?? process.env.AUTH_CLIENT_SECRET;
  const roleClaim = config?.roleClaim ?? process.env.AUTH_ROLE_CLAIM;
  const debug = config?.debug ?? process.env.AUTH_DEBUG === "true";

  return {
    issuer: issuer || undefined,
    clientId: clientId || undefined,
    clientSecret: clientSecret || undefined,
    roleClaim: roleClaim || undefined,
    debug,
    onError: config?.onError,
  };
}

function buildBasicAuthHeader(clientId: string, clientSecret: string) {
  const encoded = Buffer.from(
    `${formUrlEncode(clientId)}:${formUrlEncode(clientSecret)}`
  ).toString("base64");
  return `Basic ${encoded}`;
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
    refreshToken: undefined,
    authNeiRoles: [],
    role: "USER",
    error: "RefreshAccessTokenError",
  };
}

export function needsProviderTokenRefresh(
  token: JWT,
  now = Date.now()
): boolean {
  if (token.error) {
    return false;
  }

  const accessTokenExpiresAt = token.accessTokenExpiresAt;
  return (
    typeof accessTokenExpiresAt !== "number" ||
    !Number.isFinite(accessTokenExpiresAt) ||
    now >= accessTokenExpiresAt - REFRESH_SKEW_MS
  );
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
    refreshToken: credentials.refreshToken,
    idToken: refreshedIdToken,
    idTokenHint: credentials.idToken ?? token.idTokenHint,
    authNeiRoles: credentials.authNeiRoles,
    role: credentials.role,
    error: undefined,
  };
}

function pruneRecentCache(state: RefreshCoordinatorState, now: number) {
  for (const [key, entry] of state.recentSuccess) {
    if (entry.cachedUntil <= now) {
      state.recentSuccess.delete(key);
    }
  }

  for (const [nextKey, prevKey] of state.replacedFrom) {
    if (!state.recentSuccess.has(prevKey)) {
      state.replacedFrom.delete(nextKey);
    }
  }

  while (state.recentSuccess.size > MAX_CACHED_REFRESHES) {
    const oldestKey = state.recentSuccess.keys().next().value;
    if (!oldestKey) break;
    state.recentSuccess.delete(oldestKey);
  }
}

async function fetchUserInfo(issuer: string, accessToken: string) {
  const response = await fetch(`${issuer}/oidc/v1/userinfo`, {
    headers: {
      accept: "application/json",
      authorization: `Bearer ${accessToken}`,
    },
  });

  if (!response.ok) {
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
  const { issuer, clientId, clientSecret, roleClaim, debug, onError } =
    resolved;

  if (!issuer || !clientId || !clientSecret) {
    return { ok: false };
  }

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
    });

    const refreshed = (await response
      .json()
      .catch(() => ({}))) as ZitadelRefreshResponse;
    if (
      !response.ok ||
      typeof refreshed.access_token !== "string" ||
      refreshed.access_token.length === 0 ||
      typeof refreshed.expires_in !== "number" ||
      !Number.isFinite(refreshed.expires_in) ||
      refreshed.expires_in <= 0
    ) {
      throw new Error(
        refreshed.error_description ||
          refreshed.error ||
          `ZITADEL token refresh failed with status ${response.status}`
      );
    }

    // Re-read userinfo with the newly issued provider token instead of carrying
    // the Auth.js JWT's cached authorization forward. This makes role changes
    // and email-verification revocations effective no later than the provider
    // access-token lifetime.
    const userInfo = await fetchUserInfo(issuer, refreshed.access_token);
    const userInfoSub =
      typeof userInfo.sub === "string" && userInfo.sub.length > 0
        ? userInfo.sub
        : undefined;
    if (userInfoSub && token.zitadelSub && userInfoSub !== token.zitadelSub) {
      throw new Error("ZITADEL userinfo subject mismatch during token refresh");
    }
    if (parseEmailVerifiedClaim(userInfo) === false) {
      throw new Error("ZITADEL user email is no longer verified");
    }

    const authNeiRoles = getAuthNeiRoles(userInfo, roleClaim);
    const rotatedRefreshToken =
      typeof refreshed.refresh_token === "string" &&
      refreshed.refresh_token.length > 0
        ? refreshed.refresh_token
        : refreshToken;
    const rotatedIdToken =
      typeof refreshed.id_token === "string" && refreshed.id_token.length > 0
        ? refreshed.id_token
        : undefined;

    return {
      ok: true,
      credentials: {
        accessToken: refreshed.access_token,
        accessTokenExpiresAt: Date.now() + refreshed.expires_in * 1000,
        refreshToken: rotatedRefreshToken,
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
    return { ok: false };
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

  const cached = state.recentSuccess.get(tokenKey);
  if (
    cached &&
    cached.cachedUntil > now &&
    cached.credentials.accessTokenExpiresAt - REFRESH_SKEW_MS > now &&
    (!cached.credentials.zitadelSub ||
      !token.zitadelSub ||
      cached.credentials.zitadelSub === token.zitadelSub)
  ) {
    return applyRefreshedCredentials(token, cached.credentials);
  }

  let pending = state.inFlight.get(tokenKey);
  if (!pending) {
    pending = executeProviderRefresh(token, refreshToken, resolved).then(
      (outcome) => {
        if (outcome.ok) {
          const completedAt = Date.now();
          const remainingUsableMs =
            outcome.credentials.accessTokenExpiresAt -
            REFRESH_SKEW_MS -
            completedAt;
          const graceMs = Math.min(
            REFRESH_GRACE_MS,
            Math.max(0, remainingUsableMs)
          );
          if (graceMs > 0) {
            state.recentSuccess.set(tokenKey, {
              credentials: outcome.credentials,
              cachedUntil: completedAt + graceMs,
            });
            const nextKey = hashRefreshToken(outcome.credentials.refreshToken);
            if (nextKey !== tokenKey) {
              state.replacedFrom.set(nextKey, tokenKey);
            }
            pruneRecentCache(state, completedAt);
          }
        } else {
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
  if (!outcome.ok) {
    return invalidateProviderSession(token);
  }

  return applyRefreshedCredentials(token, outcome.credentials);
}

export function evictRefreshTokenCache(refreshToken?: string | null) {
  if (!refreshToken) return;
  const state = getCoordinatorState();
  let key: string | undefined = hashRefreshToken(refreshToken);
  const visited = new Set<string>();

  while (key && !visited.has(key)) {
    visited.add(key);
    state.recentSuccess.delete(key);
    const previous = state.replacedFrom.get(key);
    state.replacedFrom.delete(key);
    key = previous;
  }
}

export async function revokeProviderRefreshToken(
  refreshToken?: string | null,
  config?: RefreshProviderConfig
) {
  evictRefreshTokenCache(refreshToken);

  const resolved = resolveConfig(config);
  if (
    !refreshToken ||
    !resolved.issuer ||
    !resolved.clientId ||
    !resolved.clientSecret
  ) {
    return;
  }

  try {
    await fetch(`${resolved.issuer}/oauth/v2/revoke`, {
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
  } catch (error) {
    if (resolved.onError) {
      resolved.onError(error);
    } else if (resolved.debug) {
      console.warn("[auth][revoke] Failed to revoke ZITADEL refresh token");
    }
  }
}

export function resetRefreshStateForTests() {
  const state = getCoordinatorState();
  state.inFlight.clear();
  state.recentSuccess.clear();
  state.replacedFrom.clear();
}
