import { NextRequest } from "next/server";
import { decode, encode, type JWT } from "next-auth/jwt";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  resetRefreshStateForTests,
  revokeProviderRefreshToken,
} from "@/lib/auth-refresh";

import { syncSessionCookieInProxy } from "./session-cookie";

const TEST_SECRET = "unit-test-auth-secret-at-least-32-chars-long";
const ROLE_CLAIM = "urn:zitadel:iam:org:project:global:roles";

async function encodeSessionCookie(token: JWT, cookieName: string) {
  return encode({
    token,
    secret: TEST_SECRET,
    salt: cookieName,
  });
}

function makeToken(overrides: Partial<JWT> = {}): JWT {
  return {
    sub: "user-1",
    localUserId: "user-1",
    zitadelSub: "zitadel-sub-1",
    email: "student@example.test",
    name: "Student",
    accessToken: "at-1",
    accessTokenExpiresAt: Date.now() - 1_000,
    refreshToken: "rt-1",
    idToken: "id-1",
    idTokenHint: "id-1",
    authNeiRoles: ["admin"],
    authNeiSessionId: "session-1",
    role: "ADMIN",
    ...overrides,
  };
}

beforeEach(() => {
  resetRefreshStateForTests();
  vi.stubEnv("AUTH_SECRET", TEST_SECRET);
  vi.stubEnv("AUTH_ISSUER_URL", "https://auth.example.test");
  vi.stubEnv("AUTH_CLIENT_ID", "client-id");
  vi.stubEnv("AUTH_CLIENT_SECRET", "client-secret");
  vi.stubEnv("AUTH_ROLE_CLAIM", ROLE_CLAIM);
  vi.stubEnv("AUTH_URL", "");
  vi.stubEnv("NEXTAUTH_URL", "");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetRefreshStateForTests();
});

