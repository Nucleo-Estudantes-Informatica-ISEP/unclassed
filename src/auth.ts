import { cookies, headers } from "next/headers";
import NextAuth, { AuthError } from "next-auth";
import Zitadel from "next-auth/providers/zitadel";

import { getMissingAuthEnvVars, isAuthConfigured } from "@/lib/auth-config";
import { getAuthNeiRoles, isAdmin } from "@/lib/auth-nei-roles";
import {
  buildAuthScopes,
  checkAuthNeiSession,
  computeAccessTokenRefreshAt,
  consumeRequestSessionVerified,
  extractAuthNeiSessionId,
  hasRotatedRefreshToken,
  isRefreshTokenRevoked,
  isSupersededRefreshToken,
  markSessionCheckEnded,
  markSessionCheckUnavailable,
  needsProviderTokenRefresh,
  parseEmailVerifiedClaim,
  refreshProviderToken,
  revokeProviderRefreshToken,
} from "@/lib/auth-refresh";
import {
  appReturnPath,
  EMAIL_VERIFICATION_COOKIE,
  emailVerificationCookieOptions,
  readEmailVerificationRecovery,
} from "@/lib/email-verification-recovery";
import { env } from "@/lib/env";
import { syncLocalUserFromOidc } from "@/lib/local-user";
import { logger, safeError } from "@/lib/logger";

