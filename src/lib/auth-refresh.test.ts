import type { JWT } from "next-auth/jwt";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  computeAccessTokenRefreshAt,
  evictRefreshTokenCache,
  isRefreshTokenRevoked,
  needsProviderTokenRefresh,
  REFRESH_GRACE_MS,
  REFRESH_SKEW_MS,
  refreshProviderToken,
  resetRefreshStateForTests,
  revokeProviderRefreshToken,
} from "./auth-refresh";

const ROLE_CLAIM = "urn:zitadel:iam:org:project:global:roles";
const BASE_CONFIG = {
  issuer: "https://auth.example.test",
  clientId: "client-id",
  clientSecret: "client-secret",
  roleClaim: ROLE_CLAIM,
  debug: false,
};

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
  vi.useRealTimers();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetRefreshStateForTests();
});

describe("needsProviderTokenRefresh", () => {
  test("returns false when access token is still beyond skew window", () => {
    const now = 1_000_000;
    expect(
      needsProviderTokenRefresh(
        makeToken({ accessTokenExpiresAt: now + REFRESH_SKEW_MS + 1 }),
        now
      )
    ).toBe(false);
  });

  test("returns true within skew window or when expiry is missing", () => {
    const now = 1_000_000;
    expect(
      needsProviderTokenRefresh(
        makeToken({ accessTokenExpiresAt: now + REFRESH_SKEW_MS }),
        now
      )
    ).toBe(true);
    expect(
      needsProviderTokenRefresh(makeToken({ accessTokenExpiresAt: undefined }), now)
    ).toBe(true);
  });

  test("returns false when token is already marked with a refresh error", () => {
    expect(
      needsProviderTokenRefresh(
        makeToken({ error: "RefreshAccessTokenError", accessTokenExpiresAt: 0 })
      )
    ).toBe(false);
  });
});

