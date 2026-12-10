import { NextResponse } from "next/server";

import { defineHandler } from "@/lib/defineHandler";
import { isSupersededSessionRequest } from "@/lib/session-cookie";
import { handlers } from "@/auth";

// NextAuth owns OIDC callbacks, CSRF and session issuance.
export const GET = defineHandler({
  auth: false,
  handler: async ({ request }) => {
    // Reject delayed /api/auth/session requests carrying an already-rotated
    // predecessor without emitting Set-Cookie: Max-Age=0, so they cannot erase
    // the newer rotated cookie already stored by the browser.
    if (
      request.nextUrl.pathname === "/api/auth/session" &&
      (await isSupersededSessionRequest(request))
    ) {
      return NextResponse.json(null, {
        headers: {
          "Cache-Control": "private, no-cache, no-store",
          Expires: "0",
          Pragma: "no-cache",
        },
      });
    }
    return handlers.GET(request);
  },
});
export const POST = defineHandler({
  auth: false,
  handler: ({ request }) => handlers.POST(request),
});
