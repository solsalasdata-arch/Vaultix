import { requireUser } from "@/lib/server/auth";
import { withErrors } from "@/lib/server/errors";
import { supabaseAdmin } from "@/lib/server/supabase";

/** The signed-in user, with their profile upserted on the way. */
export const GET = withErrors(async (req: Request) => {
  const { privyUserId, pubkey, email } = await requireUser(req);
  const { data, error } = await supabaseAdmin().from("profiles")
    .select("steam_id64").eq("privy_user_id", privyUserId).single();
  if (error) throw error;
  return Response.json({ privyUserId, pubkey, email, steamId64: data.steam_id64 }, {
    headers: { "Cache-Control": "no-store" },
  });
});
