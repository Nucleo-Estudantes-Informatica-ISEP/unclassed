import type { NextRequest } from "next/server";
import { decode, encode, type JWT } from "next-auth/jwt";

import {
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
  const envUrl = process.env.AUTH_URL ?? process.env.NEXTAUTH_URL;
  if (envUrl) {
    try {
      return new URL(envUrl).protocol === "https:";
    } catch {
      // Fall through to request protocol detection when env URL is malformed.
    }
  }

  const forwardedProto = request.headers
    .get("x-forwarded-proto")
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (forwardedProto === "https" || forwardedProto === "https:") return true;
  if (forwardedProto === "http" || forwardedProto === "http:") return false;

  return request.nextUrl.protocol === "https:";
}

function matchesSessionCookie(name: string, baseName: string) {
  if (name === baseName) return true;
  if (!name.startsWith(`${baseName}.`)) return false;
  const suffix = name.slice(baseName.length + 1);
  return /^\d+$/.test(suffix);
}

function readSessionCookie(request: NextRequest, baseName: string) {
  const matched = request.cookies
    .getAll()
    .filter(
      (cookie) =>
        matchesSessionCookie(cookie.name, baseName) && cookie.value.length > 0
    );

  if (matched.length === 0) {
    return null;
  }

  const sorted = [...matched].sort((a, b) => {
    const aIndex =
      a.name === baseName ? -1 : Number.parseInt(a.name.slice(baseName.length + 1), 10);
    const bIndex =
      b.name === baseName ? -1 : Number.parseInt(b.name.slice(baseName.length + 1), 10);
    return aIndex - bIndex;
  });

  return {
    names: sorted.map((cookie) => cookie.name),
    value: sorted.map((cookie) => cookie.value).join(""),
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

export async function syncSessionCookieInProxy(
  request: NextRequest,
  requestHeaders: Headers
): Promise<SessionCookieMutation[] | null> {
  if (isAuthLifecyclePath(request.nextUrl.pathname)) {
    return null;
  }

  const secret = process.env.AUTH_SECRET ?? process.env.NEXTAUTH_SECRET;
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

  const alreadyErrored = Boolean(token.error);
  if (!alreadyErrored && !needsProviderTokenRefresh(token)) {
    return null;
  }

  const refreshed = alreadyErrored
    ? { ...token, error: "RefreshAccessTokenError" as const }
    : await refreshProviderToken(token);

  const baseCookieOptions = {
    httpOnly: true as const,
    sameSite: "lax" as const,
    path: "/" as const,
    secure,
  };

  if (refreshed.error) {
    rewriteRequestCookieHeader(requestHeaders, baseName, []);
    return existing.names.map((name) => ({
      name,
      value: "",
      options: { ...baseCookieOptions, maxAge: 0 },
    }));
  }

  const encoded = await encode({
    token: refreshed,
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

  rewriteRequestCookieHeader(requestHeaders, baseName, nextChunks);
  return mutations;
}
