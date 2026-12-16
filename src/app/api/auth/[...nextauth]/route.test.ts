import assert from "node:assert/strict";
import { NextRequest, NextResponse } from "next/server";
import { decode, encode } from "next-auth/jwt";
import { afterEach, expect, test, vi } from "vitest";

import { authorizeRequest } from "@/lib/apiAccess";
import {
  markSessionCheckEnded,
  markSessionCheckUnavailable,
  REFRESH_GRACE_MS,
  refreshProviderToken,
  resetRefreshStateForTests,
} from "@/lib/auth-refresh";
import { getLogContext } from "@/lib/logger";
import { handlers } from "@/auth";

import { GET, POST } from "./route";

vi.mock("@/auth", () => ({ handlers: { GET: vi.fn(), POST: vi.fn() } }));
vi.mock("@/lib/apiAccess", () => ({ authorizeRequest: vi.fn() }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  resetRefreshStateForTests();
});

test.each([
  ["GET", GET],
  ["POST", POST],
] as const)(
  "NextAuth %s owns auth and retains cookies and redirects",
  async (method, route) => {
    const response = NextResponse.redirect("http://localhost/callback");
    response.cookies.set("session", "test-cookie", { httpOnly: true });
    vi.mocked(handlers[method]).mockResolvedValue(response);
    const request = new NextRequest("http://localhost/api/auth/callback", {
      method,
    });
    const result = await route(request);
    expect(result).toBe(response);
    expect(result.headers.get("Set-Cookie")).toContain("HttpOnly");
    expect(handlers[method]).toHaveBeenCalledWith(request);
    expect(authorizeRequest).not.toHaveBeenCalled();
  }
);

test.each([GET, POST])(
  "NextAuth handler receives request log context",
  async (handler) => {
    const id = "a3761e30-5f12-41aa-aea3-773c345abdcd";
    const request = new NextRequest("http://localhost/api/auth/session", {
      headers: { "x-request-id": id },
    });
    const original = handler === GET ? handlers.GET : handlers.POST;
    vi.mocked(original).mockImplementationOnce(async () => {
      await Promise.resolve();
      assert.equal(getLogContext().requestId, id);
      return new Response();
    });

    assert.equal((await handler(request)).status, 200);
    assert.equal(getLogContext().requestId, undefined);
  }
);

test("GET /api/auth/session rejects a superseded predecessor without clearing the browser cookie", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
  const secret = "route-test-auth-secret-at-least-32-chars";
  const cookieName = "authjs.session-token";
  vi.stubEnv("AUTH_SECRET", secret);
  vi.stubEnv("AUTH_URL", "");
  vi.stubEnv("NEXTAUTH_URL", "");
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
  );

  const staleToken = {
    sub: "user-1",
    zitadelSub: "zitadel-sub-1",
    accessToken: "at-1",
    accessTokenExpiresAt: Date.now() - 1_000,
    refreshToken: "rt-1",
  };
  await refreshProviderToken(staleToken, {
    issuer: "https://auth.example.test",
    clientId: "client-id",
    clientSecret: "client-secret",
  });

  // Advance past the 15s grace cache so rt-1 is a known superseded predecessor.
  vi.advanceTimersByTime(REFRESH_GRACE_MS + 1_000);

  const staleCookie = await encode({
    token: staleToken,
    secret,
    salt: cookieName,
  });
  const response = await GET(
    new NextRequest("http://localhost:3000/api/auth/session", {
      headers: { cookie: `${cookieName}=${staleCookie}` },
    })
  );

  expect(response.status).toBe(200);
  expect(await response.json()).toBeNull();
  expect(response.headers.get("set-cookie")).toBeNull();
  expect(response.headers.get("cache-control")).toBe(
    "private, no-cache, no-store"
  );
  expect(handlers.GET).not.toHaveBeenCalled();
});

