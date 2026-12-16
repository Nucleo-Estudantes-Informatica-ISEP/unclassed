import { randomUUID } from "node:crypto";
import { createServer } from "node:http";

const issuer = new URL(process.env.AUTH_ISSUER_URL);
const postLogoutRedirectUri =
  process.env.AUTH_POST_LOGOUT_REDIRECT_URI ||
  new URL("/", process.env.PLAYWRIGHT_BASE_URL ?? "http://localhost:3000").href;
const roleClaim =
  process.env.AUTH_ROLE_CLAIM || "urn:zitadel:iam:org:project:e2e-global:roles";
function formUrlEncode(value) {
  return new URLSearchParams({ value }).toString().slice("value=".length);
}

const expectedBasicAuth =
  process.env.AUTH_CLIENT_ID && process.env.AUTH_CLIENT_SECRET
    ? `Basic ${Buffer.from(
        `${formUrlEncode(process.env.AUTH_CLIENT_ID)}:${formUrlEncode(process.env.AUTH_CLIENT_SECRET)}`
      ).toString("base64")}`
    : null;

function hasValidClientAuth(request) {
  if (!expectedBasicAuth) return true;
  return request.headers.authorization === expectedBasicAuth;
}

const grants = new Map();
const refreshTokenToGrant = new Map();
const accessTokenToGrant = new Map();
const endedSessions = new Set();

async function readBody(request) {
  const chunks = [];
  for await (const chunk of request) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(response, status, payload) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(payload));
}

function summarizeGrant(grant) {
  return {
    grantId: grant.grantId,
    sub: grant.sub,
    roles: grant.roles,
    emailVerified: grant.emailVerified,
    revoked: grant.revoked,
    refreshCalls: grant.refreshCalls,
    reuseAttempts: grant.reuseAttempts,
    revokeCalls: grant.revokeCalls,
    revokedTokens: grant.revokedTokens,
    currentRefreshToken: grant.currentRefreshToken,
    currentIdToken: grant.currentIdToken,
  };
}

