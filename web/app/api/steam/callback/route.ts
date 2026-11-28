import { withErrors } from "@/lib/server/errors";
import { browserFlowCookie, finishSteamLink, flowCookie, safeReturnTo } from "@/lib/server/steam-openid";
import { supabaseAdmin } from "@/lib/server/supabase";

export const GET = withErrors(async (request: Request) => {
  const callback = new URL(request.url);
  const secret = browserFlowCookie(request);
  const outcome = secret && await finishSteamLink(callback, secret, {
    async findFlow(state) {
      const { data, error } = await supabaseAdmin().from("steam_openid_links")
        .select("return_to").eq("state", state)
        .gt("expires_at", new Date().toISOString()).maybeSingle();
      if (error) throw error;
      return data ? { returnTo: data.return_to } : null;
    },
    async completeFlow(state, steamId64) {
      const { data, error } = await supabaseAdmin().rpc("finish_steam_openid_link", {
        p_state: state,
        p_steam_id64: steamId64,
      });
      if (error) throw error;
      if (data === "linked" || data === "taken" || data === null) return data;
      throw new Error("Unexpected Steam link result");
    },
  });

  const returnTo = outcome ? safeReturnTo(outcome.returnTo, callback.origin) : null;
  const destination = new URL(returnTo ?? "/sell", callback.origin);
  destination.searchParams.set("steam", outcome ? outcome.status : "error");
  const headers = new Headers({ "Cache-Control": "no-store", Location: destination.href });
  if (outcome) headers.set("Set-Cookie", flowCookie("", callback.origin, 0));
  return new Response(null, { status: 303, headers });
});
