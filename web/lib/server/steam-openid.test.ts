import { describe, expect, it, vi } from "vitest";

import { finishSteamLink, safeReturnTo, startSteamLink, type SteamCallbackDeps } from "./steam-openid";

const origin = "https://vaultix.example";
const now = Date.parse("2026-11-28T12:00:00Z");
const steamId64 = "76561197960265729";

function fixture() {
  const { secret, redirectUrl } = startSteamLink(origin);
  const login = new URL(redirectUrl);
  const returnTo = login.searchParams.get("openid.return_to")!;
  const callback = new URL(returnTo);
  const claimedId = `http://steamcommunity.com/openid/id/${steamId64}`;
  for (const [name, value] of Object.entries({
    ns: "http://specs.openid.net/auth/2.0",
    mode: "id_res",
    op_endpoint: "https://steamcommunity.com/openid/login",
    claimed_id: claimedId,
    identity: claimedId,
    return_to: returnTo,
    response_nonce: "2026-11-28T12:00:00Znonce",
    assoc_handle: "association",
    signed: "op_endpoint,claimed_id,identity,return_to,response_nonce,assoc_handle",
    sig: "signature",
  })) callback.searchParams.set("openid." + name, value);
  const fetchAssertion = vi.fn<typeof fetch>().mockImplementation(async () =>
    new Response("ns:http://specs.openid.net/auth/2.0\nis_valid:true\n"));
  const findFlow = vi.fn<SteamCallbackDeps["findFlow"]>().mockResolvedValue({
    returnTo: "/sell",
  });
  const completeFlow = vi.fn<SteamCallbackDeps["completeFlow"]>().mockResolvedValueOnce("linked").mockResolvedValue(null);
  return { callback, secret, deps: { fetchAssertion, findFlow, completeFlow, now } };
}

describe("Steam OpenID", () => {
  it("accepts a valid assertion and passes only the verified Steam ID and state to storage", async () => {
    const { callback, secret, deps } = fixture();
    await expect(finishSteamLink(callback, secret, deps)).resolves.toEqual({ returnTo: "/sell", status: "linked" });
    const [endpoint, request] = deps.fetchAssertion.mock.calls[0];
    expect(endpoint).toBe("https://steamcommunity.com/openid/login");
    expect(request?.method).toBe("POST");
    expect((request?.body as URLSearchParams).get("openid.mode")).toBe("check_authentication");
    expect(deps.completeFlow).toHaveBeenCalledWith(callback.searchParams.get("state"), steamId64);
  });

  it("rejects the assertion when Steam returns is_valid:false", async () => {
    const { callback, secret, deps } = fixture();
    deps.fetchAssertion.mockResolvedValue(new Response("is_valid:false\n"));
    await expect(finishSteamLink(callback, secret, deps)).resolves.toEqual({ returnTo: "/sell", status: "error" });
    expect(deps.completeFlow).not.toHaveBeenCalled();
  });

  it("rejects a wrong claimed host before calling Steam", async () => {
    const { callback, secret, deps } = fixture();
    callback.searchParams.set("openid.claimed_id", `https://other.example/openid/id/${steamId64}`);
    await expect(finishSteamLink(callback, secret, deps)).resolves.toMatchObject({ status: "error" });
    expect(deps.fetchAssertion).not.toHaveBeenCalled();
  });

  it("rejects a mismatched browser or replayed callback", async () => {
    const { callback, secret, deps } = fixture();
    await expect(finishSteamLink(callback, startSteamLink(origin).secret, deps)).resolves.toBeNull();
    const results = await Promise.all([
      finishSteamLink(callback, secret, deps),
      finishSteamLink(callback, secret, deps),
    ]);
    expect(results).toContainEqual({ returnTo: "/sell", status: "linked" });
    expect(results).toContain(null);
    expect(deps.completeFlow).toHaveBeenCalledTimes(2);
  });

  it("preserves an internal destination when the Steam ID is already taken", async () => {
    const { callback, secret, deps } = fixture();
    deps.completeFlow.mockResolvedValueOnce("taken");
    await expect(finishSteamLink(callback, secret, deps)).resolves.toEqual({ returnTo: "/sell", status: "taken" });
  });

  it("rejects external return paths and preserves internal paths", () => {
    for (const input of ["https://other.example", "//other.example", "/\\other.example", "/a/..//other.example"]) {
      expect(safeReturnTo(input, origin)).toBeNull();
    }
    expect(safeReturnTo("/sell?source=cs2#form", origin)).toBe("/sell?source=cs2#form");
  });
});