createServer(async (request, response) => {
  const url = new URL(request.url, issuer);
  const { pathname } = url;

  if (pathname === "/.well-known/openid-configuration") {
    return sendJson(response, 200, {
      issuer: issuer.origin,
      authorization_endpoint: new URL("/authorize", issuer).href,
      token_endpoint: new URL("/oauth/v2/token", issuer).href,
      userinfo_endpoint: new URL("/oidc/v1/userinfo", issuer).href,
      revocation_endpoint: new URL("/oauth/v2/revoke", issuer).href,
      end_session_endpoint: new URL("/oidc/v1/end_session", issuer).href,
      jwks_uri: new URL("/jwks", issuer).href,
      code_challenge_methods_supported: ["S256"],
    });
  }

  if (pathname === "/authorize") {
    response.writeHead(200, { "content-type": "text/html" });
    response.end("<h1>Fixture AuthNEI</h1>");
    return;
  }

  if (pathname === "/oidc/v1/end_session") {
    const redirectUri = url.searchParams.get("post_logout_redirect_uri");
    if (redirectUri === postLogoutRedirectUri) {
      response.writeHead(302, { location: postLogoutRedirectUri });
      response.end();
      return;
    }
    if (redirectUri !== null) {
      return sendJson(response, 400, {
        error: "invalid_post_logout_redirect_uri",
      });
    }
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("Logged out");
    return;
  }

  if (pathname === "/__control/grants" && request.method === "POST") {
    const body = JSON.parse((await readBody(request)) || "{}");
    const grantId = randomUUID();
    const sub = body.sub || `e2e-sub-${grantId}`;
    const initialRefreshToken = `rt-${grantId}-1`;
    const initialIdToken = `id-${grantId}-1`;
    const grant = {
      grantId,
      sub,
      roles: Array.isArray(body.roles) ? body.roles : [],
      emailVerified:
        typeof body.emailVerified === "boolean" ? body.emailVerified : true,
      expiresIn: typeof body.expiresIn === "number" ? body.expiresIn : 300,
      delayMs: typeof body.delayMs === "number" ? body.delayMs : 0,
      revoked: Boolean(body.revoked),
      seq: 1,
      currentRefreshToken: initialRefreshToken,
      currentIdToken: initialIdToken,
      refreshCalls: 0,
      reuseAttempts: 0,
      revokeCalls: 0,
      revokedTokens: [],
    };
    grants.set(grantId, grant);
    refreshTokenToGrant.set(initialRefreshToken, grantId);
    return sendJson(response, 201, {
      ...summarizeGrant(grant),
      refreshToken: initialRefreshToken,
      idToken: initialIdToken,
    });
  }

  if (pathname.startsWith("/__control/grants/")) {
    const grantId = pathname.slice("/__control/grants/".length);
    const grant = grants.get(grantId);
    if (!grant) {
      return sendJson(response, 404, { error: "not_found" });
    }

    if (request.method === "GET") {
      return sendJson(response, 200, summarizeGrant(grant));
    }

    if (request.method === "PATCH") {
      const patch = JSON.parse((await readBody(request)) || "{}");
      if (Array.isArray(patch.roles)) grant.roles = patch.roles;
      if (typeof patch.emailVerified === "boolean")
        grant.emailVerified = patch.emailVerified;
      if (typeof patch.revoked === "boolean") grant.revoked = patch.revoked;
      if (typeof patch.expiresIn === "number")
        grant.expiresIn = patch.expiresIn;
      if (typeof patch.delayMs === "number") grant.delayMs = patch.delayMs;
      return sendJson(response, 200, summarizeGrant(grant));
    }
  }

  if (pathname === "/oauth/v2/token" && request.method === "POST") {
    if (!hasValidClientAuth(request)) {
      return sendJson(response, 401, { error: "invalid_client" });
    }
    const params = new URLSearchParams(await readBody(request));
    if (params.get("grant_type") !== "refresh_token") {
      return sendJson(response, 400, { error: "unsupported_grant_type" });
    }

    const refreshToken = params.get("refresh_token") || "";
    const grantId = refreshTokenToGrant.get(refreshToken);
    const grant = grantId ? grants.get(grantId) : null;

    if (!grant || grant.revoked) {
      return sendJson(response, 400, { error: "invalid_grant" });
    }

    // Enforce ZITADEL-style strict single-use rotation with reuse detection.
    if (refreshToken !== grant.currentRefreshToken) {
      grant.reuseAttempts += 1;
      grant.revoked = true;
      return sendJson(response, 400, {
        error: "invalid_grant",
        error_description: "refresh token already rotated",
      });
    }

    grant.refreshCalls += 1;
    if (grant.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, grant.delayMs));
    }

    if (grant.revoked || refreshToken !== grant.currentRefreshToken) {
      grant.reuseAttempts += 1;
      grant.revoked = true;
      return sendJson(response, 400, {
        error: "invalid_grant",
        error_description: "refresh token already rotated",
      });
    }

    grant.seq += 1;
    const accessToken = `at-${grant.grantId}-${grant.seq}`;
    const nextRefreshToken = `rt-${grant.grantId}-${grant.seq}`;
    const nextIdToken = `id-${grant.grantId}-${grant.seq}`;

    grant.currentRefreshToken = nextRefreshToken;
    grant.currentIdToken = nextIdToken;
    refreshTokenToGrant.set(nextRefreshToken, grant.grantId);
    accessTokenToGrant.set(accessToken, grant.grantId);

    return sendJson(response, 200, {
      access_token: accessToken,
      token_type: "Bearer",
      expires_in: grant.expiresIn,
      refresh_token: nextRefreshToken,
      id_token: nextIdToken,
    });
  }

  if (pathname === "/oidc/v1/userinfo" && request.method === "GET") {
    const authHeader = request.headers.authorization || "";
    const accessToken = authHeader.startsWith("Bearer ")
      ? authHeader.slice("Bearer ".length)
      : "";
    const grantId = accessTokenToGrant.get(accessToken);
    const grant = grantId ? grants.get(grantId) : null;

    if (!grant || grant.revoked) {
      response.writeHead(401).end();
      return;
    }

    const claims = {
      sub: grant.sub,
      email_verified: grant.emailVerified,
    };
    if (grant.roles.length > 0) {
      claims[roleClaim] = Object.fromEntries(
        grant.roles.map((role) => [role, { org: "e2e" }])
      );
    }
    return sendJson(response, 200, claims);
  }

  if (pathname.startsWith("/v2/sessions/")) {
    const sessionId = decodeURIComponent(pathname.slice("/v2/sessions/".length));
    if (request.method === "DELETE") {
      endedSessions.add(sessionId);
      return sendJson(response, 200, { ok: true });
    }
    if (request.method === "GET") {
      const authHeader = request.headers.authorization || "";
      const accessToken = authHeader.startsWith("Bearer ")
        ? authHeader.slice("Bearer ".length)
        : "";
      if (!accessToken) {
        response.writeHead(401).end();
        return;
      }
      if (endedSessions.has(sessionId)) {
        response.writeHead(404).end();
        return;
      }
      const grantId = accessTokenToGrant.get(accessToken);
      if (grantId) {
        const grant = grants.get(grantId);
        if (!grant || grant.revoked) {
          response.writeHead(401).end();
          return;
        }
        return sendJson(response, 200, { session: { id: sessionId } });
      }
      if (accessToken === "e2e-test-token" && sessionId.startsWith("e2e-session-")) {
        return sendJson(response, 200, { session: { id: sessionId } });
      }
      response.writeHead(401).end();
      return;
    }
  }

  if (pathname === "/oauth/v2/revoke" && request.method === "POST") {
    if (!hasValidClientAuth(request)) {
      return sendJson(response, 401, { error: "invalid_client" });
    }
    const params = new URLSearchParams(await readBody(request));
    const token = params.get("token") || "";
    const grantId = refreshTokenToGrant.get(token);
    const grant = grantId ? grants.get(grantId) : null;
    if (grant && token === grant.currentRefreshToken) {
      grant.revoked = true;
      grant.revokeCalls += 1;
      grant.revokedTokens.push(token);
    }
    return sendJson(response, 200, {});
  }

  response.writeHead(404).end();
}).listen(Number(issuer.port), "127.0.0.1");
