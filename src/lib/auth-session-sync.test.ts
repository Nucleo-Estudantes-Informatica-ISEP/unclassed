import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

import {
  buildAuthScopes,
  checkAuthNeiSession,
  extractAuthNeiSessionId,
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
      buildAuthScopes(`openid ${ZITADEL_AUDIENCE_SCOPE} email ${ZITADEL_AUDIENCE_SCOPE}`)
    ).toBe(`openid ${ZITADEL_AUDIENCE_SCOPE} email`);
    expect(buildAuthScopes("   ")).toBe(
      `openid email profile offline_access ${ZITADEL_AUDIENCE_SCOPE}`
    );
  });
});

describe("extractAuthNeiSessionId", () => {
  test("prefers trimmed profile.sid and falls back to id_token sid claim", () => {
    const payload = Buffer.from(JSON.stringify({ sid: "sid-from-jwt" })).toString(
      "base64url"
    );
    const idToken = `eyJhbGciOiJSUzI1NiJ9.${payload}.sig`;

    expect(extractAuthNeiSessionId({ sid: "  sid-profile  " }, idToken)).toBe(
      "sid-profile"
    );
    expect(extractAuthNeiSessionId({ sid: "   " }, idToken)).toBe("sid-from-jwt");
    expect(extractAuthNeiSessionId(undefined, idToken)).toBe("sid-from-jwt");
    expect(extractAuthNeiSessionId(undefined, "not-a-jwt")).toBeUndefined();
  });
});

describe("checkAuthNeiSession", () => {
  test("returns ended when sessionId or accessToken is missing", async () => {
    expect(await checkAuthNeiSession(undefined, "token")).toBe("ended");
    expect(await checkAuthNeiSession("sid-1", undefined)).toBe("ended");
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

  test("returns ended on 401, 404, mismatched id, or expired session and unavailable on 503", async () => {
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
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);

    expect(await checkAuthNeiSession("sid-1", "t1")).toBe("ended");
    expect(await checkAuthNeiSession("sid-1", "t2")).toBe("ended");
    expect(await checkAuthNeiSession("sid-1", "t3")).toBe("ended");
    expect(await checkAuthNeiSession("sid-1", "t4")).toBe("ended");
    expect(await checkAuthNeiSession("sid-1", "t5")).toBe("unavailable");
  });
});