test("POST /api/auth/session preserves CSRF checks and strips session cookie deletion for superseded predecessors", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
  const secret = "route-test-auth-secret-at-least-32-chars";
  const cookieName = "authjs.session-token";
  vi.stubEnv("AUTH_SECRET", secret);
  vi.stubEnv("AUTH_URL", "");
  vi.stubEnv("NEXTAUTH_URL", "");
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
  );

  const staleToken = {
    sub: "user-1",
    zitadelSub: "zitadel-sub-1",
    accessToken: "at-1",
    accessTokenExpiresAt: Date.now() - 1_000,
    refreshToken: "rt-1",
  };
  await refreshProviderToken(staleToken, {
    issuer: "https://auth.example.test",
    clientId: "client-id",
    clientSecret: "client-secret",
  });
  vi.advanceTimersByTime(REFRESH_GRACE_MS + 1_000);

  const staleCookie = await encode({
    token: staleToken,
    secret,
    salt: cookieName,
  });

  // Valid CSRF POST returns 200 null without wiping the browser's newer session cookie.
  const authResponse = NextResponse.json(null, { status: 200 });
  authResponse.cookies.set(cookieName, "", { maxAge: 0, path: "/" });
  authResponse.cookies.set("authjs.csrf-token", "kept-csrf", { path: "/" });
  vi.mocked(handlers.POST).mockResolvedValueOnce(authResponse);

  const okRes = await POST(
    new NextRequest("http://localhost:3000/api/auth/session", {
      method: "POST",
      headers: { cookie: `${cookieName}=${staleCookie}` },
    })
  );
  expect(okRes.status).toBe(200);
  expect(await okRes.json()).toBeNull();
  expect(okRes.headers.getSetCookie().join("; ")).not.toContain(cookieName);
  expect(okRes.headers.getSetCookie().join("; ")).toContain(
    "authjs.csrf-token=kept-csrf"
  );

  // Rejected CSRF POST preserves Auth.js's non-OK response verbatim.
  const csrfRejected = NextResponse.json(
    { error: "MissingCSRF" },
    { status: 400 }
  );
  vi.mocked(handlers.POST).mockResolvedValueOnce(csrfRejected);
  const badRes = await POST(
    new NextRequest("http://localhost:3000/api/auth/session", {
      method: "POST",
      headers: { cookie: `${cookieName}=${staleCookie}` },
    })
  );
  expect(badRes.status).toBe(400);
});

test("GET and POST /api/auth/session strip session deletion if the grace window expires during Auth.js handling", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
  const secret = "route-test-auth-secret-at-least-32-chars";
  const cookieName = "authjs.session-token";
  vi.stubEnv("AUTH_SECRET", secret);
  vi.stubEnv("AUTH_URL", "");
  vi.stubEnv("NEXTAUTH_URL", "");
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
  );

  const staleToken = {
    sub: "user-1",
    zitadelSub: "zitadel-sub-1",
    accessToken: "at-1",
    accessTokenExpiresAt: Date.now() - 1_000,
    refreshToken: "rt-1",
  };
  await refreshProviderToken(staleToken, {
    issuer: "https://auth.example.test",
    clientId: "client-id",
    clientSecret: "client-secret",
  });

  // Still inside the 15s grace window when the request enters the route handler.
  vi.advanceTimersByTime(REFRESH_GRACE_MS - 10);
  const staleCookie = await encode({
    token: staleToken,
    secret,
    salt: cookieName,
  });

  vi.mocked(handlers.POST).mockImplementationOnce(async () => {
    vi.advanceTimersByTime(50);
    const res = NextResponse.json(null, { status: 200 });
    res.cookies.set(cookieName, "", { maxAge: 0, path: "/" });
    res.cookies.set("authjs.csrf-token", "kept-csrf", { path: "/" });
    return res;
  });
  const postRes = await POST(
    new NextRequest("http://localhost:3000/api/auth/session", {
      method: "POST",
      headers: { cookie: `${cookieName}=${staleCookie}` },
    })
  );
  expect(postRes.status).toBe(200);
  expect(postRes.headers.getSetCookie().join("; ")).not.toContain(cookieName);
  expect(postRes.headers.getSetCookie().join("; ")).toContain(
    "authjs.csrf-token=kept-csrf"
  );

  // Repeat for GET crossing the grace boundary during handlers.GET.
  resetRefreshStateForTests();
  vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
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
  );
  await refreshProviderToken(staleToken, {
    issuer: "https://auth.example.test",
    clientId: "client-id",
    clientSecret: "client-secret",
  });
  vi.advanceTimersByTime(REFRESH_GRACE_MS - 10);
  vi.mocked(handlers.GET).mockImplementationOnce(async () => {
    vi.advanceTimersByTime(50);
    const res = NextResponse.json(null, { status: 200 });
    res.cookies.set(cookieName, "", { maxAge: 0, path: "/" });
    return res;
  });
  const getRes = await GET(
    new NextRequest("http://localhost:3000/api/auth/session", {
      headers: { cookie: `${cookieName}=${staleCookie}` },
    })
  );
  expect(handlers.GET).toHaveBeenCalledOnce();
  expect(getRes.status).toBe(200);
  expect(getRes.headers.getSetCookie().join("; ")).not.toContain(cookieName);
});

