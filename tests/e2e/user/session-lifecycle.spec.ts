import { request, type APIRequestContext } from "@playwright/test";

import { expect, suppressDevReloads, test } from "../test";

const ISSUER_URL = process.env.AUTH_ISSUER_URL ?? "http://127.0.0.1:3418";
const E2E_SECRET = process.env.E2E_TEST_SECRET;

type GrantSummary = {
  grantId: string;
  sub: string;
  roles: string[];
  revoked: boolean;
  refreshCalls: number;
  reuseAttempts: number;
  revokeCalls: number;
  currentRefreshToken: string;
  currentIdToken: string;
};

async function createIssuerGrant(
  issuerApi: APIRequestContext,
  options: {
    roles?: string[];
    emailVerified?: boolean;
    expiresIn?: number;
    delayMs?: number;
    revoked?: boolean;
  } = {}
) {
  const res = await issuerApi.post("/__control/grants", { data: options });
  expect(res.status()).toBe(201);
  return (await res.json()) as GrantSummary & {
    refreshToken: string;
    idToken: string;
  };
}

async function patchIssuerGrant(
  issuerApi: APIRequestContext,
  grantId: string,
  patch: Record<string, unknown>
) {
  const res = await issuerApi.patch(`/__control/grants/${grantId}`, {
    data: patch,
  });
  expect(res.status()).toBe(200);
  return (await res.json()) as GrantSummary;
}

async function getIssuerGrant(issuerApi: APIRequestContext, grantId: string) {
  const res = await issuerApi.get(`/__control/grants/${grantId}`);
  expect(res.status()).toBe(200);
  return (await res.json()) as GrantSummary;
}

async function createFixtureSession(
  api: APIRequestContext,
  role: "USER" | "ADMIN",
  options: {
    refreshToken: string;
    accessTokenExpiresAt: number;
    idToken: string;
    zitadelSub: string;
  }
) {
  if (!E2E_SECRET) {
    throw new Error("E2E_TEST_SECRET is required for session lifecycle E2E tests");
  }
  const res = await api.post(`/api/auth/test-session?role=${role}`, {
    headers: { "x-e2e-secret": E2E_SECRET },
    data: options,
  });
  expect(res.status()).toBe(200);
  const { userId } = (await res.json()) as { userId: string };
  return userId;
}

async function deleteFixtureUser(api: APIRequestContext, userId: string) {
  if (!E2E_SECRET) return;
  await api.delete("/api/auth/test-session", {
    headers: { "x-e2e-secret": E2E_SECRET },
    data: { userId },
  });
}

