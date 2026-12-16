import { NextResponse, type NextRequest } from "next/server";
import { decode, encode, type JWT } from "next-auth/jwt";

import {
  checkAuthNeiSession,
  hasRotatedRefreshToken,
  isRefreshTokenRevoked,
  isSupersededRefreshToken,
  markRequestSessionVerified,
  needsProviderTokenRefresh,
  refreshProviderToken,
} from "@/lib/auth-refresh";

const SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
// Matches @auth/core SessionStore chunking (4096 max cookie size - 160 bytes overhead).
const SESSION_COOKIE_CHUNK_SIZE = 4096 - 160;

export type SessionCookieMutation = {
  name: string;
  value: string;
  options: {
    httpOnly: true;
    sameSite: "lax";
    path: "/";
    secure: boolean;
    expires?: Date;
    maxAge?: number;
  };
};

function isAuthLifecyclePath(pathname: string) {
  return (
    pathname === "/api/auth" ||
    pathname.startsWith("/api/auth/") ||
    pathname === "/api/logout-url" ||
    pathname === "/api/logout" ||
    pathname.startsWith("/api/logout/")
  );
}

function resolveUseSecureCookies(request: NextRequest) {
  const envUrl =
    process.env.AUTH_URL?.trim() || process.env.NEXTAUTH_URL?.trim();
  if (envUrl) {
    try {
      return new URL(envUrl).protocol === "https:";
    } catch {
      // Fall through to request protocol detection when env URL is malformed.
    }
  }

  if (process.env.AUTH_TRUST_HOST === "true") {
    const forwardedProto = request.headers
      .get("x-forwarded-proto")
      ?.split(",")
      .at(-1)
      ?.trim()
      .toLowerCase();
    if (forwardedProto === "https" || forwardedProto === "https:") return true;
    if (forwardedProto === "http" || forwardedProto === "http:") return false;
  }

  return request.nextUrl.protocol === "https:";
}

function matchesSessionCookie(name: string, baseName: string) {
  if (name === baseName) return true;
  if (!name.startsWith(`${baseName}.`)) return false;
  const suffix = name.slice(baseName.length + 1);
  return /^\d+$/.test(suffix);
}

function resolveAuthSecret() {
  // Preserve leading/trailing whitespace verbatim so the proxy derives the
  // exact same encryption key as Auth.js while still treating empty/blank
  // AUTH_SECRET values as unset.
  const primary = process.env.AUTH_SECRET;
  if (primary && primary.trim().length > 0) return primary;
  const fallback = process.env.NEXTAUTH_SECRET;
  if (fallback && fallback.trim().length > 0) return fallback;
  return undefined;
}

function readSessionCookie(request: NextRequest, baseName: string) {
  // Match @auth/core cookie.parse + SessionStore by reading the raw Cookie
  // header in order and keeping the first occurrence per cookie name (even if empty).
  const byName = new Map<string, string>();
  const seenNames = new Set<string>();
  const rawHeader = request.headers.get("cookie");

  if (rawHeader) {
    for (const part of rawHeader.split(";")) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eqIndex = trimmed.indexOf("=");
      if (eqIndex <= 0) continue;
      const name = trimmed.slice(0, eqIndex).trim();
      if (!matchesSessionCookie(name, baseName) || seenNames.has(name)) {
        continue;
      }
      seenNames.add(name);
      let value = trimmed.slice(eqIndex + 1).trim();
      if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
        value = value.slice(1, -1);
      }
      try {
        value = decodeURIComponent(value);
      } catch {
        // Keep raw value if not percent-encoded, matching @auth/core cookie.parse.
      }
      if (value.length > 0) {
        byName.set(name, value);
      }
    }
  } else {
    for (const cookie of request.cookies.getAll()) {
      if (!matchesSessionCookie(cookie.name, baseName) || seenNames.has(cookie.name)) {
        continue;
      }
      seenNames.add(cookie.name);
      if (cookie.value.length > 0) {
        byName.set(cookie.name, cookie.value);
      }
    }
  }

  if (byName.size === 0) {
    return null;
  }

  const sortedNames = [...byName.keys()].sort((a, b) => {
    const aIndex =
      a === baseName ? -1 : Number.parseInt(a.slice(baseName.length + 1), 10);
    const bIndex =
      b === baseName ? -1 : Number.parseInt(b.slice(baseName.length + 1), 10);
    return aIndex - bIndex;
  });

  return {
    names: sortedNames,
    value: sortedNames.map((name) => byName.get(name)!).join(""),
  };
}

