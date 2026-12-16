import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  buildAuthScopes,
  checkAuthNeiSession,
  consumeRequestSessionVerified,
  extractAuthNeiSessionId,
  markRequestSessionVerified,
  resetRefreshStateForTests,
  ZITADEL_AUDIENCE_SCOPE,
} from "./auth-refresh";

beforeEach(() => {
  resetRefreshStateForTests();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  resetRefreshStateForTests();
});

describe("buildAuthScopes", () => {
  test("appends ZITADEL audience scope without duplicating existing scopes", () => {
    expect(buildAuthScopes("openid email profile")).toBe(
      `openid email profile ${ZITADEL_AUDIENCE_SCOPE}`
    );
    expect(
      buildAuthScopes(
        `openid ${ZITADEL_AUDIENCE_SCOPE} email ${ZITADEL_AUDIENCE_SCOPE}`
      )
    ).toBe(`openid ${ZITADEL_AUDIENCE_SCOPE} email`);
    expect(buildAuthScopes("   ")).toBe(
      `openid email profile offline_access ${ZITADEL_AUDIENCE_SCOPE}`
    );
  });
});

describe("extractAuthNeiSessionId", () => {
  test("prefers trimmed profile.sid and falls back to id_token sid claim", () => {
    const header = Buffer.from(JSON.stringify({ alg: "RS256" })).toString(
      "base64url"
    );
    const payload = Buffer.from(
      JSON.stringify({ sid: "sid-from-jwt" })
    ).toString("base64url");
    const idToken = `${header}.${payload}.sig`;

    expect(extractAuthNeiSessionId({ sid: "  sid-profile  " }, idToken)).toBe(
      "sid-profile"
    );
    expect(extractAuthNeiSessionId({ sid: "   " }, idToken)).toBe(
      "sid-from-jwt"
    );
    expect(extractAuthNeiSessionId(undefined, idToken)).toBe("sid-from-jwt");
    expect(extractAuthNeiSessionId(undefined, "not-a-jwt")).toBeUndefined();
  });
});

describe("checkAuthNeiSession", () => {
  test("returns ended when sessionId or accessToken is missing or blank", async () => {
    expect(await checkAuthNeiSession(undefined, "token")).toBe("ended");
    expect(await checkAuthNeiSession("   ", "token")).toBe("ended");
    expect(await checkAuthNeiSession("sid-1", undefined)).toBe("ended");
    expect(await checkAuthNeiSession("sid-1", "   ")).toBe("ended");
  });

  test("returns unavailable when issuer is missing", async () => {
    vi.stubEnv("AUTH_ISSUER_URL", "");
    expect(await checkAuthNeiSession("sid-1", "token-1")).toBe("unavailable");
  });

  test("coalesces concurrent checks and verifies session id and expirationDate", async () => {
    vi.stubEnv("AUTH_ISSUER_URL", "https://auth.example.test///");
    const fetchMock = vi.fn(async () =>
      Response.json({
        session: {
          id: "sid/space test",
          expirationDate: new Date(Date.now() + 60_000).toISOString(),
        },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const [a, b] = await Promise.all([
      checkAuthNeiSession("sid/space test", "access-1"),
      checkAuthNeiSession("sid/space test", "access-1"),
    ]);

    expect(a).toBe("active");
    expect(b).toBe("active");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://auth.example.test/v2/sessions/sid%2Fspace%20test",
      expect.objectContaining({
        cache: "no-store",
        redirect: "error",
        headers: { Authorization: "Bearer access-1" },
      })
    );
  });

  test("classifies 401, 404, mismatched id, expired/malformed dates, null JSON, 403/503, and network errors", async () => {
    vi.stubEnv("AUTH_ISSUER_URL", "https://auth.example.test");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }))
      .mockResolvedValueOnce(Response.json({ session: { id: "other" } }))
      .mockResolvedValueOnce(
        Response.json({
          session: {
            id: "sid-1",
            expirationDate: new Date(Date.now() - 1_000).toISOString(),
          },
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          session: { id: "sid-1", expirationDate: "not-a-date" },
        })
      )
      .mockResolvedValueOnce(Response.json(null))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new Error("network timeout"));
    vi.stubGlobal("fetch", fetchMock);

    expect(await checkAuthNeiSession("sid-1", "t1")).toBe("unauthorized");
    expect(await checkAuthNeiSession("sid-1", "t2")).toBe("ended");
    expect(await checkAuthNeiSession("sid-1", "t3")).toBe("ended");
    expect(await checkAuthNeiSession("sid-1", "t4")).toBe("ended");
    expect(await checkAuthNeiSession("sid-1", "t5")).toBe("ended");
    expect(await checkAuthNeiSession("sid-1", "t6")).toBe("ended");
    expect(await checkAuthNeiSession("sid-1", "t7")).toBe("unavailable");
    expect(await checkAuthNeiSession("sid-1", "t8")).toBe("unavailable");
    expect(await checkAuthNeiSession("sid-1", "t9")).toBe("unavailable");
  });

  test("marks and consumes single-use request-scoped session verification", () => {
    markRequestSessionVerified("req-1", "sid-1", "access-1");
    expect(consumeRequestSessionVerified("req-1", "sid-1", "access-2")).toBe(
      false
    );
    expect(consumeRequestSessionVerified("req-1", "sid-1", "access-1")).toBe(
      true
    );
    expect(consumeRequestSessionVerified("req-1", "sid-1", "access-1")).toBe(
      false
    );
  });
});
