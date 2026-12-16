import { NextRequest } from "next/server";
import { encode } from "next-auth/jwt";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { resetRefreshStateForTests } from "@/lib/auth-refresh";

import { proxy } from "./proxy";

beforeEach(() => {
  resetRefreshStateForTests();
  vi.stubEnv("SEASONAL_CLOSURE_UNTIL", "2030-03-31T10:30:00+01:00");
});

const deadline = Date.parse("2030-03-31T09:30:00Z");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetRefreshStateForTests();
});

test("serves the local reopening time throughout the closure", async () => {
  const clock = vi.spyOn(Date, "now");
  for (const now of [deadline - 86400000, deadline - 1]) {
    clock.mockReturnValue(now);
    for (const path of ["/", "/login", "/dashboard"]) {
      const response = await proxy(
        new NextRequest(`https://unclassed.example.test${path}`)
      );
      expect(response.status).toBe(503);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Retry-After")).toBe(
        new Date(deadline).toUTCString()
      );
      expect(await response.text()).toContain(
        '<time datetime="2030-03-31T09:30:00.000Z">'
      );
    }
  }
});

test("resumes access at the reopening time without a redirect", async () => {
  vi.spyOn(Date, "now").mockReturnValue(deadline);
  const response = await proxy(
    new NextRequest("https://unclassed.example.test/login")
  );
  expect(response.headers.get("x-middleware-next")).toBe("1");
  expect(response.headers.has("location")).toBe(false);
});

test("preserves API request IDs and health checks during the closure", async () => {
  vi.spyOn(Date, "now").mockReturnValue(deadline - 1000);
  const response = await proxy(
    new NextRequest("https://unclassed.example.test/api/health")
  );
  expect(response.headers.get("x-middleware-next")).toBe("1");
  expect(response.headers.get("x-request-id")).toBeTruthy();
});

test.each([undefined, "   "])(
  "serves ordinary requests when the closure value is %s",
  async (value) => {
    vi.stubEnv("SEASONAL_CLOSURE_UNTIL", value);
    const response = await proxy(
      new NextRequest("https://unclassed.example.test/login")
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("x-middleware-next")).toBe("1");
    expect(response.headers.get("x-request-id")).toBeTruthy();
  }
);

test("fails open and warns once when the reopening time lacks a timezone", async () => {
  vi.stubEnv("SEASONAL_CLOSURE_UNTIL", "2030-03-31T10:30:00");
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const request = new NextRequest("https://unclassed.example.test/login");
  expect((await proxy(request)).headers.get("x-middleware-next")).toBe("1");
  expect((await proxy(request)).headers.get("x-middleware-next")).toBe("1");
  expect(warn).toHaveBeenCalledTimes(1);
});

test("persists refreshed session cookies on ordinary requests and clears them on revocation", async () => {
  vi.stubEnv("SEASONAL_CLOSURE_UNTIL", "");
  vi.stubEnv("AUTH_SECRET", "proxy-test-auth-secret-at-least-32-chars");
  vi.stubEnv("AUTH_ISSUER_URL", "https://auth.example.test");
  vi.stubEnv("AUTH_CLIENT_ID", "proxy-client");
  vi.stubEnv("AUTH_CLIENT_SECRET", "proxy-secret");

  const cookieName = "__Secure-authjs.session-token";
  const expiredCookie = await encode({
    token: {
      sub: "user-1",
      localUserId: "user-1",
      zitadelSub: "zitadel-sub-1",
      accessToken: "at-1",
      accessTokenExpiresAt: Date.now() - 1_000,
      refreshToken: "rt-1",
      authNeiRoles: [],
      authNeiSessionId: "session-1",
      role: "USER",
    },
    secret: "proxy-test-auth-secret-at-least-32-chars",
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
      .mockResolvedValueOnce(Response.json({ session: { id: "session-1" } }))
  );

  const refreshedResponse = await proxy(
    new NextRequest("https://unclassed.example.test/dashboard", {
      headers: { cookie: `${cookieName}=${expiredCookie}` },
    })
  );
  expect(refreshedResponse.headers.get("set-cookie")).toContain(
    `${cookieName}=`
  );
  expect(refreshedResponse.headers.get("set-cookie")).not.toContain(
    "Max-Age=0"
  );
  expect(refreshedResponse.headers.get("set-cookie")).toContain("HttpOnly");
  expect(refreshedResponse.headers.get("set-cookie")).toContain("Secure");

  resetRefreshStateForTests();
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ error: "invalid_grant" }, { status: 400 })
      )
  );
  const revokedResponse = await proxy(
    new NextRequest("https://unclassed.example.test/api/matches", {
      headers: { cookie: `${cookieName}=${expiredCookie}` },
    })
  );
  expect(revokedResponse.headers.get("set-cookie")).toContain(
    `${cookieName}=; Path=/; Max-Age=0`
  );
});