describe("refreshProviderToken", () => {
  test("rotates refresh and id tokens and updates roles from userinfo", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          access_token: "at-2",
          expires_in: 300,
          refresh_token: "rt-2",
          id_token: "id-2",
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          sub: "zitadel-sub-1",
          email_verified: true,
          [ROLE_CLAIM]: { admin: { org: "nei" } },
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    const refreshed = await refreshProviderToken(makeToken(), BASE_CONFIG);

    expect(refreshed.error).toBeUndefined();
    expect(refreshed.accessToken).toBe("at-2");
    expect(refreshed.refreshToken).toBe("rt-2");
    expect(refreshed.idToken).toBe("id-2");
    expect(refreshed.idTokenHint).toBe("id-2");
    expect(refreshed.authNeiRoles).toEqual(["admin"]);
    expect(refreshed.role).toBe("ADMIN");
    expect(refreshed.accessTokenExpiresAt).toBeGreaterThan(Date.now() + 250_000);

    const [tokenUrl, tokenInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(tokenUrl).toBe("https://auth.example.test/oauth/v2/token");
    expect(tokenInit.method).toBe("POST");
    expect(
      (tokenInit.headers as Record<string, string>).authorization
    ).toBe(`Basic ${Buffer.from("client-id:client-secret").toString("base64")}`);
    expect((tokenInit.body as URLSearchParams).get("grant_type")).toBe(
      "refresh_token"
    );
    expect((tokenInit.body as URLSearchParams).get("refresh_token")).toBe("rt-1");

    const [userinfoUrl, userinfoInit] = fetchMock.mock.calls[1] as [
      string,
      RequestInit,
    ];
    expect(userinfoUrl).toBe("https://auth.example.test/oidc/v1/userinfo");
    expect(
      (userinfoInit.headers as Record<string, string>).authorization
    ).toBe("Bearer at-2");
  });

  test("preserves existing refresh and id tokens when provider does not rotate them", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ access_token: "at-2", expires_in: 300 })
        )
        .mockResolvedValueOnce(
          Response.json({ sub: "zitadel-sub-1", email_verified: true })
        )
    );

    const refreshed = await refreshProviderToken(makeToken(), BASE_CONFIG);

    expect(refreshed.error).toBeUndefined();
    expect(refreshed.refreshToken).toBe("rt-1");
    expect(refreshed.idToken).toBe("id-1");
    expect(refreshed.idTokenHint).toBe("id-1");
  });

  test("downgrades ADMIN to USER when userinfo no longer includes admin role", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            access_token: "at-2",
            expires_in: 300,
            refresh_token: "rt-2",
          })
        )
        .mockResolvedValueOnce(
          Response.json({
            sub: "zitadel-sub-1",
            email_verified: true,
          })
        )
    );

    const refreshed = await refreshProviderToken(
      makeToken({ authNeiRoles: ["admin"], role: "ADMIN" }),
      BASE_CONFIG
    );

    expect(refreshed.error).toBeUndefined();
    expect(refreshed.authNeiRoles).toEqual([]);
    expect(refreshed.role).toBe("USER");
  });

  test("deduplicates simultaneous refreshes and reuses rotated credentials during grace window", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));

    const usedRefreshTokens = new Set<string>();
    let tokenCalls = 0;

    let releaseTokenResponse!: () => void;
    const tokenGate = new Promise<void>((resolve) => {
      releaseTokenResponse = resolve;
    });

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/oauth/v2/token")) {
        tokenCalls += 1;
        const rt = (init?.body as URLSearchParams).get("refresh_token") ?? "";
        if (usedRefreshTokens.has(rt)) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        usedRefreshTokens.add(rt);
        if (tokenCalls === 1) {
          await tokenGate;
        }
        const seq = tokenCalls + 1;
        return Response.json({
          access_token: `at-${seq}`,
          expires_in: 300,
          refresh_token: `rt-${seq}`,
          id_token: `id-${seq}`,
        });
      }

      return Response.json({
        sub: "zitadel-sub-1",
        email_verified: true,
        [ROLE_CLAIM]: { admin: {} },
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    // Three concurrent requests arrive with the same expired cookie carrying rt-1.
    const p1 = refreshProviderToken(makeToken(), BASE_CONFIG);
    const p2 = refreshProviderToken(makeToken(), BASE_CONFIG);
    const p3 = refreshProviderToken(makeToken(), BASE_CONFIG);
    releaseTokenResponse();

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(tokenCalls).toBe(1);
    for (const result of [r1, r2, r3]) {
      expect(result.error).toBeUndefined();
      expect(result.accessToken).toBe("at-2");
      expect(result.refreshToken).toBe("rt-2");
    }

    // A trailing request still carrying rt-1 within the grace window reuses rt-2 without calling the provider.
    vi.advanceTimersByTime(REFRESH_GRACE_MS - 1_000);
    const r4 = await refreshProviderToken(makeToken(), BASE_CONFIG);
    expect(tokenCalls).toBe(1);
    expect(r4.refreshToken).toBe("rt-2");
    expect(r4.accessToken).toBe("at-2");

    // Once rt-2 itself expires later, refreshing with rt-2 calls the provider and rotates to rt-3.
    vi.advanceTimersByTime(300_000);
    const r5 = await refreshProviderToken(
      makeToken({ refreshToken: "rt-2" }),
      BASE_CONFIG
    );
    expect(tokenCalls).toBe(2);
    expect(r5.error).toBeUndefined();
    expect(r5.refreshToken).toBe("rt-3");
    expect(r5.accessToken).toBe("at-3");
  });

  test("invalidates session on invalid_grant, userinfo failure, email unverified, or subject mismatch", async () => {
    const cases: Array<[string, () => ReturnType<typeof vi.fn>]> = [
      [
        "invalid_grant",
        () =>
          vi.fn().mockResolvedValueOnce(
            Response.json({ error: "invalid_grant" }, { status: 400 })
          ),
      ],
      [
        "userinfo 401",
        () =>
          vi
            .fn()
            .mockResolvedValueOnce(
              Response.json({
                access_token: "at-2",
                expires_in: 300,
                refresh_token: "rt-2",
              })
            )
            .mockResolvedValueOnce(new Response(null, { status: 401 })),
      ],
      [
        "email_verified revoked",
        () =>
          vi
            .fn()
            .mockResolvedValueOnce(
              Response.json({
                access_token: "at-2",
                expires_in: 300,
                refresh_token: "rt-2",
              })
            )
            .mockResolvedValueOnce(
              Response.json({ sub: "zitadel-sub-1", email_verified: false })
            ),
      ],
      [
        "email_verified omitted",
        () =>
          vi
            .fn()
            .mockResolvedValueOnce(
              Response.json({
                access_token: "at-2",
                expires_in: 300,
                refresh_token: "rt-2",
              })
            )
            .mockResolvedValueOnce(Response.json({ sub: "zitadel-sub-1" })),
      ],
      [
        "subject mismatch",
        () =>
          vi
            .fn()
            .mockResolvedValueOnce(
              Response.json({
                access_token: "at-2",
                expires_in: 300,
                refresh_token: "rt-2",
              })
            )
            .mockResolvedValueOnce(
              Response.json({ sub: "different-sub", email_verified: true })
            ),
      ],
      [
        "subject omitted",
        () =>
          vi
            .fn()
            .mockResolvedValueOnce(
              Response.json({
                access_token: "at-2",
                expires_in: 300,
                refresh_token: "rt-2",
              })
            )
            .mockResolvedValueOnce(Response.json({ email_verified: true })),
      ],
    ];

    for (const [label, makeFetch] of cases) {
      resetRefreshStateForTests();
      vi.stubGlobal("fetch", makeFetch());
      const onError = vi.fn();

      const result = await refreshProviderToken(makeToken(), {
        ...BASE_CONFIG,
        onError,
      });

      expect(result.error, label).toBe("RefreshAccessTokenError");
      expect(result.accessToken, label).toBeUndefined();
      expect(result.refreshToken, label).toBeUndefined();
      expect(result.authNeiRoles, label).toEqual([]);
      expect(result.role, label).toBe("USER");
      expect(onError, label).toHaveBeenCalledOnce();
    }
  });

  test("scales proactive skew for short-lived tokens so downstream auth() does not rotate twice", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));

    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({
            access_token: "at-short",
            expires_in: 20,
            refresh_token: "rt-short",
          })
        )
        .mockResolvedValueOnce(
          Response.json({ sub: "zitadel-sub-1", email_verified: true })
        )
    );

    const refreshed = await refreshProviderToken(makeToken(), BASE_CONFIG);
    expect(refreshed.error).toBeUndefined();
    expect(refreshed.accessTokenRefreshAt).toBe(
      computeAccessTokenRefreshAt(Date.now(), Date.now() + 20_000)
    );
    expect(needsProviderTokenRefresh(refreshed, Date.now())).toBe(false);
    expect(needsProviderTokenRefresh(refreshed, Date.now() + 9_999)).toBe(false);
    expect(needsProviderTokenRefresh(refreshed, Date.now() + 10_000)).toBe(true);
  });

  test("fails closed when the provider token or userinfo request times out", async () => {
    const onError = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(init.signal?.reason ?? new Error("aborted"));
            });
          })
      )
    );

    const result = await refreshProviderToken(makeToken(), {
      ...BASE_CONFIG,
      timeoutMs: 25,
      onError,
    });

    expect(result.error).toBe("RefreshAccessTokenTransientError");
    expect(onError).toHaveBeenCalledOnce();
  });

  test("invalidates session immediately when refresh token is missing", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await refreshProviderToken(
      makeToken({ refreshToken: undefined }),
      BASE_CONFIG
    );

    expect(result.error).toBe("RefreshAccessTokenError");
    expect(result.role).toBe("USER");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("revokeProviderRefreshToken", () => {
  test("evicts both active and predecessor refresh tokens and calls revocation endpoint", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          access_token: "at-2",
          expires_in: 300,
          refresh_token: "rt-2",
        })
      )
      .mockResolvedValueOnce(
        Response.json({ sub: "zitadel-sub-1", email_verified: true })
      )
      .mockResolvedValueOnce(new Response(null, { status: 200 }))
      .mockResolvedValueOnce(
        Response.json({ error: "invalid_grant" }, { status: 400 })
      );
    vi.stubGlobal("fetch", fetchMock);

    const refreshed = await refreshProviderToken(makeToken(), BASE_CONFIG);
    expect(refreshed.refreshToken).toBe("rt-2");

    await revokeProviderRefreshToken("rt-2", BASE_CONFIG);

    const [revokeUrl, revokeInit] = fetchMock.mock.calls[2] as [
      string,
      RequestInit,
    ];
    expect(revokeUrl).toBe("https://auth.example.test/oauth/v2/revoke");
    expect(revokeInit.method).toBe("POST");
    expect(
      (revokeInit.headers as Record<string, string>).authorization
    ).toBe(`Basic ${Buffer.from("client-id:client-secret").toString("base64")}`);
    expect((revokeInit.body as URLSearchParams).get("token")).toBe("rt-2");
    expect((revokeInit.body as URLSearchParams).get("token_type_hint")).toBe(
      "refresh_token"
    );

    // Replaying rt-1 after sign-out must NOT hit the grace cache; it is marked revoked locally.
    expect(isRefreshTokenRevoked("rt-1")).toBe(true);
    expect(isRefreshTokenRevoked("rt-2")).toBe(true);
    const replay = await refreshProviderToken(makeToken(), BASE_CONFIG);
    expect(replay.error).toBe("RefreshAccessTokenError");
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test("coordinates sign-out with an in-flight refresh and revokes the rotated successor", async () => {
    let releaseTokenResponse!: () => void;
    const tokenGate = new Promise<void>((resolve) => {
      releaseTokenResponse = resolve;
    });

    const revokedTokens: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/oauth/v2/token")) {
        await tokenGate;
        return Response.json({
          access_token: "at-2",
          expires_in: 300,
          refresh_token: "rt-2",
        });
      }
      if (url.endsWith("/oidc/v1/userinfo")) {
        return Response.json({ sub: "zitadel-sub-1", email_verified: true });
      }
      if (url.endsWith("/oauth/v2/revoke")) {
        revokedTokens.push(
          (init?.body as URLSearchParams).get("token") ?? ""
        );
        return new Response(null, { status: 200 });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const refreshPromise = refreshProviderToken(makeToken(), BASE_CONFIG);
    const signOutPromise = revokeProviderRefreshToken("rt-1", BASE_CONFIG);
    releaseTokenResponse();

    const [refreshed] = await Promise.all([refreshPromise, signOutPromise]);
    expect(refreshed.error).toBe("RefreshAccessTokenError");
    expect(isRefreshTokenRevoked("rt-1")).toBe(true);
    expect(isRefreshTokenRevoked("rt-2")).toBe(true);
    expect(revokedTokens).toEqual(["rt-2", "rt-1"]);
  });

  test("revokes rotated successor on concurrent sign-out even when userinfo rejects the refresh", async () => {
    let releaseTokenResponse!: () => void;
    const tokenGate = new Promise<void>((resolve) => {
      releaseTokenResponse = resolve;
    });

    const revokedTokens: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/oauth/v2/token")) {
        await tokenGate;
        return Response.json({
          access_token: "at-2",
          expires_in: 300,
          refresh_token: "rt-2",
        });
      }
      if (url.endsWith("/oidc/v1/userinfo")) {
        return new Response(null, { status: 500 });
      }
      if (url.endsWith("/oauth/v2/revoke")) {
        revokedTokens.push(
          (init?.body as URLSearchParams).get("token") ?? ""
        );
        return new Response(null, { status: 200 });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const refreshPromise = refreshProviderToken(makeToken(), BASE_CONFIG);
    const signOutPromise = revokeProviderRefreshToken("rt-1", BASE_CONFIG);
    releaseTokenResponse();

    const [refreshed] = await Promise.all([refreshPromise, signOutPromise]);
    expect(refreshed.error).toBe("RefreshAccessTokenError");
    expect(isRefreshTokenRevoked("rt-1")).toBe(true);
    expect(isRefreshTokenRevoked("rt-2")).toBe(true);
    expect(revokedTokens).toEqual(["rt-2", "rt-1"]);
  });

  test("keeps in-process revocation markers alive through the signed-out access token expiry", async () => {
    vi.useFakeTimers();
    const start = Date.parse("2026-12-09T12:00:00Z");
    vi.setSystemTime(start);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(new Response(null, { status: 200 }))
    );

    await revokeProviderRefreshToken("rt-long-lived", {
      ...BASE_CONFIG,
      accessTokenExpiresAt: start + 60 * 60_000,
    });

    vi.advanceTimersByTime(45 * 60_000);
    expect(isRefreshTokenRevoked("rt-long-lived")).toBe(true);

    vi.advanceTimersByTime(20 * 60_000);
    expect(isRefreshTokenRevoked("rt-long-lived")).toBe(false);
  });

  test("revokes the active successor on sign-out after the 15s grace cache expires or after a post-rotation userinfo failure", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));

    const revokedTokens: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/oauth/v2/token")) {
          return Response.json({
            access_token: "at-2",
            expires_in: 600,
            refresh_token: "rt-2",
          });
        }
        if (url.endsWith("/oidc/v1/userinfo")) {
          return Response.json({ sub: "zitadel-sub-1", email_verified: true });
        }
        if (url.endsWith("/oauth/v2/revoke")) {
          revokedTokens.push(
            (init?.body as URLSearchParams).get("token") ?? ""
          );
          return new Response(null, { status: 200 });
        }
        return new Response(null, { status: 404 });
      })
    );

    const refreshed = await refreshProviderToken(makeToken(), BASE_CONFIG);
    expect(refreshed.refreshToken).toBe("rt-2");

    // Advance well past the 15s grace window so recentSuccess is expired.
    vi.advanceTimersByTime(REFRESH_GRACE_MS + 60_000);
    await revokeProviderRefreshToken("rt-1", BASE_CONFIG);

    expect(isRefreshTokenRevoked("rt-1")).toBe(true);
    expect(isRefreshTokenRevoked("rt-2")).toBe(true);
    expect(revokedTokens).toEqual(["rt-2", "rt-1"]);

    // Also verify a settled refresh whose userinfo failed after rotation still tracks rt-4 for later sign-out.
    resetRefreshStateForTests();
    revokedTokens.length = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/oauth/v2/token")) {
          return Response.json({
            access_token: "at-4",
            expires_in: 600,
            refresh_token: "rt-4",
          });
        }
        if (url.endsWith("/oidc/v1/userinfo")) {
          return new Response(null, { status: 500 });
        }
        if (url.endsWith("/oauth/v2/revoke")) {
          revokedTokens.push(
            (init?.body as URLSearchParams).get("token") ?? ""
          );
          return new Response(null, { status: 200 });
        }
        return new Response(null, { status: 404 });
      })
    );

    const failed = await refreshProviderToken(
      makeToken({ refreshToken: "rt-3" }),
      BASE_CONFIG
    );
    expect(failed.error).toBe("RefreshAccessTokenTransientError");

    await revokeProviderRefreshToken("rt-3", BASE_CONFIG);
    expect(isRefreshTokenRevoked("rt-3")).toBe(true);
    expect(isRefreshTokenRevoked("rt-4")).toBe(true);
    expect(revokedTokens).toEqual(["rt-4", "rt-3"]);
  });

  test("awaits multi-hop in-flight refresh at the tail of a rotation chain during sign-out", async () => {
    let releaseSecondRotation!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecondRotation = resolve;
    });

    const revokedTokens: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url.endsWith("/oauth/v2/token")) {
          const rt = (init?.body as URLSearchParams).get("refresh_token");
          if (rt === "rt-1") {
            return Response.json({
              access_token: "at-2",
              expires_in: 600,
              refresh_token: "rt-2",
            });
          }
          if (rt === "rt-2") {
            await secondGate;
            return Response.json({
              access_token: "at-3",
              expires_in: 600,
              refresh_token: "rt-3",
            });
          }
        }
        if (url.endsWith("/oidc/v1/userinfo")) {
          return Response.json({ sub: "zitadel-sub-1", email_verified: true });
        }
        if (url.endsWith("/oauth/v2/revoke")) {
          revokedTokens.push(
            (init?.body as URLSearchParams).get("token") ?? ""
          );
          return new Response(null, { status: 200 });
        }
        return new Response(null, { status: 404 });
      })
    );

    const first = await refreshProviderToken(makeToken(), BASE_CONFIG);
    expect(first.refreshToken).toBe("rt-2");

    const secondInFlight = refreshProviderToken(
      makeToken({ refreshToken: "rt-2" }),
      BASE_CONFIG
    );
    const signOutPromise = revokeProviderRefreshToken("rt-1", BASE_CONFIG);
    releaseSecondRotation();

    const [second] = await Promise.all([secondInFlight, signOutPromise]);
    expect(second.error).toBe("RefreshAccessTokenError");
    expect(isRefreshTokenRevoked("rt-1")).toBe(true);
    expect(isRefreshTokenRevoked("rt-2")).toBe(true);
    expect(isRefreshTokenRevoked("rt-3")).toBe(true);
    expect(revokedTokens).toEqual(["rt-3", "rt-1"]);
  });

  test("rejects known spent predecessors locally after grace window expiry and trims provider config", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));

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
        Response.json({
          sub: "zitadel-sub-1",
          email_verified: true,
          [ROLE_CLAIM]: { admin: {} },
        })
      );
    vi.stubGlobal("fetch", fetchMock);

    const refreshed = await refreshProviderToken(makeToken(), {
      issuer: "  https://auth.example.test/  ",
      clientId: "  client-id  ",
      clientSecret: "  client-secret  ",
      roleClaim: `  ${ROLE_CLAIM}  `,
    });
    expect(refreshed.error).toBeUndefined();
    expect(refreshed.role).toBe("ADMIN");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [tokenUrl, tokenInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(tokenUrl).toBe("https://auth.example.test/oauth/v2/token");
    expect(
      (tokenInit.headers as Record<string, string>).authorization
    ).toBe(`Basic ${Buffer.from("client-id:client-secret").toString("base64")}`);
    expect((fetchMock.mock.calls[1] as [string])[0]).toBe(
      "https://auth.example.test/oidc/v1/userinfo"
    );

    // After the 15s grace cache expires, submitting rt-1 must fail locally without hitting ZITADEL.
    vi.advanceTimersByTime(REFRESH_GRACE_MS + 1_000);
    const staleAttempt = await refreshProviderToken(makeToken(), BASE_CONFIG);
    expect(staleAttempt.error).toBe("RefreshAccessTokenError");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("reports non-OK HTTP responses from revocation endpoint via onError without throwing", async () => {
    const onError = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(new Response(null, { status: 503 }))
    );

    await expect(
      revokeProviderRefreshToken("rt-1", { ...BASE_CONFIG, onError })
    ).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledOnce();
  });

  test("swallows revocation network errors after evicting local cache", async () => {
    evictRefreshTokenCache("rt-1");
    const onError = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockRejectedValueOnce(new Error("network down"))
    );

    await expect(
      revokeProviderRefreshToken("rt-1", { ...BASE_CONFIG, onError })
    ).resolves.toBeUndefined();
    expect(onError).toHaveBeenCalledOnce();
  });
});