test("GET and POST /api/auth/session preserve replacement session cookies with obsolete chunk deletions", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
  const secret = "route-test-auth-secret-at-least-32-chars";
  const cookieName = "authjs.session-token";
  vi.stubEnv("AUTH_SECRET", secret);
  vi.stubEnv("AUTH_URL", "");
  vi.stubEnv("NEXTAUTH_URL", "");

  const staleToken = {
    sub: "user-1",
    zitadelSub: "zitadel-sub-1",
    accessToken: "at-1",
    accessTokenExpiresAt: Date.now() - 1_000,
    refreshToken: "rt-1",
  };
  const staleCookie = await encode({
    token: staleToken,
    secret,
    salt: cookieName,
  });

  const runMixedRenewalCheck = async (method: "GET" | "POST") => {
    resetRefreshStateForTests();
    vi.setSystemTime(new Date("2026-12-09T12:00:00Z"));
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
    );

    await refreshProviderToken(staleToken, {
      issuer: "https://auth.example.test",
      clientId: "client-id",
      clientSecret: "client-secret",
    });

    // Enter handler while still within the 15s grace window; expire mid-handler
    // after Auth.js has already encoded the replacement cookie and cleaned up
    // obsolete chunks from a chunked-to-unchunked resize.
    vi.advanceTimersByTime(REFRESH_GRACE_MS - 10);
    const handlerMock =
      method === "GET" ? vi.mocked(handlers.GET) : vi.mocked(handlers.POST);
    handlerMock.mockImplementationOnce(async () => {
      vi.advanceTimersByTime(50);
      const res = NextResponse.json({ user: { id: "user-1" } }, { status: 200 });
      res.cookies.set(`${cookieName}.0`, "", { maxAge: 0, path: "/" });
      res.cookies.set(`${cookieName}.1`, "", { maxAge: 0, path: "/" });
      res.cookies.set(cookieName, "new-rotated-jwe", {
        httpOnly: true,
        path: "/",
      });
      return res;
    });

    const response =
      method === "GET"
        ? await GET(
            new NextRequest("http://localhost:3000/api/auth/session", {
              headers: { cookie: `${cookieName}=${staleCookie}` },
            })
          )
        : await POST(
            new NextRequest("http://localhost:3000/api/auth/session", {
              method: "POST",
              headers: { cookie: `${cookieName}=${staleCookie}` },
            })
          );

    expect(response.status).toBe(200);
    const setCookies = response.headers.getSetCookie();
    expect(setCookies).toHaveLength(3);
    expect(setCookies.join("; ")).toContain(`${cookieName}=new-rotated-jwe`);
    expect(setCookies.join("; ")).toContain(`${cookieName}.0=`);
    expect(setCookies.join("; ")).toContain(`${cookieName}.1=`);
  };

  await runMixedRenewalCheck("GET");
  await runMixedRenewalCheck("POST");
});

