import { createHash, randomBytes } from "node:crypto";

const ENDPOINT = "https://steamcommunity.com/openid/login";
const NAMESPACE = "http://specs.openid.net/auth/2.0";
const SELECT_IDENTIFIER = NAMESPACE + "/identifier_select";
const CALLBACK = "/api/steam/callback";
const REQUIRED_SIGNED_FIELDS = [
  "op_endpoint", "return_to", "response_nonce", "assoc_handle", "claimed_id", "identity",
];

export const FLOW_TTL_SECONDS = 600;
export const FLOW_COOKIE = "vaultix-steam-link";
const RANDOM_TOKEN = /^[0-9a-f]{64}$/;

export function safeReturnTo(input: string | null, origin: string): string | null {
  if (!input || !input.startsWith("/") || input.startsWith("//") || /[\\\s]/u.test(input)) return null;
  const url = new URL(input, origin);
  if (url.origin !== origin || url.pathname.startsWith("//")) return null;
  return url.pathname + url.search + url.hash;
}

export function browserFlowCookie(request: Request): string | null {
  for (const cookie of (request.headers.get("cookie") ?? "").split(";")) {
    const [name, value] = cookie.trim().split("=");
    if (name === FLOW_COOKIE && RANDOM_TOKEN.test(value ?? "")) return value;
  }
  return null;
}

export function flowCookie(secret: string, origin: string, maxAge = FLOW_TTL_SECONDS): string {
  const secure = origin.startsWith("https:") ? "; Secure" : "";
  return `${FLOW_COOKIE}=${secret}; Path=${CALLBACK}; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`;
}

export function stateFor(secret: string): string {
  return createHash("sha256").update(secret).digest("hex");
}

export function startSteamLink(origin: string) {
  const secret = randomBytes(32).toString("hex");
  const state = stateFor(secret);
  const returnUrl = new URL(CALLBACK, origin);
  returnUrl.searchParams.set("state", state);

  const redirectUrl = new URL(ENDPOINT);
  redirectUrl.search = new URLSearchParams({
    "openid.ns": NAMESPACE,
    "openid.mode": "checkid_setup",
    "openid.return_to": returnUrl.href,
    "openid.realm": origin + "/",
    "openid.identity": SELECT_IDENTIFIER,
    "openid.claimed_id": SELECT_IDENTIFIER,
  }).toString();
  return { secret, state, redirectUrl: redirectUrl.href };
}

export interface SteamLink {
  returnTo: string;
}

export interface SteamCallbackDeps {
  findFlow(state: string): Promise<SteamLink | null>;
  completeFlow(state: string, steamId64: string): Promise<"linked" | "taken" | null>;
  fetchAssertion?: typeof fetch;
  now?: number;
}

export async function verifySteamAssertion(
  callback: URL,
  state: string,
  fetchAssertion = fetch,
  now = Date.now(),
): Promise<string | null> {
  const expectedReturn = new URL(CALLBACK, callback.origin);
  expectedReturn.searchParams.set("state", state);
  const params = callback.searchParams;
  if (
    callback.pathname !== CALLBACK ||
    params.getAll("state").length !== 1 ||
    params.get("state") !== state ||
    params.get("openid.ns") !== NAMESPACE ||
    params.get("openid.mode") !== "id_res" ||
    !params.get("openid.sig") ||
    params.get("openid.op_endpoint") !== ENDPOINT ||
    params.get("openid.return_to") !== expectedReturn.href
  ) return null;

  const claimedId = params.get("openid.claimed_id") ?? "";
  const steamId64 = /^https?:\/\/steamcommunity\.com\/openid\/id\/(\d{17})$/.exec(claimedId)?.[1];
  if (!steamId64 || params.get("openid.identity") !== claimedId) return null;
  const accountId = BigInt(steamId64) - 76561197960265728n;
  if (accountId <= 0n || accountId > 0xffffffffn) return null;

  const signed = new Set(params.get("openid.signed")?.split(","));
  if (!REQUIRED_SIGNED_FIELDS.every((field) => signed.has(field) && params.has("openid." + field))) {
    return null;
  }

  const nonce = params.get("openid.response_nonce") ?? "";
  const nonceTime = Date.parse(nonce.slice(0, 20));
  const age = now - nonceTime;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/.test(nonce) || !(age >= -60_000 && age <= FLOW_TTL_SECONDS * 1000)) {
    return null;
  }

  const body = new URLSearchParams();
  for (const [name, value] of params) {
    if (!name.startsWith("openid.")) continue;
    if (body.has(name)) return null;
    body.set(name, value);
  }
  body.set("openid.mode", "check_authentication");

  const response = await fetchAssertion(ENDPOINT, {
    method: "POST",
    body,
    cache: "no-store",
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) return null;
  const lines = (await response.text()).split(/\r?\n/);
  const verdicts = lines.filter((line) => line.startsWith("is_valid:"));
  return verdicts.length === 1 && verdicts[0] === "is_valid:true" ? steamId64 : null;
}

export async function finishSteamLink(callback: URL, secret: string, deps: SteamCallbackDeps) {
  const state = stateFor(secret);
  if (callback.searchParams.get("state") !== state) return null;
  const flow = await deps.findFlow(state);
  if (!flow) return null;

  // A signed return_to binds the assertion to this exact state. Consuming
  // the state atomically rejects a replay across concurrent invocations.
  const steamId64 = await verifySteamAssertion(callback, state, deps.fetchAssertion, deps.now);
  if (!steamId64) return { returnTo: flow.returnTo, status: "error" as const };
  const status = await deps.completeFlow(state, steamId64);
  return status ? { returnTo: flow.returnTo, status } : null;
}