test.describe("AuthNEI session renewal and revocation", () => {
  test("renews expired sessions on ordinary page and API requests and persists rotated cookies", async ({
    browser,
    baseURL,
  }) => {
    const issuerApi = await request.newContext({ baseURL: ISSUER_URL });
    const context = await browser.newContext({ baseURL });
    let userId: string | undefined;

    try {
      const grant = await createIssuerGrant(issuerApi, {
        roles: [],
        expiresIn: 4,
      });
      userId = await createFixtureSession(context.request, "USER", {
        refreshToken: grant.refreshToken,
        accessTokenExpiresAt: Date.now() - 1_000,
        idToken: grant.idToken,
        zitadelSub: grant.sub,
      });

      const initialCookies = await context.cookies();
      const initialSessionCookie = initialCookies.find(
        (c) => c.name === "authjs.session-token"
      )?.value;
      expect(initialSessionCookie).toBeTruthy();

      // First renewal: ordinary page navigation triggers refresh in proxy, persists cookie, and renders /dashboard.
      await suppressDevReloads(context);
      const page = await context.newPage();
      await page.goto("/dashboard");
      await expect(page).not.toHaveURL(/\/login/);
      await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();

      const firstRotatedCookie = (await context.cookies()).find(
        (c) => c.name === "authjs.session-token"
      )?.value;
      expect(firstRotatedCookie).toBeTruthy();
      expect(firstRotatedCookie).not.toBe(initialSessionCookie);

      const afterFirstCycle = await getIssuerGrant(issuerApi, grant.grantId);
      expect(afterFirstCycle.refreshCalls).toBe(1);
      expect(afterFirstCycle.reuseAttempts).toBe(0);

      // Second renewal in the same browser context without reseeding: wait past the 2s scaled refresh window.
      await patchIssuerGrant(issuerApi, grant.grantId, { expiresIn: 300 });
      await page.waitForTimeout(2_200);
      const prefsRes = await context.request.get("/api/user/preferences");
      expect(prefsRes.status()).toBe(200);
      await page.reload();
      await expect(page).not.toHaveURL(/\/login/);

      const secondRotatedCookie = (await context.cookies()).find(
        (c) => c.name === "authjs.session-token"
      )?.value;
      expect(secondRotatedCookie).toBeTruthy();
      expect(secondRotatedCookie).not.toBe(firstRotatedCookie);

      const afterSecondCycle = await getIssuerGrant(issuerApi, grant.grantId);
      expect(afterSecondCycle.refreshCalls).toBe(2);
      expect(afterSecondCycle.reuseAttempts).toBe(0);
    } finally {
      if (userId) await deleteFixtureUser(context.request, userId);
      await context.close();
      await issuerApi.dispose();
    }
  });

  test("handles simultaneous requests under strict single-use refresh token rotation", async ({
    browser,
    baseURL,
  }) => {
    const issuerApi = await request.newContext({ baseURL: ISSUER_URL });
    const context = await browser.newContext({ baseURL });
    let userId: string | undefined;

    try {
      const grant = await createIssuerGrant(issuerApi, {
        roles: [],
        expiresIn: 300,
        delayMs: 120,
      });
      userId = await createFixtureSession(context.request, "USER", {
        refreshToken: grant.refreshToken,
        accessTokenExpiresAt: Date.now() - 1_000,
        idToken: grant.idToken,
        zitadelSub: grant.sub,
      });

      const cookieValue = (await context.cookies()).find(
        (c) => c.name === "authjs.session-token"
      )?.value;
      expect(cookieValue).toBeTruthy();

      // Fire 5 concurrent requests carrying the exact same expired cookie.
      const responses = await Promise.all(
        Array.from({ length: 5 }, () =>
          fetch(`${baseURL}/api/user/preferences`, {
            headers: { cookie: `authjs.session-token=${cookieValue}` },
          })
        )
      );

      for (const response of responses) {
        expect(response.status).toBe(200);
        expect(response.headers.get("set-cookie")).toContain(
          "authjs.session-token="
        );
      }

      const summary = await getIssuerGrant(issuerApi, grant.grantId);
      expect(summary.refreshCalls).toBe(1);
      expect(summary.reuseAttempts).toBe(0);
      expect(summary.revoked).toBe(false);
    } finally {
      if (userId) await deleteFixtureUser(context.request, userId);
      await context.close();
      await issuerApi.dispose();
    }
  });

  test("revokes admin access immediately when admin role is removed on refresh", async ({
    browser,
    baseURL,
  }) => {
    const issuerApi = await request.newContext({ baseURL: ISSUER_URL });
    const context = await browser.newContext({ baseURL });
    let userId: string | undefined;

    try {
      const grant = await createIssuerGrant(issuerApi, {
        roles: ["admin"],
        expiresIn: 300,
      });
      userId = await createFixtureSession(context.request, "ADMIN", {
        refreshToken: grant.refreshToken,
        accessTokenExpiresAt: Date.now() - 1_000,
        idToken: grant.idToken,
        zitadelSub: grant.sub,
      });

      // Confirm admin access succeeds while admin role is still present.
      const initialAdminRes = await context.request.get("/api/admin/cron");
      expect(initialAdminRes.status()).toBe(200);

      // Remove admin role at the provider and seed an expired session carrying the rotated refresh token.
      const afterFirstRefresh = await getIssuerGrant(issuerApi, grant.grantId);
      await patchIssuerGrant(issuerApi, grant.grantId, { roles: [] });
      await deleteFixtureUser(context.request, userId);
      userId = await createFixtureSession(context.request, "ADMIN", {
        refreshToken: afterFirstRefresh.currentRefreshToken,
        accessTokenExpiresAt: Date.now() - 1_000,
        idToken: afterFirstRefresh.currentIdToken,
        zitadelSub: grant.sub,
      });

      // Next request refreshes, strips ADMIN from both current request and browser cookie.
      const downgradedRes = await context.request.get("/api/admin/cron");
      expect(downgradedRes.status()).toBe(403);

      // Ordinary user endpoints continue to work, while admin remains blocked.
      const userRes = await context.request.get("/api/user/preferences");
      expect(userRes.status()).toBe(200);
      const repeatedAdminRes = await context.request.get("/api/admin/cron");
      expect(repeatedAdminRes.status()).toBe(403);
    } finally {
      if (userId) await deleteFixtureUser(context.request, userId);
      await context.close();
      await issuerApi.dispose();
    }
  });

  test("ends access and clears session cookie on provider revocation", async ({
    browser,
    baseURL,
  }) => {
    const issuerApi = await request.newContext({ baseURL: ISSUER_URL });
    const context = await browser.newContext({ baseURL });
    let userId: string | undefined;

    try {
      const grant = await createIssuerGrant(issuerApi, {
        roles: [],
        revoked: true,
      });
      userId = await createFixtureSession(context.request, "USER", {
        refreshToken: grant.refreshToken,
        accessTokenExpiresAt: Date.now() - 1_000,
        idToken: grant.idToken,
        zitadelSub: grant.sub,
      });

      const apiRes = await context.request.get("/api/user/preferences");
      expect(apiRes.status()).toBe(401);
      expect(apiRes.headers()["set-cookie"]).toContain("Max-Age=0");

      // Browser cookie is cleared and protected pages redirect to /login.
      const cookies = await context.cookies();
      expect(
        cookies.find((c) => c.name === "authjs.session-token")?.value ?? ""
      ).toBe("");

      await suppressDevReloads(context);
      const page = await context.newPage();
      await page.goto("/dashboard");
      await expect(page).toHaveURL(/\/login/);
    } finally {
      if (userId) await deleteFixtureUser(context.request, userId);
      await context.close();
      await issuerApi.dispose();
    }
  });

  test("the OIDC fixture rejects an unregistered post-logout return", async ({
    baseURL,
    request,
  }) => {
    const response = await request.get(`${ISSUER_URL}/oidc/v1/end_session`, {
      params: {
        post_logout_redirect_uri: new URL(
          "/unregistered-logout-return",
          baseURL
        ).href,
      },
      maxRedirects: 0,
    });

    expect(response.status()).toBe(400);
    expect(response.headers()).not.toHaveProperty("location");
  });

  test("revokes provider refresh token on sign-out and sends refreshed id_token_hint on shared logout", async ({
    browser,
    baseURL,
  }) => {
    const issuerApi = await request.newContext({ baseURL: ISSUER_URL });
    const context = await browser.newContext({ baseURL });
    let userId: string | undefined;

    try {
      const grant = await createIssuerGrant(issuerApi, {
        roles: [],
        expiresIn: 300,
      });
      userId = await createFixtureSession(context.request, "USER", {
        refreshToken: grant.refreshToken,
        accessTokenExpiresAt: Date.now() - 1_000,
        idToken: grant.idToken,
        zitadelSub: grant.sub,
      });

      await suppressDevReloads(context);
      const page = await context.newPage();
      await page.goto("/dashboard");
      await expect(page).not.toHaveURL(/\/login/);

      const afterRefresh = await getIssuerGrant(issuerApi, grant.grantId);
      expect(afterRefresh.refreshCalls).toBe(1);

      // Shared sign-out uses the refreshed id_token_hint, clears cookie, and revokes refresh token.
      const postLogoutRedirectUri =
        process.env.AUTH_POST_LOGOUT_REDIRECT_URI || new URL("/", baseURL).href;
      const endSessionRequest = page.waitForRequest((req) =>
        req.url().startsWith(`${ISSUER_URL}/oidc/v1/end_session`)
      );
      await page.getByRole("button", { name: "Menu da conta" }).click();
      await page
        .getByRole("button", {
          name: "Terminar sessão nesta aplicação e no AuthNEI",
        })
        .click();

      const endSessionUrl = new URL((await endSessionRequest).url());
      expect(endSessionUrl.searchParams.get("id_token_hint")).toBe(
        afterRefresh.currentIdToken
      );
      expect(endSessionUrl.searchParams.get("post_logout_redirect_uri")).toBe(
        postLogoutRedirectUri
      );

      await expect(page).toHaveURL(postLogoutRedirectUri);
      const afterSignOut = await getIssuerGrant(issuerApi, grant.grantId);
      expect(afterSignOut.revokeCalls).toBe(1);
      expect(afterSignOut.revoked).toBe(true);

      const postLogoutApi = await context.request.get("/api/user/preferences");
      expect(postLogoutApi.status()).toBe(401);
    } finally {
      if (userId) await deleteFixtureUser(context.request, userId);
      await context.close();
      await issuerApi.dispose();
    }
  });

  test("app-only sign-out revokes the provider refresh token and blocks cookie replay", async ({
    browser,
    baseURL,
  }) => {
    const issuerApi = await request.newContext({ baseURL: ISSUER_URL });
    const context = await browser.newContext({ baseURL });
    let userId: string | undefined;

    try {
      const grant = await createIssuerGrant(issuerApi, {
        roles: [],
        expiresIn: 300,
      });
      userId = await createFixtureSession(context.request, "USER", {
        refreshToken: grant.refreshToken,
        accessTokenExpiresAt: Date.now() - 1_000,
        idToken: grant.idToken,
        zitadelSub: grant.sub,
      });

      const preRotationCookie = (await context.cookies()).find(
        (c) => c.name === "authjs.session-token"
      )?.value;
      expect(preRotationCookie).toBeTruthy();

      await suppressDevReloads(context);
      const page = await context.newPage();
      await page.goto("/dashboard");
      await expect(page).not.toHaveURL(/\/login/);

      const postRotationCookie = (await context.cookies()).find(
        (c) => c.name === "authjs.session-token"
      )?.value;
      expect(postRotationCookie).toBeTruthy();
      expect(postRotationCookie).not.toBe(preRotationCookie);

      const beforeLogout = await getIssuerGrant(issuerApi, grant.grantId);
      expect(beforeLogout.refreshCalls).toBe(1);

      await page.getByRole("button", { name: "Menu da conta" }).click();
      await page
        .getByRole("button", { name: "Terminar sessão só nesta aplicação" })
        .click();
      await expect(page).toHaveURL(/\/$/);

      const afterLogout = await getIssuerGrant(issuerApi, grant.grantId);
      expect(afterLogout.revokeCalls).toBe(1);
      expect(afterLogout.revoked).toBe(true);

      // Replaying the original pre-rotation cookie (predecessor grace cache) fails closed.
      const preRotationReplay = await fetch(`${baseURL}/api/user/preferences`, {
        headers: { cookie: `authjs.session-token=${preRotationCookie}` },
      });
      expect(preRotationReplay.status).toBe(401);
      expect(preRotationReplay.headers.get("set-cookie")).toContain(
        "Max-Age=0"
      );

      // Replaying the still-fresh post-rotation cookie captured before sign-out also fails closed.
      const postRotationReplay = await fetch(
        `${baseURL}/api/user/preferences`,
        {
          headers: { cookie: `authjs.session-token=${postRotationCookie}` },
        }
      );
      expect(postRotationReplay.status).toBe(401);
      expect(postRotationReplay.headers.get("set-cookie")).toContain(
        "Max-Age=0"
      );
    } finally {
      if (userId) await deleteFixtureUser(context.request, userId);
      await context.close();
      await issuerApi.dispose();
    }
  });

  test("clears a fresh Unclassed session after global AuthNEI logout", async ({
    browser,
    baseURL,
  }) => {
    const issuerApi = await request.newContext({ baseURL: ISSUER_URL });
    const context = await browser.newContext({ baseURL });
    let userId: string | undefined;

    try {
      if (!E2E_SECRET) {
        throw new Error(
          "E2E_TEST_SECRET is required for session lifecycle E2E tests"
        );
      }
      const sessionRes = await context.request.post(
        "/api/auth/test-session?role=USER",
        {
          headers: { "x-e2e-secret": E2E_SECRET },
          data: {
            accessTokenExpiresAt: Date.now() + 10 * 60_000,
          },
        }
      );
      expect(sessionRes.status()).toBe(200);
      const seeded = (await sessionRes.json()) as {
        userId: string;
        authNeiSessionId: string;
      };
      userId = seeded.userId;

      await suppressDevReloads(context);
      const page = await context.newPage();
      await page.goto("/dashboard");
      await expect(page).toHaveURL(/\/dashboard/);

      // Simulate global logout in AuthNEI from another application.
      const endRes = await issuerApi.delete(
        `/v2/sessions/${encodeURIComponent(seeded.authNeiSessionId)}`
      );
      expect(endRes.status()).toBe(200);

      await page.reload();
      await expect(page).toHaveURL(/\/login/);
      const cookiesAfter = await context.cookies();
      expect(
        cookiesAfter.some((c) => c.name.includes("authjs.session-token"))
      ).toBe(false);
    } finally {
      if (userId) await deleteFixtureUser(context.request, userId);
      await context.close();
      await issuerApi.dispose();
    }
  });
});
