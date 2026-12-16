import NextAuth, { AuthError, type NextAuthConfig } from "next-auth";
import { afterEach, expect, test, vi } from "vitest";

import {
  resetRefreshStateForTests,
  revokeProviderRefreshToken,
  runWithSessionUnavailableContext,
} from "@/lib/auth-refresh";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";

import "./auth";

vi.mock("next-auth", () => ({
  AuthError: class AuthError extends Error {},
  default: vi.fn().mockReturnValue({}),
}));
vi.mock("@/lib/local-user", () => ({ syncLocalUserFromOidc: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  resetRefreshStateForTests();
});

class CallbackFailure extends AuthError {
  static type = "CallbackRouteError";
}

test("Auth.js error logging keeps the classification and omits provider data", () => {
  const config = vi.mocked(NextAuth).mock.calls[0][0] as NextAuthConfig;
  const logError = vi.spyOn(logger, "error").mockImplementation(() => {});
  const error = new CallbackFailure("synthetic provider response");
  error.type = "CallbackRouteError";
  error.cause = { err: new Error("synthetic sensitive details") };

  try {
    config.logger?.error?.(error);
    expect(logError).toHaveBeenLastCalledWith(
      { errorType: "CallbackRouteError" },
      "Auth.js request failed"
    );

    const unexpected = Object.assign(new Error("provider response"), {
      name: "ProviderControlledName",
      type: "ProviderControlledType",
    });
    config.logger?.error?.(unexpected);
    expect(logError).toHaveBeenLastCalledWith(
      { errorType: "AuthError" },
      "Auth.js request failed"
    );
  } finally {
    logError.mockRestore();
  }
});

test("jwt callback returns null when refresh fails or token already has an error", async () => {
  const config = vi.mocked(NextAuth).mock.calls[0][0] as NextAuthConfig;
  const previousEnv = {
    AUTH_ISSUER_URL: env.AUTH_ISSUER_URL,
    AUTH_CLIENT_ID: env.AUTH_CLIENT_ID,
    AUTH_CLIENT_SECRET: env.AUTH_CLIENT_SECRET,
  };
  Object.assign(env, {
    AUTH_ISSUER_URL: "https://auth.example.test",
    AUTH_CLIENT_ID: "client-id",
    AUTH_CLIENT_SECRET: "client-secret",
  });
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ error: "invalid_grant" }, { status: 400 })
      )
  );

  try {
    const failed = await config.callbacks?.jwt?.({
      token: {
        sub: "user-1",
        accessTokenExpiresAt: Date.now() - 1_000,
        refreshToken: "rt-revoked",
      },
      user: {} as never,
    });
    expect(failed).toBeNull();

    const alreadyErrored = await config.callbacks?.jwt?.({
      token: {
        sub: "user-1",
        error: "RefreshAccessTokenError",
      },
      user: {} as never,
    });
    expect(alreadyErrored).toBeNull();

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(new Response(null, { status: 200 }))
    );
    await revokeProviderRefreshToken("rt-fresh-revoked", {
      issuer: "https://auth.example.test",
      clientId: "client-id",
      clientSecret: "client-secret",
    });
    const locallyRevoked = await config.callbacks?.jwt?.({
      token: {
        sub: "user-1",
        accessTokenExpiresAt: Date.now() + 600_000,
        refreshToken: "rt-fresh-revoked",
      },
      user: {} as never,
    });
    expect(locallyRevoked).toBeNull();
  } finally {
    Object.assign(env, previousEnv);
  }
});

test("signOut event revokes the provider refresh token", async () => {
  const config = vi.mocked(NextAuth).mock.calls[0][0] as NextAuthConfig;
  const previousEnv = {
    AUTH_ISSUER_URL: env.AUTH_ISSUER_URL,
    AUTH_CLIENT_ID: env.AUTH_CLIENT_ID,
    AUTH_CLIENT_SECRET: env.AUTH_CLIENT_SECRET,
  };
  Object.assign(env, {
    AUTH_ISSUER_URL: "https://auth.example.test",
    AUTH_CLIENT_ID: "client-id",
    AUTH_CLIENT_SECRET: "client-secret",
  });
  const fetchMock = vi.fn().mockResolvedValueOnce(new Response(null, { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);

  try {
    await config.events?.signOut?.({
      token: {
        sub: "user-1",
        refreshToken: "rt-signout",
      },
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://auth.example.test/oauth/v2/revoke");
    expect((init.body as URLSearchParams).get("token")).toBe("rt-signout");
  } finally {
    Object.assign(env, previousEnv);
  }
});


test.each([401, 404])("reports definitive AuthNEI session failure (%i) after rotation", async (status) => {
  const config = vi.mocked(NextAuth).mock.calls[0][0] as NextAuthConfig;
  const previousEnv = {
    AUTH_ISSUER_URL: env.AUTH_ISSUER_URL,
    AUTH_CLIENT_ID: env.AUTH_CLIENT_ID,
    AUTH_CLIENT_SECRET: env.AUTH_CLIENT_SECRET,
  };
  Object.assign(env, {
    AUTH_ISSUER_URL: "https://auth.example.test",
    AUTH_CLIENT_ID: "client-id",
    AUTH_CLIENT_SECRET: "client-secret",
  });
  const fetchMock = vi.fn()
    .mockResolvedValueOnce(Response.json({ access_token: "at-2", expires_in: 600, refresh_token: "rt-2" }))
    .mockResolvedValueOnce(Response.json({ sub: "user-1", email_verified: true }))
    .mockResolvedValueOnce(new Response(null, { status }));
  vi.stubGlobal("fetch", fetchMock);

  try {
    const outcome = await runWithSessionUnavailableContext(async () => config.callbacks!.jwt!({
      token: {
        sub: "user-1",
        zitadelSub: "user-1",
        authNeiSessionId: "session-1",
        accessTokenExpiresAt: Date.now() - 1_000,
        refreshToken: "rt-1",
      },
      user: {} as never,
    }));
    expect(outcome).toMatchObject({ result: null, confirmedEnded: true });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  } finally {
    Object.assign(env, previousEnv);
  }
});
