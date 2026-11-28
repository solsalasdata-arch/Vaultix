import { requireUser } from "@/lib/server/auth";
import { ApiError, withErrors } from "@/lib/server/errors";
import { FLOW_TTL_SECONDS, flowCookie, safeReturnTo, startSteamLink } from "@/lib/server/steam-openid";
import { supabaseAdmin } from "@/lib/server/supabase";

export const GET = withErrors(async (request: Request) => {
  const { privyUserId } = await requireUser(request);
  const url = new URL(request.url);
  const returnTo = safeReturnTo(url.searchParams.get("returnTo") ?? "/sell", url.origin);
  if (!returnTo) throw new ApiError("bad_request");

  const flow = startSteamLink(url.origin);
  const { error } = await supabaseAdmin().from("steam_openid_links").upsert({
    privy_user_id: privyUserId,
    state: flow.state,
    return_to: returnTo,
    expires_at: new Date(Date.now() + FLOW_TTL_SECONDS * 1000).toISOString(),
  }, { onConflict: "privy_user_id" });
  if (error) throw error;

  const headers = new Headers({
    "Cache-Control": "no-store",
    "Set-Cookie": flowCookie(flow.secret, url.origin),
  });
  // Browser clients authenticate with a bearer header, then navigate to the
  // returned URL. This keeps the Privy token out of the Steam redirect.
  if (request.headers.get("accept") === "application/json") {
    return Response.json({ redirectUrl: flow.redirectUrl }, { headers });
  }
  headers.set("Location", flow.redirectUrl);
  return new Response(null, { status: 303, headers });
});