function chunkSessionToken(baseName: string, encodedToken: string) {
  const chunkCount = Math.max(
    1,
    Math.ceil(encodedToken.length / SESSION_COOKIE_CHUNK_SIZE)
  );
  if (chunkCount === 1) {
    return [{ name: baseName, value: encodedToken }];
  }

  const chunks: { name: string; value: string }[] = [];
  for (let index = 0; index < chunkCount; index += 1) {
    chunks.push({
      name: `${baseName}.${index}`,
      value: encodedToken.slice(
        index * SESSION_COOKIE_CHUNK_SIZE,
        (index + 1) * SESSION_COOKIE_CHUNK_SIZE
      ),
    });
  }
  return chunks;
}

function rewriteRequestCookieHeader(
  requestHeaders: Headers,
  baseName: string,
  replacementCookies: { name: string; value: string }[]
) {
  const rawHeader = requestHeaders.get("cookie") ?? "";
  const preserved = rawHeader
    .split(";")
    .map((entry) => entry.trim())
    .filter((entry) => {
      if (!entry) return false;
      const eqIndex = entry.indexOf("=");
      const cookieName = (eqIndex === -1 ? entry : entry.slice(0, eqIndex)).trim();
      return !matchesSessionCookie(cookieName, baseName);
    });

  const nextEntries = [
    ...preserved,
    ...replacementCookies.map((cookie) => `${cookie.name}=${cookie.value}`),
  ];

  if (nextEntries.length === 0) {
    requestHeaders.delete("cookie");
  } else {
    requestHeaders.set("cookie", nextEntries.join("; "));
  }
}

function isSessionSetCookieHeader(header: string) {
  const eqIndex = header.indexOf("=");
  const name = (eqIndex === -1 ? header : header.slice(0, eqIndex)).trim();
  return (
    matchesSessionCookie(name, "__Secure-authjs.session-token") ||
    matchesSessionCookie(name, "authjs.session-token")
  );
}

function isSessionCookieDeletionHeader(header: string) {
  return /(?:^|;\s*)max-age=0(?:;|$)/i.test(header);
}

export function isSessionCookieDeletionOnly(response: Response): boolean {
  const sessionCookies = response.headers
    .getSetCookie()
    .filter(isSessionSetCookieHeader);
  return (
    sessionCookies.length > 0 &&
    sessionCookies.every(isSessionCookieDeletionHeader)
  );
}

