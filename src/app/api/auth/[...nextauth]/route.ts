import { NextResponse } from "next/server";

import { runWithSessionUnavailableContext } from "@/lib/auth-refresh";
import { defineHandler } from "@/lib/defineHandler";
import {
  isRotatedSessionRequest,
  isSessionCookieDeletionOnly,
  isSupersededSessionRequest,
  resolveUnavailableSessionResponse,
  stripSessionSetCookies,
} from "@/lib/session-cookie";
import { handlers } from "@/auth";

const NO_STORE_HEADERS = {
  "Cache-Control": "private, no-cache, no-store",
  Expires: "0",
  Pragma: "no-cache",
};

// NextAuth owns OIDC callbacks, CSRF and session issuance.
export const GET = defineHandler({
  auth: false,
  handler: async ({ request }) => {
    const isSessionEndpoint = request.nextUrl.pathname === "/api/auth/session";
    // Reject delayed /api/auth/session requests carrying an already-rotated
    // predecessor without emitting Set-Cookie: Max-Age=0, so they cannot erase
    // the newer rotated cookie already stored by the browser.
    if (isSessionEndpoint && (await isSupersededSessionRequest(request))) {
      return NextResponse.json(null, { headers: NO_STORE_HEADERS });
    }

    const { result: response, unavailable, rotatedToken, confirmedEnded } =
      await runWithSessionUnavailableContext(() => handlers.GET(request));
    if (
      isSessionEndpoint &&
      response.ok &&
      isSessionCookieDeletionOnly(response)
    ) {
      const unavailableResponse = await resolveUnavailableSessionResponse(
        request,
        response,
        { unavailable, rotatedToken }
      );
      if (unavailableResponse) {
        return unavailableResponse;
      }
      if (!confirmedEnded && (await isRotatedSessionRequest(request))) {
        return stripSessionSetCookies(response);
      }
    }

    return response;
  },
});
export const POST = defineHandler({
  auth: false,
  handler: async ({ request }) => {
    const isSessionEndpoint = request.nextUrl.pathname === "/api/auth/session";
    const supersededBefore =
      isSessionEndpoint && (await isSupersededSessionRequest(request));
    const { result: response, unavailable, rotatedToken, confirmedEnded } =
      await runWithSessionUnavailableContext(() => handlers.POST(request));
    // Preserve Auth.js CSRF validation on POST /api/auth/session, and strip
    // deletion-only session-cookie Max-Age=0 wipes if the predecessor was
    // superseded or AuthNEI session verification was temporarily unavailable
    // (persisting rotated credentials when a refresh succeeded beforehand).
    if (
      isSessionEndpoint &&
      response.ok &&
      isSessionCookieDeletionOnly(response)
    ) {
      const unavailableResponse = await resolveUnavailableSessionResponse(
        request,
        response,
        { unavailable, rotatedToken }
      );
      if (unavailableResponse) {
        return unavailableResponse;
      }
      if (supersededBefore || (!confirmedEnded && (await isRotatedSessionRequest(request)))) {
        return stripSessionSetCookies(response);
      }
    }
    return response;
  },
});
