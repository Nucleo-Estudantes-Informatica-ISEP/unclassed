import { defineConfig, devices } from "@playwright/test";

const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3000";
const appPort = new URL(baseURL).port || "3000";
const issuer =
  process.env.PLAYWRIGHT_OIDC_ISSUER_URL ?? "http://127.0.0.1:3418";
process.env.AUTH_ISSUER_URL = issuer;
process.env.AUTH_POST_LOGOUT_REDIRECT_URI =
  process.env.AUTH_POST_LOGOUT_REDIRECT_URI?.trim() || new URL("/", baseURL).href;
process.env.AUTH_ROLE_CLAIM ??= "urn:zitadel:iam:org:project:e2e-global:roles";

export default defineConfig({
  testDir: "./tests/e2e",
  globalSetup: "./tests/e2e/global-setup.ts",
  globalTeardown: "./tests/e2e/global-teardown.ts",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  failOnFlakyTests: !!process.env.CI,
  workers: process.env.CI ? 2 : undefined,
  retries: process.env.CI ? 1 : 0,
  reporter: [["list"], ["html", { open: "never" }]],
  use: {
    baseURL,
    trace: "on-first-retry",
  },
  webServer: [
    {
      command: "node tests/e2e/oidc-issuer.mjs",
      url: `${issuer}/.well-known/openid-configuration`,
    },
    {
      command: `pnpm dev --port ${appPort}`,
      url: `${baseURL}/api/health`,
      timeout: 120_000,
    },
  ],
  projects: [
    {
      name: "user",
      testMatch: "**/user/**/*.spec.ts",
      use: {
        ...devices["Desktop Chrome"],
        storageState: "tests/e2e/.auth/user.json",
      },
    },
    {
      name: "admin",
      testMatch: "**/admin/**/*.spec.ts",
      use: {
        ...devices["Desktop Chrome"],
        storageState: "tests/e2e/.auth/admin.json",
      },
    },
  ],
});