export function stripSessionSetCookies(response: Response): Response {
  const setCookies = response.headers.getSetCookie();
  if (setCookies.length === 0) {
    return response;
  }

  const kept = setCookies.filter((header) => !isSessionSetCookieHeader(header));

  if (kept.length === setCookies.length) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.delete("set-cookie");
  for (const cookie of kept) {
    headers.append("set-cookie", cookie);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export async function isSupersededSessionRequest(
  request: NextRequest
): Promise<boolean> {
  const token = await decodeSessionRequestToken(request);
  if (!token || token.error) {
    return false;
  }
  return isSupersededRefreshToken(token.refreshToken);
}

export async function isRotatedSessionRequest(
  request: NextRequest
): Promise<boolean> {
  const token = await decodeSessionRequestToken(request);
  if (!token || token.error) {
    return false;
  }
  return hasRotatedRefreshToken(token.refreshToken);
}

async function decodeSessionRequestToken(
  request: NextRequest
): Promise<JWT | null> {
  const secret = resolveAuthSecret();
  if (!secret) {
    return null;
  }

  const secure = resolveUseSecureCookies(request);
  const baseName = secure
    ? "__Secure-authjs.session-token"
    : "authjs.session-token";
  const existing = readSessionCookie(request, baseName);
  if (!existing) {
    return null;
  }

  try {
    return await decode({
      token: existing.value,
      secret,
      salt: baseName,
    });
  } catch {
    return null;
  }
}

export async function resolveUnavailableSessionResponse(
  request: NextRequest,
  response: Response,
  outcome: { unavailable: boolean; rotatedToken?: JWT }
): Promise<Response | null> {
  if (!outcome.unavailable) return null;

  const stripped = stripSessionSetCookies(response);
  if (!outcome.rotatedToken) {
    return stripped;
  }

  const secret = resolveAuthSecret();
  if (!secret) return stripped;

  const secure = resolveUseSecureCookies(request);
  const baseName = secure
    ? "__Secure-authjs.session-token"
    : "authjs.session-token";
  const existing = readSessionCookie(request, baseName);

  const encoded = await encode({
    token: outcome.rotatedToken,
    secret,
    salt: baseName,
    maxAge: SESSION_MAX_AGE_SECONDS,
  });
  const nextChunks = chunkSessionToken(baseName, encoded);
  const nextNames = new Set(nextChunks.map((chunk) => chunk.name));
  const expires = new Date(Date.now() + SESSION_MAX_AGE_SECONDS * 1000);
  const baseCookieOptions: SessionCookieMutation["options"] = {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure,
  };

  const merged = new NextResponse(stripped.body, {
    status: stripped.status,
    statusText: stripped.statusText,
    headers: stripped.headers,
  });
  for (const name of existing?.names ?? []) {
    if (!nextNames.has(name)) {
      merged.cookies.set(name, "", { ...baseCookieOptions, maxAge: 0 });
    }
  }
  for (const chunk of nextChunks) {
    merged.cookies.set(chunk.name, chunk.value, {
      ...baseCookieOptions,
      expires,
    });
  }
  return merged;
}

export async function syncSessionCookieInProxy(
  request: NextRequest,
  requestHeaders: Headers
): Promise<SessionCookieMutation[] | null> {
  if (isAuthLifecyclePath(request.nextUrl.pathname)) {
    return null;
  }

  const secret = resolveAuthSecret();
  if (!secret) {
    return null;
  }

  const secure = resolveUseSecureCookies(request);
  const baseName = secure
    ? "__Secure-authjs.session-token"
    : "authjs.session-token";
  const existing = readSessionCookie(request, baseName);
  if (!existing) {
    return null;
  }

  let token: JWT | null = null;
  try {
    token = await decode({
      token: existing.value,
      secret,
      salt: baseName,
    });
  } catch {
    return null;
  }

  if (!token) {
    return null;
  }

  const baseCookieOptions = {
    httpOnly: true as const,
    sameSite: "lax" as const,
    path: "/" as const,
    secure,
  };

  const clearExistingCookies = () =>
    existing.names.map((name) => ({
      name,
      value: "",
      options: { ...baseCookieOptions, maxAge: 0 },
    }));

  const missingSessionId = !token.authNeiSessionId?.trim();
  const alreadyInvalid =
    Boolean(token.error) ||
    missingSessionId ||
    isRefreshTokenRevoked(token.refreshToken);
  const superseded =
    !alreadyInvalid && isSupersededRefreshToken(token.refreshToken);

  if (alreadyInvalid || superseded) {
    rewriteRequestCookieHeader(requestHeaders, baseName, []);
    if (superseded) {
      return null;
    }
    return clearExistingCookies();
  }

  let didRefresh = needsProviderTokenRefresh(token);
  let activeToken: JWT = didRefresh
    ? await refreshProviderToken(token)
    : token;

  const encodePersistedCookies = async (
    nextToken: JWT
  ): Promise<SessionCookieMutation[]> => {
    const encoded = await encode({
      token: nextToken,
      secret,
      salt: baseName,
      maxAge: SESSION_MAX_AGE_SECONDS,
    });
    const nextChunks = chunkSessionToken(baseName, encoded);
    const nextNames = new Set(nextChunks.map((chunk) => chunk.name));
    const expires = new Date(Date.now() + SESSION_MAX_AGE_SECONDS * 1000);
    return [
      ...existing.names
        .filter((name) => !nextNames.has(name))
        .map((name) => ({
          name,
          value: "",
          options: { ...baseCookieOptions, maxAge: 0 },
        })),
      ...nextChunks.map((chunk) => ({
        name: chunk.name,
        value: chunk.value,
        options: { ...baseCookieOptions, expires },
      })),
    ];
  };

  if (activeToken.error) {
    rewriteRequestCookieHeader(requestHeaders, baseName, []);
    if (activeToken.error === "RefreshAccessTokenTransientError") {
      if (
        activeToken.refreshToken &&
        activeToken.refreshToken !== token.refreshToken
      ) {
        return encodePersistedCookies({ ...activeToken, error: undefined });
      }
      return null;
    }
    if (hasRotatedRefreshToken(token.refreshToken)) {
      return null;
    }
    return clearExistingCookies();
  }

  let sessionStatus = await checkAuthNeiSession(
    activeToken.authNeiSessionId,
    activeToken.accessToken
  );

  // If an unrefreshed access token received 401 (e.g. clock skew or early expiry),
  // attempt one refresh before concluding that the AuthNEI session has ended.
  if (
    sessionStatus === "unauthorized" &&
    !didRefresh &&
    token.refreshToken &&
    !isRefreshTokenRevoked(token.refreshToken) &&
    !hasRotatedRefreshToken(token.refreshToken)
  ) {
    didRefresh = true;
    activeToken = await refreshProviderToken(token);
    if (activeToken.error) {
      rewriteRequestCookieHeader(requestHeaders, baseName, []);
      if (activeToken.error === "RefreshAccessTokenTransientError") {
        if (
          activeToken.refreshToken &&
          activeToken.refreshToken !== token.refreshToken
        ) {
          return encodePersistedCookies({ ...activeToken, error: undefined });
        }
        return null;
      }
      if (hasRotatedRefreshToken(token.refreshToken)) {
        return null;
      }
      return clearExistingCookies();
    }
    sessionStatus = await checkAuthNeiSession(
      activeToken.authNeiSessionId,
      activeToken.accessToken
    );
  }

  if (sessionStatus === "ended" || sessionStatus === "unauthorized") {
    rewriteRequestCookieHeader(requestHeaders, baseName, []);
    if (hasRotatedRefreshToken(activeToken.refreshToken)) {
      return null;
    }
    return clearExistingCookies();
  }

  if (sessionStatus === "active") {
    markRequestSessionVerified(
      requestHeaders.get("x-request-id"),
      activeToken.authNeiSessionId,
      activeToken.accessToken
    );
  }

  if (!didRefresh) {
    if (sessionStatus === "unavailable") {
      rewriteRequestCookieHeader(requestHeaders, baseName, []);
    }
    return null;
  }

  const encoded = await encode({
    token: activeToken,
    secret,
    salt: baseName,
    maxAge: SESSION_MAX_AGE_SECONDS,
  });
  const nextChunks = chunkSessionToken(baseName, encoded);
  const nextNames = new Set(nextChunks.map((chunk) => chunk.name));
  const expires = new Date(Date.now() + SESSION_MAX_AGE_SECONDS * 1000);

  const mutations: SessionCookieMutation[] = [
    ...existing.names
      .filter((name) => !nextNames.has(name))
      .map((name) => ({
        name,
        value: "",
        options: { ...baseCookieOptions, maxAge: 0 },
      })),
    ...nextChunks.map((chunk) => ({
      name: chunk.name,
      value: chunk.value,
      options: { ...baseCookieOptions, expires },
    })),
  ];

  rewriteRequestCookieHeader(
    requestHeaders,
    baseName,
    sessionStatus === "unavailable" ? [] : nextChunks
  );
  return mutations;
}