function getClaim(
  claims: Record<string, unknown> | undefined,
  key: string
): string | null {
  const value = claims?.[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

const missingAuthEnvVars = getMissingAuthEnvVars();
const authConfigured = isAuthConfigured();
const authDebugEnabled = env.AUTH_DEBUG;
const isProductionBuild =
  env.NEXT_PHASE === "phase-production-build" ||
  env.npm_lifecycle_event === "build";

if (!authConfigured && env.NODE_ENV === "production" && !isProductionBuild) {
  throw new Error(
    `Auth is not configured. Missing environment variables: ${missingAuthEnvVars.join(", ")}`
  );
}

const providers = authConfigured
  ? [
      {
        ...Zitadel({
          issuer: env.AUTH_ISSUER_URL,
          clientId: env.AUTH_CLIENT_ID,
          clientSecret: env.AUTH_CLIENT_SECRET,
          authorization: { params: { scope: buildAuthScopes(env.AUTH_SCOPES) } },
        }),
        idToken: false,
      },
    ]
  : [];

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers,
  trustHost: env.AUTH_TRUST_HOST,
  secret: env.AUTH_SECRET,
  logger: {
    error(error) {
      const errorType =
        error instanceof AuthError &&
        error.type === (error.constructor as { type?: string }).type
          ? error.type
          : "AuthError";
      logger.error({ errorType }, "Auth.js request failed");
    },
  },
  pages: { signIn: "/login" },
  session: { strategy: "jwt" },
  events: {
    async signOut(message) {
      if ("token" in message && message.token?.refreshToken) {
        await revokeProviderRefreshToken(message.token.refreshToken, {
          issuer: env.AUTH_ISSUER_URL,
          clientId: env.AUTH_CLIENT_ID,
          clientSecret: env.AUTH_CLIENT_SECRET,
          debug: authDebugEnabled,
          accessTokenExpiresAt: message.token.accessTokenExpiresAt,
          onError: (error) => {
            if (authDebugEnabled) {
              logger.error(
                safeError(error),
                "[auth][revoke] Failed to revoke ZITADEL refresh token"
              );
            }
          },
        });
      }
    },
  },
  callbacks: {
    async signIn({ account, profile }) {
      if (account?.provider !== "zitadel") return true;

      const claims = (profile ?? {}) as Record<string, unknown>;
      const sub = getClaim(claims, "sub") || account.providerAccountId || null;
      if (!sub) return false;

      const verified = parseEmailVerifiedClaim(claims);
      if (verified !== true) {
        logger.warn("AuthNEI sign-in blocked by email verification requirement");
        const jar = await cookies();
        const previous = readEmailVerificationRecovery(
          jar.get(EMAIL_VERIFICATION_COOKIE)?.value
        );
        const hint =
          getClaim(claims, "preferred_username") ||
          getClaim(claims, "email") ||
          "";
        if (!previous?.attempted || previous.subject !== sub) {
          const destination = appReturnPath(
            jar.get("__Secure-authjs.callback-url")?.value ??
              jar.get("authjs.callback-url")?.value
          );
          jar.set(
            EMAIL_VERIFICATION_COOKIE,
            JSON.stringify({ subject: sub, hint, destination, attempted: false }),
            emailVerificationCookieOptions(
              process.env.NODE_ENV === "production"
            )
          );
        }
        return "/verify-email";
      }
      const jar = await cookies();
      if (jar.has(EMAIL_VERIFICATION_COOKIE))
        jar.delete(EMAIL_VERIFICATION_COOKIE);
      return true;
    },
    async jwt({ token, account, profile, trigger }) {
      if (
        typeof account?.id_token === "string" &&
        account.id_token.length > 0
      ) {
        token.idTokenHint = account.id_token;
        token.idToken = account.id_token;
      }

      if (account) {
        const issuedAt = Date.now();
        const accessTokenExpiresAt = account.expires_at
          ? account.expires_at * 1000
          : undefined;
        token.accessToken = account.access_token;
        token.accessTokenExpiresAt = accessTokenExpiresAt;
        token.accessTokenRefreshAt =
          typeof accessTokenExpiresAt === "number"
            ? computeAccessTokenRefreshAt(issuedAt, accessTokenExpiresAt)
            : undefined;
        token.refreshToken = account.refresh_token;
        token.authNeiSessionId = extractAuthNeiSessionId(
          profile as Record<string, unknown> | undefined,
          account.id_token
        );
        token.error = undefined;
      }

      if (authDebugEnabled && account) {
        logger.info({ trigger }, "[auth][jwt]");
      }

      if (account && profile) {
        const claims = profile as Record<string, unknown>;
        const sub =
          getClaim(claims, "sub") ||
          account.providerAccountId ||
          token.sub ||
          null;

        if (!sub) {
          throw new Error("OIDC login did not include a subject claim.");
        }

        const authNeiRoles = getAuthNeiRoles(claims, env.AUTH_ROLE_CLAIM);
        const localUser = await syncLocalUserFromOidc({
          sub,
          email: getClaim(claims, "email") || token.email,
          name: getClaim(claims, "name") || token.name,
          emailVerified: parseEmailVerifiedClaim(claims),
        });

        token.localUserId = localUser.id;
        token.authNeiRoles = authNeiRoles;
        token.role = isAdmin({ authNeiRoles }) ? "ADMIN" : "USER";
        token.zitadelSub = sub;
        token.name = localUser.name;
        token.email = localUser.email;

        return token;
      }

      if (
        token.error ||
        !token.authNeiSessionId?.trim() ||
        isRefreshTokenRevoked(token.refreshToken)
      ) {
        return null;
      }

      let didRefresh = needsProviderTokenRefresh(token);
      let activeToken = token;
      if (didRefresh) {
        const refreshed = await refreshProviderToken(token, {
          issuer: env.AUTH_ISSUER_URL,
          clientId: env.AUTH_CLIENT_ID,
          clientSecret: env.AUTH_CLIENT_SECRET,
          roleClaim: env.AUTH_ROLE_CLAIM,
          debug: authDebugEnabled,
          onError: (error) => {
            if (authDebugEnabled) {
              logger.error(
                safeError(error),
                "[auth][refresh] Failed to refresh ZITADEL session"
              );
            }
          },
        });
        if (refreshed.error) {
          if (refreshed.error === "RefreshAccessTokenTransientError") {
            markSessionCheckUnavailable(
              refreshed.refreshToken &&
                refreshed.refreshToken !== token.refreshToken
                ? { ...refreshed, error: undefined }
                : undefined
            );
          }
          return null;
        }
        activeToken = refreshed;
      }

      let requestId: string | null = null;
      try {
        requestId = (await headers()).get("x-request-id");
      } catch {
        // Outside a Next.js request context (e.g. unit tests).
      }
      if (
        consumeRequestSessionVerified(
          requestId,
          activeToken.authNeiSessionId,
          activeToken.accessToken
        )
      ) {
        return activeToken;
      }

      let sessionStatus = await checkAuthNeiSession(
        activeToken.authNeiSessionId,
        activeToken.accessToken,
        { issuer: env.AUTH_ISSUER_URL }
      );
      if (
        sessionStatus === "unauthorized" &&
        !didRefresh &&
        token.refreshToken &&
        !isRefreshTokenRevoked(token.refreshToken) &&
        !isSupersededRefreshToken(token.refreshToken)
      ) {
        didRefresh = true;
        const refreshed = await refreshProviderToken(token, {
          issuer: env.AUTH_ISSUER_URL,
          clientId: env.AUTH_CLIENT_ID,
          clientSecret: env.AUTH_CLIENT_SECRET,
          roleClaim: env.AUTH_ROLE_CLAIM,
          debug: authDebugEnabled,
          onError: (error) => {
            if (authDebugEnabled) {
              logger.error(
                safeError(error),
                "[auth][refresh] Failed to refresh ZITADEL session"
              );
            }
          },
        });
        if (refreshed.error) {
          if (refreshed.error === "RefreshAccessTokenTransientError") {
            markSessionCheckUnavailable(
              refreshed.refreshToken &&
                refreshed.refreshToken !== token.refreshToken
                ? { ...refreshed, error: undefined }
                : undefined
            );
          }
          return null;
        }
        activeToken = refreshed;
        sessionStatus = await checkAuthNeiSession(
          activeToken.authNeiSessionId,
          activeToken.accessToken,
          { issuer: env.AUTH_ISSUER_URL }
        );
      }

      if (sessionStatus === "unavailable") {
        markSessionCheckUnavailable(didRefresh ? activeToken : undefined);
        return null;
      }
      if (sessionStatus !== "active") {
        if (sessionStatus === "ended" && !hasRotatedRefreshToken(activeToken.refreshToken)) {
          markSessionCheckEnded();
        }
        return null;
      }

      return activeToken;
    },
    async session({ session, token }) {
      if (authDebugEnabled) {
        logger.info("[auth][session]");
      }

      const authNeiRoles = token.error ? [] : (token.authNeiRoles ?? []);
      session.error = token.error;
      session.user = {
        ...session.user,
        id: token.localUserId as string,
        role: isAdmin({ authNeiRoles }) ? "ADMIN" : "USER",
        roles: authNeiRoles,
        zitadelSub: token.zitadelSub as string,
        name: (token.name as string) || session.user?.name,
        email: (token.email as string) || session.user?.email,
      };

      return session;
    },
  },
});