test.each([
  ["GET", GET],
  ["POST", POST],
] as const)(
  "%s /api/auth/session preserves existing or rotated session cookies during transient AuthNEI outage",
  async (method, route) => {
    const secret = "route-test-auth-secret-at-least-32-chars";
    const cookieName = "authjs.session-token";
    vi.stubEnv("AUTH_SECRET", secret);
    vi.stubEnv("AUTH_URL", "");
    vi.stubEnv("NEXTAUTH_URL", "");

    const incomingToken = {
      sub: "user-1",
      zitadelSub: "zitadel-sub-1",
      accessToken: "at-1",
      accessTokenExpiresAt: Date.now() + 60_000,
      refreshToken: "rt-1",
      authNeiSessionId: "sess-503",
    };
    const incomingCookie = await encode({
      token: incomingToken,
      secret,
      salt: cookieName,
    });

    // Case 1: transient 503 without refresh -> strips deletion cookie, returns null.
    vi.mocked(handlers[method]).mockImplementationOnce(async () => {
      markSessionCheckUnavailable();
      const res = NextResponse.json(null, { status: 200 });
      res.cookies.set(cookieName, "", { maxAge: 0, path: "/" });
      return res;
    });
    const noRotateRes = await route(
      new NextRequest("http://localhost:3000/api/auth/session", {
        method,
        headers: { cookie: `${cookieName}=${incomingCookie}` },
      })
    );
    expect(noRotateRes.status).toBe(200);
    expect(await noRotateRes.json()).toBeNull();
    expect(noRotateRes.headers.getSetCookie().join("; ")).not.toContain(cookieName);

    // Case 2: refresh succeeded before transient 503 -> persists rotated credentials, returns null.
    const rotatedToken = {
      ...incomingToken,
      accessToken: "at-rotated",
      refreshToken: "rt-rotated",
      accessTokenExpiresAt: Date.now() + 600_000,
    };
    vi.mocked(handlers[method]).mockImplementationOnce(async () => {
      markSessionCheckUnavailable(rotatedToken);
      const res = NextResponse.json(null, { status: 200 });
      res.cookies.set(cookieName, "", { maxAge: 0, path: "/" });
      return res;
    });
    const rotatedRes = await route(
      new NextRequest("http://localhost:3000/api/auth/session", {
        method,
        headers: { cookie: `${cookieName}=${incomingCookie}` },
      })
    );
    expect(rotatedRes.status).toBe(200);
    expect(await rotatedRes.json()).toBeNull();
    const setCookies = rotatedRes.headers.getSetCookie();
    expect(setCookies.some((c) => c.includes("Max-Age=0"))).toBe(false);
    const cookieHeader = setCookies.find((c) => c.startsWith(`${cookieName}=`));
    expect(cookieHeader).toBeDefined();
    const rawValue = cookieHeader!.slice(`${cookieName}=`.length).split(";")[0];
    const decoded = await decode({
      token: rawValue,
      secret,
      salt: cookieName,
    });
    expect(decoded?.accessToken).toBe("at-rotated");
    expect(decoded?.refreshToken).toBe("rt-rotated");
  }
);

