import "next-auth";
import "next-auth/jwt";

import type { AuthNeiRole } from "@/lib/auth-nei-roles";

declare module "next-auth" {
  interface Session {
    error?: "RefreshAccessTokenError" | "RefreshAccessTokenTransientError";
    user: {
      id: string;
      role: "USER" | "ADMIN";
      roles: AuthNeiRole[];
      zitadelSub: string;
      name?: string | null;
      email?: string | null;
      image?: string | null;
    };
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    accessToken?: string;
    accessTokenExpiresAt?: number;
    accessTokenRefreshAt?: number;
    refreshToken?: string;
    idToken?: string;
    idTokenHint?: string;
    localUserId?: string;
    role?: "USER" | "ADMIN";
    authNeiRoles?: AuthNeiRole[];
    authNeiSessionId?: string;
    zitadelSub?: string;
    error?: "RefreshAccessTokenError" | "RefreshAccessTokenTransientError";
  }
}