describe("syncSessionCookieInProxy", () => {
  test("skips auth lifecycle routes without refreshing", async () => {
    const cookieName = "__Secure-authjs.session-token";
    const raw = await encodeSessionCookie(makeToken(), cookieName);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    for (const path of [
      "/api/auth/session",
      "/api/auth/signout",
      "/api/logout-url",
      "/api/logout/callback",
    ]) {
      const request = new NextRequest(`https://unclassed.example.test${path}`, {
        headers: { cookie: `${cookieName}=${raw}` },
      });
      const headers = new Headers(request.headers);
      expect(await syncSessionCookieInProxy(request, headers)).toBeNull();
    }

    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("does nothing when the access token is still fresh and AuthNEI session is active", async () => {
    const cookieName = "authjs.session-token";
    const raw = await encodeSessionCookie(
      makeToken({ accessTokenExpiresAt: Date.now() + 5 * 60_000 }),
      cookieName
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ session: { id: "session-1" } }));
    vi.stubGlobal("fetch", fetchMock);

    const request = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: `${cookieName}=${raw}` },
    });
    const headers = new Headers(request.headers);

    expect(await syncSessionCookieInProxy(request, headers)).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://auth.example.test/v2/sessions/session-1",
      expect.objectContaining({
        headers: { Authorization: "Bearer at-1" },
      })
    );
  });

  test("refreshes an expired cookie, updates response Set-Cookie and forwarded Cookie header", async () => {
    const cookieName = "__Secure-authjs.session-token";
    const raw = await encodeSessionCookie(makeToken(), cookieName);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            access_token: "at-2",
            expires_in: 600,
            refresh_token: "rt-2",
            id_token: "id-2",
          })
        )
        .mockResolvedValueOnce(
          Response.json({
            sub: "zitadel-sub-1",
            email_verified: true,
          })
        )
        .mockResolvedValueOnce(Response.json({ session: { id: "session-1" } }))
    );

    const request = new NextRequest("https://unclassed.example.test/dashboard", {
      headers: {
        cookie: `theme=dark; ${cookieName}=${raw}; authjs.csrf-token=csrf-123`,
      },
    });
    const headers = new Headers(request.headers);

    const mutations = await syncSessionCookieInProxy(request, headers);

    expect(mutations).toHaveLength(1);
    expect(mutations![0].name).toBe(cookieName);
    expect(mutations![0].options).toMatchObject({
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: true,
    });
    expect(mutations![0].options.expires).toBeInstanceOf(Date);

    // Unrelated cookies stay intact and the forwarded session cookie matches the new JWT.
    const forwardedCookie = headers.get("cookie") ?? "";
    expect(forwardedCookie).toContain("theme=dark");
    expect(forwardedCookie).toContain("authjs.csrf-token=csrf-123");
    expect(forwardedCookie).toContain(`${cookieName}=${mutations![0].value}`);

    const decoded = await decode({
      token: mutations![0].value,
      secret: TEST_SECRET,
      salt: cookieName,
    });
    expect(decoded).toMatchObject({
      accessToken: "at-2",
      refreshToken: "rt-2",
      idToken: "id-2",
      idTokenHint: "id-2",
      authNeiRoles: [],
      role: "USER",
    });
  });

  test("clears session cookies from browser and forwarded request when refresh fails", async () => {
    const cookieName = "authjs.session-token";
    const raw = await encodeSessionCookie(makeToken(), cookieName);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ error: "invalid_grant" }, { status: 400 })
        )
    );

    const request = new NextRequest("http://localhost:3000/api/matches", {
      headers: { cookie: `theme=dark; ${cookieName}=${raw}` },
    });
    const headers = new Headers(request.headers);

    const mutations = await syncSessionCookieInProxy(request, headers);

    expect(mutations).toEqual([
      {
        name: cookieName,
        value: "",
        options: {
          httpOnly: true,
          sameSite: "lax",
          path: "/",
          secure: false,
          maxAge: 0,
        },
      },
    ]);
    expect(headers.get("cookie")).toBe("theme=dark");
  });

  test("handles chunked cookies across growth, shrinkage, and revocation cleanup", async () => {
    const cookieName = "authjs.session-token";
    const largeIdToken = "x".repeat(4_500);
    const initialToken = await encodeSessionCookie(
      makeToken({ idToken: largeIdToken, idTokenHint: largeIdToken }),
      cookieName
    );
    expect(initialToken.length).toBeGreaterThan(3_936);

    const chunk0 = initialToken.slice(0, 3_936);
    const chunk1 = initialToken.slice(3_936);

    // Growth: unchunked cookie grows past 3936 bytes into chunked cookies and clears baseName.
    const smallToken = await encodeSessionCookie(makeToken(), cookieName);
    expect(smallToken.length).toBeLessThanOrEqual(3_936);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            access_token: "at-grow",
            expires_in: 600,
            refresh_token: "rt-grow",
            id_token: largeIdToken,
          })
        )
        .mockResolvedValueOnce(
          Response.json({ sub: "zitadel-sub-1", email_verified: true })
        )
        .mockResolvedValueOnce(Response.json({ session: { id: "session-1" } }))
    );
    const growRequest = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: `${cookieName}=${smallToken}` },
    });
    const growHeaders = new Headers(growRequest.headers);
    const growMutations = await syncSessionCookieInProxy(
      growRequest,
      growHeaders
    );
    expect(growMutations?.[0]).toMatchObject({
      name: cookieName,
      value: "",
      options: expect.objectContaining({ maxAge: 0 }),
    });
    const writtenChunks = (growMutations ?? []).slice(1);
    expect(writtenChunks.length).toBeGreaterThanOrEqual(2);
    expect(writtenChunks.map((m) => m.name)).toEqual(
      writtenChunks.map((_, index) => `${cookieName}.${index}`)
    );
    expect(growHeaders.get("cookie")).not.toContain(`${cookieName}=`);
    expect(growHeaders.get("cookie")).toContain(`${cookieName}.0=`);
    expect(growHeaders.get("cookie")).toContain(`${cookieName}.1=`);

    // Refresh shrinks the token back into a single unchunked cookie and deletes stale chunks.
    resetRefreshStateForTests();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            access_token: "at-2",
            expires_in: 600,
            refresh_token: "rt-2",
            id_token: "short-id-2",
          })
        )
        .mockResolvedValueOnce(
          Response.json({ sub: "zitadel-sub-1", email_verified: true })
        )
        .mockResolvedValueOnce(Response.json({ session: { id: "session-1" } }))
    );

    const shrinkRequest = new NextRequest("http://localhost:3000/dashboard", {
      headers: {
        cookie: `${cookieName}.0=${chunk0}; ${cookieName}.1=${chunk1}`,
      },
    });
    const shrinkHeaders = new Headers(shrinkRequest.headers);
    const shrinkMutations = await syncSessionCookieInProxy(
      shrinkRequest,
      shrinkHeaders
    );

    expect(shrinkMutations?.map((m) => [m.name, m.options.maxAge])).toEqual([
      [`${cookieName}.0`, 0],
      [`${cookieName}.1`, 0],
      [cookieName, undefined],
    ]);
    expect(shrinkHeaders.get("cookie")).not.toContain(`${cookieName}.0=`);
    expect(shrinkHeaders.get("cookie")).not.toContain(`${cookieName}.1=`);
    expect(shrinkHeaders.get("cookie")).toContain(`${cookieName}=`);

    // Revocation on a chunked cookie clears every chunk.
    resetRefreshStateForTests();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ error: "invalid_grant" }, { status: 400 })
        )
    );
    const revokeRequest = new NextRequest("http://localhost:3000/dashboard", {
      headers: {
        cookie: `${cookieName}.0=${chunk0}; ${cookieName}.1=${chunk1}`,
      },
    });
    const revokeHeaders = new Headers(revokeRequest.headers);
    const revokeMutations = await syncSessionCookieInProxy(
      revokeRequest,
      revokeHeaders
    );

    expect(revokeMutations?.map((m) => [m.name, m.options.maxAge])).toEqual([
      [`${cookieName}.0`, 0],
      [`${cookieName}.1`, 0],
    ]);
    expect(revokeHeaders.get("cookie")).toBeNull();
  });

  test("ignores invalid or tampered cookies without throwing", async () => {
    const request = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: "authjs.session-token=not-a-valid-jwe" },
    });
    const headers = new Headers(request.headers);

    expect(await syncSessionCookieInProxy(request, headers)).toBeNull();
  });

  test("rejects a fresh cookie whose refresh token was revoked during sign-out", async () => {
    const cookieName = "authjs.session-token";
    const raw = await encodeSessionCookie(
      makeToken({
        accessTokenExpiresAt: Date.now() + 5 * 60_000,
        refreshToken: "rt-signed-out",
      }),
      cookieName
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(new Response(null, { status: 200 }))
    );
    await revokeProviderRefreshToken("rt-signed-out");

    const request = new NextRequest("http://localhost:3000/api/matches", {
      headers: { cookie: `theme=dark; ${cookieName}=${raw}` },
    });
    const headers = new Headers(request.headers);

    const mutations = await syncSessionCookieInProxy(request, headers);
    expect(mutations).toEqual([
      {
        name: cookieName,
        value: "",
        options: {
          httpOnly: true,
          sameSite: "lax",
          path: "/",
          secure: false,
          maxAge: 0,
        },
      },
    ]);
    expect(headers.get("cookie")).toBe("theme=dark");
  });

  test("honors x-forwarded-proto only when AUTH_TRUST_HOST is true", async () => {
    const secureName = "__Secure-authjs.session-token";
    const plainName = "authjs.session-token";
    const secureCookie = await encodeSessionCookie(makeToken(), secureName);
    const plainCookie = await encodeSessionCookie(makeToken(), plainName);

    // Trusted proxy forwarding HTTPS selects __Secure- cookie.
    vi.stubEnv("AUTH_TRUST_HOST", "true");
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            access_token: "at-2",
            expires_in: 600,
            refresh_token: "rt-2",
          })
        )
        .mockResolvedValueOnce(
          Response.json({ sub: "zitadel-sub-1", email_verified: true })
        )
        .mockResolvedValueOnce(Response.json({ session: { id: "session-1" } }))
    );
    const trustedReq = new NextRequest("http://internal-app:3000/dashboard", {
      headers: {
        "x-forwarded-proto": "https",
        cookie: `${secureName}=${secureCookie}`,
      },
    });
    const trustedHeaders = new Headers(trustedReq.headers);
    const trustedMutations = await syncSessionCookieInProxy(
      trustedReq,
      trustedHeaders
    );
    expect(trustedMutations?.[0]).toMatchObject({
      name: secureName,
      options: expect.objectContaining({ secure: true }),
    });

    // Untrusted x-forwarded-proto: https over HTTP is ignored and uses non-secure cookie.
    resetRefreshStateForTests();
    vi.stubEnv("AUTH_TRUST_HOST", "false");
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            access_token: "at-3",
            expires_in: 600,
            refresh_token: "rt-3",
          })
        )
        .mockResolvedValueOnce(
          Response.json({ sub: "zitadel-sub-1", email_verified: true })
        )
        .mockResolvedValueOnce(Response.json({ session: { id: "session-1" } }))
    );
    const untrustedReq = new NextRequest("http://localhost:3000/dashboard", {
      headers: {
        "x-forwarded-proto": "https",
        cookie: `${plainName}=${plainCookie}`,
      },
    });
    const untrustedHeaders = new Headers(untrustedReq.headers);
    const untrustedMutations = await syncSessionCookieInProxy(
      untrustedReq,
      untrustedHeaders
    );
    expect(untrustedMutations?.[0]).toMatchObject({
      name: plainName,
      options: expect.objectContaining({ secure: false }),
    });
  });

  test("falls back to NEXTAUTH_URL/NEXTAUTH_SECRET when AUTH_* is empty and deduplicates duplicate cookie names", async () => {
    const secureName = "__Secure-authjs.session-token";
    const secureCookie = await encodeSessionCookie(makeToken(), secureName);
    vi.stubEnv("AUTH_URL", "");
    vi.stubEnv("NEXTAUTH_URL", "https://unclassed.example.test");
    vi.stubEnv("AUTH_SECRET", "");
    vi.stubEnv("NEXTAUTH_SECRET", TEST_SECRET);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            access_token: "at-2",
            expires_in: 600,
            refresh_token: "rt-2",
          })
        )
        .mockResolvedValueOnce(
          Response.json({ sub: "zitadel-sub-1", email_verified: true })
        )
        .mockResolvedValueOnce(Response.json({ session: { id: "session-1" } }))
    );

    const request = new NextRequest("http://localhost:3000/dashboard", {
      headers: {
        cookie: `${secureName}=${secureCookie}; ${secureName}=stale-duplicate`,
      },
    });
    const headers = new Headers(request.headers);
    const mutations = await syncSessionCookieInProxy(request, headers);

    expect(mutations).toHaveLength(1);
    expect(mutations?.[0]).toMatchObject({
      name: secureName,
      options: expect.objectContaining({ secure: true }),
    });
  });

  test("preserves whitespace in AUTH_SECRET verbatim and honors empty first duplicate cookie", async () => {
    const paddedSecret = `  ${TEST_SECRET}  `;
    const cookieName = "authjs.session-token";
    const paddedCookie = await encode({
      token: makeToken(),
      secret: paddedSecret,
      salt: cookieName,
    });
    vi.stubEnv("AUTH_SECRET", paddedSecret);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            access_token: "at-2",
            expires_in: 600,
            refresh_token: "rt-2",
          })
        )
        .mockResolvedValueOnce(
          Response.json({ sub: "zitadel-sub-1", email_verified: true })
        )
        .mockResolvedValueOnce(Response.json({ session: { id: "session-1" } }))
    );

    const request = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: `${cookieName}=${paddedCookie}` },
    });
    const headers = new Headers(request.headers);
    const mutations = await syncSessionCookieInProxy(request, headers);
    expect(mutations).toHaveLength(1);
    const decoded = await decode({
      token: mutations![0].value,
      secret: paddedSecret,
      salt: cookieName,
    });
    expect(decoded?.refreshToken).toBe("rt-2");

    // First empty duplicate cookie takes precedence, matching @auth/core cookie.parse.
    const emptyFirstReq = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: `${cookieName}=; ${cookieName}=${paddedCookie}` },
    });
    expect(
      await syncSessionCookieInProxy(emptyFirstReq, new Headers(emptyFirstReq.headers))
    ).toBeNull();
  });

  test("rejects a delayed superseded predecessor locally without clearing the browser's newer cookie", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
    try {
      const cookieName = "authjs.session-token";
      const oldCookie = await encodeSessionCookie(makeToken(), cookieName);
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            access_token: "at-2",
            expires_in: 600,
            refresh_token: "rt-2",
          })
        )
        .mockResolvedValueOnce(
          Response.json({ sub: "zitadel-sub-1", email_verified: true })
        )
        .mockResolvedValueOnce(Response.json({ session: { id: "session-1" } }));
      vi.stubGlobal("fetch", fetchMock);

      const firstReq = new NextRequest("http://localhost:3000/dashboard", {
        headers: { cookie: `${cookieName}=${oldCookie}` },
      });
      const firstMutations = await syncSessionCookieInProxy(
        firstReq,
        new Headers(firstReq.headers)
      );
      expect(firstMutations).toHaveLength(1);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // Advance past the 15s grace window and submit a late request with oldCookie.
      vi.advanceTimersByTime(16_000);
      const lateReq = new NextRequest("http://localhost:3000/api/matches", {
        headers: { cookie: `theme=dark; ${cookieName}=${oldCookie}` },
      });
      const lateHeaders = new Headers(lateReq.headers);
      const lateMutations = await syncSessionCookieInProxy(lateReq, lateHeaders);

      // Fails closed on the stale request without calling provider or emitting Max-Age=0.
      expect(lateHeaders.get("cookie")).toBe("theme=dark");
      expect(lateMutations).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  test("clears browser cookie with Max-Age=0 when provider rotates token but userinfo returns 401", async () => {
    const cookieName = "authjs.session-token";
    const expiredCookie = await encodeSessionCookie(makeToken(), cookieName);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            access_token: "at-2",
            expires_in: 600,
            refresh_token: "rt-2",
          })
        )
        .mockResolvedValueOnce(new Response(null, { status: 401 }))
    );

    const req = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: `theme=dark; ${cookieName}=${expiredCookie}` },
    });
    const headers = new Headers(req.headers);
    const mutations = await syncSessionCookieInProxy(req, headers);

    expect(headers.get("cookie")).toBe("theme=dark");
    expect(mutations).toEqual([
      {
        name: cookieName,
        value: "",
        options: {
          httpOnly: true,
          sameSite: "lax",
          path: "/",
          secure: false,
          maxAge: 0,
        },
      },
    ]);
  });

  test("clears browser cookie and forwarded header when AuthNEI global logout ended the session", async () => {
    const cookieName = "authjs.session-token";
    const freshCookie = await encodeSessionCookie(
      makeToken({ accessTokenExpiresAt: Date.now() + 5 * 60_000 }),
      cookieName
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 }))
    );

    const req = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: `theme=dark; ${cookieName}=${freshCookie}` },
    });
    const headers = new Headers(req.headers);
    const mutations = await syncSessionCookieInProxy(req, headers);

    expect(headers.get("cookie")).toBe("theme=dark");
    expect(mutations).toEqual([
      {
        name: cookieName,
        value: "",
        options: {
          httpOnly: true,
          sameSite: "lax",
          path: "/",
          secure: false,
          maxAge: 0,
        },
      },
    ]);
  });

  test("fails closed without wiping browser cookie when AuthNEI session check is temporarily unavailable", async () => {
    const cookieName = "authjs.session-token";
    const freshCookie = await encodeSessionCookie(
      makeToken({ accessTokenExpiresAt: Date.now() + 5 * 60_000 }),
      cookieName
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
    );

    const req = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: `theme=dark; ${cookieName}=${freshCookie}` },
    });
    const headers = new Headers(req.headers);
    const mutations = await syncSessionCookieInProxy(req, headers);

    expect(headers.get("cookie")).toBe("theme=dark");
    expect(mutations).toBeNull();
  });

  test("clears legacy session cookies that lack authNeiSessionId", async () => {
    const cookieName = "authjs.session-token";
    const legacyCookie = await encodeSessionCookie(
      makeToken({
        accessTokenExpiresAt: Date.now() + 5 * 60_000,
        authNeiSessionId: undefined,
      }),
      cookieName
    );
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const req = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: `${cookieName}=${legacyCookie}` },
    });
    const headers = new Headers(req.headers);
    const mutations = await syncSessionCookieInProxy(req, headers);

    expect(headers.get("cookie")).toBeNull();
    expect(mutations).toHaveLength(1);
    expect(mutations![0].options.maxAge).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("persists rotated cookie while failing closed when session check is unavailable after refresh", async () => {
    const cookieName = "authjs.session-token";
    const expiredCookie = await encodeSessionCookie(makeToken(), cookieName);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            access_token: "at-2",
            expires_in: 600,
            refresh_token: "rt-2",
          })
        )
        .mockResolvedValueOnce(
          Response.json({ sub: "zitadel-sub-1", email_verified: true })
        )
        .mockResolvedValueOnce(new Response(null, { status: 503 }))
    );

    const req = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: `theme=dark; ${cookieName}=${expiredCookie}` },
    });
    const headers = new Headers(req.headers);
    const mutations = await syncSessionCookieInProxy(req, headers);

    expect(headers.get("cookie")).toBe("theme=dark");
    expect(mutations).toHaveLength(1);
    expect(mutations![0].options.maxAge).toBeUndefined();
    const decoded = await decode({
      token: mutations![0].value,
      secret: TEST_SECRET,
      salt: cookieName,
    });
    expect(decoded?.refreshToken).toBe("rt-2");
  });

  test("retries token refresh when an unrefreshed access token receives 401 from /v2/sessions", async () => {
    const cookieName = "authjs.session-token";
    const freshCookie = await encodeSessionCookie(
      makeToken({ accessTokenExpiresAt: Date.now() + 5 * 60_000 }),
      cookieName
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(
        Response.json({
          access_token: "at-2",
          expires_in: 600,
          refresh_token: "rt-2",
        })
      )
      .mockResolvedValueOnce(
        Response.json({ sub: "zitadel-sub-1", email_verified: true })
      )
      .mockResolvedValueOnce(Response.json({ session: { id: "session-1" } }));
    vi.stubGlobal("fetch", fetchMock);

    const req = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: `${cookieName}=${freshCookie}` },
    });
    const headers = new Headers(req.headers);
    const mutations = await syncSessionCookieInProxy(req, headers);

    expect(mutations).toHaveLength(1);
    expect(mutations![0].options.maxAge).toBeUndefined();
    expect(headers.get("cookie")).toContain(`${cookieName}=${mutations![0].value}`);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  test("protects a recovered cookie from delayed predecessor requests after a UserInfo outage", async () => {
    const cookieName = "authjs.session-token";
    const expiredCookie = await encodeSessionCookie(makeToken(), cookieName);
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ access_token: "at-2", expires_in: 600, refresh_token: "rt-2" }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const req = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: `${cookieName}=${expiredCookie}` },
    });

    const result = await syncSessionCookieInProxy(req, new Headers(req.headers));
    const persisted = await decode({ token: result![0].value, secret: TEST_SECRET, salt: cookieName });
    expect(persisted?.refreshToken).toBe("rt-2");

    const delayedHeaders = new Headers(req.headers);
    expect(await syncSessionCookieInProxy(req, delayedHeaders)).toBeNull();
    expect(delayedHeaders.get("cookie")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("preserves browser cookie when scheduled token refresh fails with transient 503", async () => {
    const cookieName = "authjs.session-token";
    const expiredCookie = await encodeSessionCookie(makeToken(), cookieName);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
    );

    const req = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: `theme=dark; ${cookieName}=${expiredCookie}` },
    });
    const headers = new Headers(req.headers);
    const mutations = await syncSessionCookieInProxy(req, headers);

    expect(headers.get("cookie")).toBe("theme=dark");
    expect(mutations).toBeNull();
  });

  test("does not clear newer rotated cookie when a delayed predecessor check receives 401 inside the 15s grace window", async () => {
    const cookieName = "authjs.session-token";
    const oldToken = makeToken({
      accessToken: "at-1",
      accessTokenExpiresAt: Date.now() + 5 * 60_000,
      refreshToken: "rt-1",
    });
    const oldCookie = await encodeSessionCookie(oldToken, cookieName);

    let resolveDelayedCheck!: (res: Response) => void;
    const delayedCheck = new Promise<Response>((resolve) => {
      resolveDelayedCheck = resolve;
    });

    const fetchMock = vi
      .fn()
      // Request A starts checking oldToken's session and stalls.
      .mockReturnValueOnce(delayedCheck)
      // Request B rotates oldToken -> rt-2 cleanly inside the grace window.
      .mockResolvedValueOnce(
        Response.json({
          access_token: "at-2",
          expires_in: 600,
          refresh_token: "rt-2",
        })
      )
      .mockResolvedValueOnce(
        Response.json({ sub: "zitadel-sub-1", email_verified: true })
      )
      .mockResolvedValueOnce(Response.json({ session: { id: "session-1" } }));
    vi.stubGlobal("fetch", fetchMock);

    const reqA = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: `theme=dark; ${cookieName}=${oldCookie}` },
    });
    const headersA = new Headers(reqA.headers);
    const promiseA = syncSessionCookieInProxy(reqA, headersA);

    // Meanwhile, Request B triggers rotation on the same refresh token (rt-1 -> rt-2).
    const expiredOldCookie = await encodeSessionCookie(
      makeToken({ refreshToken: "rt-1" }),
      cookieName
    );
    const reqB = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: `${cookieName}=${expiredOldCookie}` },
    });
    const mutationsB = await syncSessionCookieInProxy(
      reqB,
      new Headers(reqB.headers)
    );
    expect(mutationsB).toHaveLength(1);

    // Now Request A's delayed check on at-1 returns 401 while still inside the 15s grace window.
    resolveDelayedCheck(new Response(null, { status: 401 }));
    const mutationsA = await promiseA;

    expect(headersA.get("cookie")).toBe("theme=dark");
    expect(mutationsA).toBeNull();
  });

  test("clears browser cookie when scheduled refresh succeeds and /v2/sessions returns 404", async () => {
    const cookieName = "authjs.session-token";
    const expiredCookie = await encodeSessionCookie(makeToken(), cookieName);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            access_token: "at-2",
            expires_in: 600,
            refresh_token: "rt-2",
          })
        )
        .mockResolvedValueOnce(
          Response.json({ sub: "zitadel-sub-1", email_verified: true })
        )
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
    );

    const req = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: `theme=dark; ${cookieName}=${expiredCookie}` },
    });
    const headers = new Headers(req.headers);
    const mutations = await syncSessionCookieInProxy(req, headers);

    expect(headers.get("cookie")).toBe("theme=dark");
    expect(mutations).toHaveLength(1);
    expect(mutations![0].options.maxAge).toBe(0);
  });

  test("clears browser cookie on global logout within 15s of a non-rotating refresh", async () => {
    const cookieName = "authjs.session-token";
    const expiredCookie = await encodeSessionCookie(makeToken(), cookieName);
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            access_token: "at-2",
            expires_in: 600,
            refresh_token: "rt-1",
          })
        )
        .mockResolvedValueOnce(
          Response.json({ sub: "zitadel-sub-1", email_verified: true })
        )
        .mockResolvedValueOnce(Response.json({ session: { id: "session-1" } }))
        .mockResolvedValueOnce(new Response(null, { status: 404 }))
    );

    const firstReq = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: `${cookieName}=${expiredCookie}` },
    });
    const firstMutations = await syncSessionCookieInProxy(
      firstReq,
      new Headers(firstReq.headers)
    );
    expect(firstMutations).toHaveLength(1);

    const secondReq = new NextRequest("http://localhost:3000/dashboard", {
      headers: {
        cookie: `theme=dark; ${cookieName}=${firstMutations![0].value}`,
      },
    });
    const secondHeaders = new Headers(secondReq.headers);
    const secondMutations = await syncSessionCookieInProxy(
      secondReq,
      secondHeaders
    );

    expect(secondHeaders.get("cookie")).toBe("theme=dark");
    expect(secondMutations).toHaveLength(1);
    expect(secondMutations![0].options.maxAge).toBe(0);
  });
});