test("concurrent GET and POST /api/auth/session requests during an outage are isolated and neither deletes the cookie", async () => {
  const secret = "route-test-auth-secret-at-least-32-chars";
  const cookieName = "authjs.session-token";
  vi.stubEnv("AUTH_SECRET", secret);
  vi.stubEnv("AUTH_URL", "");
  vi.stubEnv("NEXTAUTH_URL", "");

  const incomingCookie = await encode({
    token: {
      sub: "user-1",
      zitadelSub: "zitadel-sub-1",
      accessToken: "at-1",
      accessTokenExpiresAt: Date.now() + 60_000,
      refreshToken: "rt-1",
      authNeiSessionId: "sess-concurrent",
    },
    secret,
    salt: cookieName,
  });

  vi.mocked(handlers.GET).mockImplementationOnce(async () => {
    await Promise.resolve();
    markSessionCheckUnavailable();
    const res = NextResponse.json(null, { status: 200 });
    res.cookies.set(cookieName, "", { maxAge: 0, path: "/" });
    return res;
  });
  vi.mocked(handlers.POST).mockImplementationOnce(async () => {
    await Promise.resolve();
    markSessionCheckUnavailable();
    const res = NextResponse.json(null, { status: 200 });
    res.cookies.set(cookieName, "", { maxAge: 0, path: "/" });
    return res;
  });

  const [getRes, postRes] = await Promise.all([
    GET(
      new NextRequest("http://localhost:3000/api/auth/session", {
        headers: { cookie: `${cookieName}=${incomingCookie}` },
      })
    ),
    POST(
      new NextRequest("http://localhost:3000/api/auth/session", {
        method: "POST",
        headers: { cookie: `${cookieName}=${incomingCookie}` },
      })
    ),
  ]);

  expect(getRes.headers.getSetCookie().join("; ")).not.toContain(cookieName);
  expect(postRes.headers.getSetCookie().join("; ")).not.toContain(cookieName);

  // A subsequent ended session (without markSessionCheckUnavailable) must still clear the cookie.
  vi.mocked(handlers.GET).mockImplementationOnce(async () => {
    const res = NextResponse.json(null, { status: 200 });
    res.cookies.set(cookieName, "", { maxAge: 0, path: "/" });
    return res;
  });
  const endedRes = await GET(
    new NextRequest("http://localhost:3000/api/auth/session", {
      headers: { cookie: `${cookieName}=${incomingCookie}` },
    })
  );
  expect(endedRes.headers.getSetCookie().join("; ")).toContain("Max-Age=0");
});

test.each([
  ["GET", GET],
  ["POST", POST],
] as const)(
  "%s /api/auth/session strips cookie deletion for a rotated predecessor inside the 15s grace window",
  async (method, route) => {
    const secret = "route-test-auth-secret-at-least-32-chars";
    const cookieName = "authjs.session-token";
    vi.stubEnv("AUTH_SECRET", secret);
    vi.stubEnv("AUTH_URL", "");
    vi.stubEnv("NEXTAUTH_URL", "");

    const predecessorToken = {
      sub: "user-1",
      zitadelSub: "zitadel-sub-1",
      accessToken: "at-1",
      accessTokenExpiresAt: Date.now() - 1_000,
      refreshToken: "rt-1",
      authNeiSessionId: "sess-1",
    };
    const predecessorCookie = await encode({
      token: predecessorToken,
      secret,
      salt: cookieName,
    });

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
    );
    await refreshProviderToken(predecessorToken, {
      issuer: "https://auth.example.test",
      clientId: "client-id",
      clientSecret: "client-secret",
    });

    // Inside the 15s grace window, a delayed deletion response for predecessorCookie must not wipe the newer cookie.
    vi.mocked(handlers[method]).mockImplementationOnce(async () => {
      const res = NextResponse.json(null, { status: 200 });
      res.cookies.set(cookieName, "", { maxAge: 0, path: "/" });
      return res;
    });
    const res = await route(
      new NextRequest("http://localhost:3000/api/auth/session", {
        method,
        headers: { cookie: `${cookieName}=${predecessorCookie}` },
      })
    );
    expect(res.status).toBe(200);
    expect(res.headers.getSetCookie().join("; ")).not.toContain(cookieName);

    vi.mocked(handlers[method]).mockImplementationOnce(async () => {
      markSessionCheckEnded();
      const ended = NextResponse.json(null);
      ended.cookies.set(cookieName, "", { maxAge: 0, path: "/" });
      return ended;
    });
    const ended = await route(new NextRequest("http://localhost:3000/api/auth/session", {
      method,
      headers: { cookie: `${cookieName}=${predecessorCookie}` },
    }));
    expect(ended.headers.getSetCookie().join("; ")).toContain("Max-Age=0");
  }
);
