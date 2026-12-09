import { NextRequest } from "next/server";
import { decode, encode, type JWT } from "next-auth/jwt";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import { resetRefreshStateForTests } from "@/lib/auth-refresh";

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

  test("does nothing when the access token is still fresh", async () => {
    const cookieName = "authjs.session-token";
    const raw = await encodeSessionCookie(
      makeToken({ accessTokenExpiresAt: Date.now() + 5 * 60_000 }),
      cookieName
    );
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const request = new NextRequest("http://localhost:3000/dashboard", {
      headers: { cookie: `${cookieName}=${raw}` },
    });
    const headers = new Headers(request.headers);

    expect(await syncSessionCookieInProxy(request, headers)).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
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

    // Refresh shrinks the token back into a single unchunked cookie and deletes stale chunks.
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
});
