import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const mockEnv = vi.hoisted(() => ({
  E2E_TEST_SECRET: "a-secret-that-is-long-enough-32c" as string | undefined, // gitleaks:allow
  AUTH_SECRET: "auth-secret-32-chars-long-minimum" as string | undefined, // gitleaks:allow
  NODE_ENV: "development" as string,
  DATABASE_URL: "mongodb://localhost:27017/unclassed_e2e",
}));

vi.mock("@/lib/env", () => ({ env: mockEnv }));
vi.mock("next-auth/jwt", () => ({ encode: vi.fn().mockResolvedValue("mock-token") }));
vi.mock("@/application/repositories/userRepository", () => ({
  create: vi.fn().mockResolvedValue({
    id: "user-123",
    name: "E2E User",
    email: "e2e@example.test",
    role: "USER",
  }),
  deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
}));

import { encode } from "next-auth/jwt";
import * as userRepo from "@/application/repositories/userRepository";
import { DELETE, POST } from "./route.dev";

function makeRequest(url: string, secret?: string, method: "POST" | "DELETE" = "POST", body?: unknown) {
  return new NextRequest(url, {
    method,
    headers: {
      ...(secret ? { "x-e2e-secret": secret } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

const VALID_SECRET = "a-secret-that-is-long-enough-32c"; // gitleaks:allow

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NODE_ENV", "development");
  mockEnv.NODE_ENV = "development";
  mockEnv.DATABASE_URL = "mongodb://localhost:27017/unclassed_e2e";
  mockEnv.E2E_TEST_SECRET = VALID_SECRET;
  mockEnv.AUTH_SECRET = "auth-secret-32-chars-long-minimum"; // gitleaks:allow
});

afterEach(() => vi.unstubAllEnvs());

describe("POST /api/auth/test-session", () => {
  test("returns 404 when x-e2e-secret header is missing", async () => {
    const res = await POST(makeRequest("http://localhost/api/auth/test-session"));
    expect(res.status).toBe(404);
    expect(userRepo.create).not.toHaveBeenCalled();
  });

  test("returns 404 when x-e2e-secret header does not match", async () => {
    const res = await POST(makeRequest("http://localhost/api/auth/test-session", "wrong-secret"));
    expect(res.status).toBe(404);
    expect(userRepo.create).not.toHaveBeenCalled();
  });

  test.each(["production", "test", undefined])("returns 404 with NODE_ENV=%s", async (environment) => {
    vi.stubEnv("NODE_ENV", environment);
    const res = await POST(makeRequest("http://localhost/api/auth/test-session", VALID_SECRET));
    expect(res.status).toBe(404);
    expect(userRepo.create).not.toHaveBeenCalled();
  });

  test("requires the dedicated fixture database", async () => {
    mockEnv.DATABASE_URL = "mongodb://localhost:27017/unclassed";
    const res = await POST(makeRequest("http://localhost/api/auth/test-session", VALID_SECRET));
    expect(res.status).toBe(404);
    expect(userRepo.create).not.toHaveBeenCalled();
  });

  test("returns 404 when E2E_TEST_SECRET is not configured", async () => {
    mockEnv.E2E_TEST_SECRET = undefined;
    const res = await POST(makeRequest("http://localhost/api/auth/test-session", VALID_SECRET));
    expect(res.status).toBe(404);
    expect(userRepo.create).not.toHaveBeenCalled();
  });

  test("returns 404 when header shares first 256 bytes of a long secret but differs after", async () => {
    mockEnv.E2E_TEST_SECRET = "s".repeat(300);
    const truncatedMatch = "s".repeat(256) + "x".repeat(44); // same first 256 bytes, wrong suffix
    const res = await POST(makeRequest("http://localhost/api/auth/test-session", truncatedMatch));
    expect(res.status).toBe(404);
    expect(userRepo.create).not.toHaveBeenCalled();
  });

  test("returns 500 when AUTH_SECRET is not configured", async () => {
    mockEnv.AUTH_SECRET = undefined;
    const res = await POST(makeRequest("http://localhost/api/auth/test-session", VALID_SECRET));
    expect(res.status).toBe(500);
    expect(userRepo.create).not.toHaveBeenCalled();
  });

  test("creates USER session with correct response, cookie and JWT payload", async () => {
    const res = await POST(makeRequest("http://localhost/api/auth/test-session?role=USER", VALID_SECRET));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      userId: "user-123",
      role: "USER",
      authNeiSessionId: "e2e-session-user-123",
    });
    expect(res.headers.get("set-cookie")).toContain("authjs.session-token=mock-token");
    expect(vi.mocked(encode)).toHaveBeenCalledWith(
      expect.objectContaining({
        token: expect.objectContaining({
          authNeiRoles: [],
          role: "USER",
          authNeiSessionId: "e2e-session-user-123",
        }),
      })
    );
  });

  test("creates ADMIN session with correct response, cookie and JWT payload", async () => {
    const res = await POST(makeRequest("http://localhost/api/auth/test-session?role=ADMIN", VALID_SECRET));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      userId: "user-123",
      role: "ADMIN",
      authNeiSessionId: "e2e-session-user-123",
    });
    expect(res.headers.get("set-cookie")).toContain("authjs.session-token=mock-token");
    expect(vi.mocked(encode)).toHaveBeenCalledWith(
      expect.objectContaining({
        token: expect.objectContaining({
          authNeiRoles: ["admin"],
          role: "ADMIN",
          authNeiSessionId: "e2e-session-user-123",
        }),
      })
    );
  });

  test("defaults to USER role when role param is absent", async () => {
    const res = await POST(makeRequest("http://localhost/api/auth/test-session", VALID_SECRET));
    expect(res.status).toBe(200);
    expect((await res.json()).role).toBe("USER");
  });

  test("defaults to USER role for unrecognised role values", async () => {
    const res = await POST(makeRequest("http://localhost/api/auth/test-session?role=SUPERUSER", VALID_SECRET));
    expect(res.status).toBe(200);
    expect((await res.json()).role).toBe("USER");
  });

  test("applies optional refresh fixture overrides when provided in JSON body", async () => {
    const res = await POST(
      makeRequest("http://localhost/api/auth/test-session?role=ADMIN", VALID_SECRET, "POST", {
        refreshToken: "rt-fixture-1",
        accessTokenExpiresAt: 123_456,
        idToken: "id-fixture-1",
        zitadelSub: "sub-fixture-1",
      })
    );
    expect(res.status).toBe(200);
    expect(vi.mocked(encode)).toHaveBeenCalledWith(
      expect.objectContaining({
        token: expect.objectContaining({
          refreshToken: "rt-fixture-1",
          accessTokenExpiresAt: 123_456,
          idToken: "id-fixture-1",
          idTokenHint: "id-fixture-1",
          zitadelSub: "sub-fixture-1",
        }),
      })
    );
  });

  test("rejects invalid JSON fixture overrides with 400", async () => {
    const res = await POST(
      makeRequest("http://localhost/api/auth/test-session", VALID_SECRET, "POST", {
        unknownField: true,
      })
    );
    expect(res.status).toBe(400);
    expect(userRepo.create).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/auth/test-session", () => {
  test("returns 404 when x-e2e-secret header is missing", async () => {
    const res = await DELETE(makeRequest("http://localhost/api/auth/test-session", undefined, "DELETE", { userId: "user-123" }));
    expect(res.status).toBe(404);
    expect(userRepo.deleteMany).not.toHaveBeenCalled();
  });

  test("returns 400 when userId is missing", async () => {
    const res = await DELETE(makeRequest("http://localhost/api/auth/test-session", VALID_SECRET, "DELETE", {}));
    expect(res.status).toBe(400);
    expect(userRepo.deleteMany).not.toHaveBeenCalled();
  });

  test("deletes only a fixture user matching the given ObjectId", async () => {
    const userId = "507f1f77bcf86cd799439011";
    const res = await DELETE(makeRequest("http://localhost/api/auth/test-session", VALID_SECRET, "DELETE", { userId }));
    expect(res.status).toBe(200);
    expect(vi.mocked(userRepo.deleteMany)).toHaveBeenCalledWith({ where: { id: userId, email: { startsWith: "e2e_", endsWith: "@example.test" } } });
  });
});
