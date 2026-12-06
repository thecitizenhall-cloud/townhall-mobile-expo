import { test } from "node:test";
import assert from "node:assert/strict";
import { createClient } from "@supabase/supabase-js";
import { entryDeps, resolveEntry } from "./entryRoute.ts";

const user = async () => "u1";
const profileOf = (profile, error = null) => async () => ({ profile, error });
const never = () => new Promise(() => {});

test("no session goes to login", async () => {
  assert.equal(await resolveEntry({ getUserId: async () => null, getProfile: profileOf(null) }), "/auth/login");
});

test("an onboarded resident with a neighborhood goes to the feed", async () => {
  const r = await resolveEntry({ getUserId: user, getProfile: profileOf({ onboarded: true, neighborhood_id: "n1" }) });
  assert.equal(r, "/tabs/feed");
});

test("a missing profile row, or onboarded unset, starts onboarding", async () => {
  assert.equal(await resolveEntry({ getUserId: user, getProfile: profileOf(null) }), "/onboarding/account");
  assert.equal(await resolveEntry({ getUserId: user, getProfile: profileOf({ onboarded: false, neighborhood_id: "n1" }) }), "/onboarding/account");
});

test("onboarded without a neighborhood goes to the neighborhood step", async () => {
  const r = await resolveEntry({ getUserId: user, getProfile: profileOf({ onboarded: true, neighborhood_id: null }) });
  assert.equal(r, "/onboarding/neighborhood");
});

test("a failed profile read is unreachable, not onboarding", async () => {
  const r = await resolveEntry({ getUserId: user, getProfile: profileOf(null, { message: "TypeError: Network request failed" }) });
  assert.equal(r, "unreachable");
});

test("a throw anywhere is unreachable", async () => {
  const boom = async () => { throw new Error("offline"); };
  assert.equal(await resolveEntry({ getUserId: boom, getProfile: profileOf(null) }), "unreachable");
  assert.equal(await resolveEntry({ getUserId: user, getProfile: boom }), "unreachable");
});

test("a profile read that hangs times out into unreachable", async () => {
  const t0 = Date.now();
  const r = await resolveEntry({ getUserId: user, getProfile: never }, 50);
  assert.equal(r, "unreachable");
  assert.ok(Date.now() - t0 < 1000);
});

test("a session read that hangs times out too", async () => {
  assert.equal(await resolveEntry({ getUserId: never, getProfile: profileOf(null) }, 50), "unreachable");
});

// The real supabase client against a fake network, so the auth and PostgREST
// behaviour under test is the installed library's, not a stub's.
const KEY = "sb-test-auth-token";
const jwt = (exp) => {
  const b = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b({ alg: "HS256" })}.${b({ sub: "u1", exp })}.sig`;
};
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const offline = async () => { throw new TypeError("Network request failed"); };

// autoRefreshToken is on, as in lib/supabase.ts.
function clientWith(t, fetch, { expired }) {
  const exp = Math.floor(Date.now() / 1000) + (expired ? -3600 : 3600);
  const mem = new Map([[KEY, JSON.stringify({ access_token: jwt(exp), refresh_token: "r1", expires_at: exp, expires_in: 3600, token_type: "bearer", user: { id: "u1" } })]]);
  const storage = { getItem: async (k) => mem.get(k) ?? null, setItem: async (k, v) => { mem.set(k, v); }, removeItem: async (k) => { mem.delete(k); } };
  const client = createClient("https://example.supabase.co", "anon", {
    auth: { storage, storageKey: KEY, autoRefreshToken: true, persistSession: true, detectSessionInUrl: false },
    global: { fetch },
  });
  t.after(() => client.auth.stopAutoRefresh());
  return { client, stored: () => mem.has(KEY) };
}

// auth-js backs off for about 25s before giving up on a refresh. Run its timers
// 1000x faster and keep its retry logging out of the test output.
function fastTimers(t) {
  const real = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...a) => real(fn, (ms ?? 0) / 1000, ...a);
  t.mock.method(console, "error", () => {});
  t.after(() => { globalThis.setTimeout = real; });
}
const LONG = 30_000_000; // 30s once scaled: only the library's own answer can decide these

test("real client: expired token offline is unreachable, not login, and keeps the session", async (t) => {
  fastTimers(t);
  const { client, stored } = clientWith(t, offline, { expired: true });
  assert.equal(await resolveEntry(entryDeps(client), LONG), "unreachable");
  assert.equal(await resolveEntry(entryDeps(client), LONG), "unreachable", "the retry, answered from auth-js's failure cooldown");
  assert.equal(stored(), true);
});

test("real client: a revoked refresh token reaches login on the first attempt", async (t) => {
  fastTimers(t);
  const revoked = async () => json(400, { code: "refresh_token_not_found", message: "Invalid Refresh Token" });
  const { client, stored } = clientWith(t, revoked, { expired: true });
  assert.equal(await resolveEntry(entryDeps(client), LONG), "/auth/login");
  assert.equal(stored(), false);
});

test("real client: valid token offline is unreachable", async (t) => {
  fastTimers(t);
  const { client } = clientWith(t, offline, { expired: false });
  assert.equal(await resolveEntry(entryDeps(client), LONG), "unreachable");
});

test("real client: no profile row goes to onboarding, which single() would break", async (t) => {
  // PostgREST's answer to each: an object request for zero rows is a 406.
  const noRow = async (_url, init) => {
    const accept = new Headers(init?.headers).get("accept") ?? "";
    return accept.includes("vnd.pgrst.object")
      ? json(406, { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned", details: "The result contains 0 rows", hint: null })
      : json(200, []);
  };
  const { client } = clientWith(t, noRow, { expired: false });
  assert.equal(await resolveEntry(entryDeps(client), 5000), "/onboarding/account");
});

// #96: the server refuses an access token the client still thinks is good.
// One fake server for both APIs: PostgREST accepts only `good` as a bearer,
// and the refresh endpoint answers as each test says.
const PROFILE = { onboarded: true, neighborhood_id: "n1" };
const rejectedJwt = () => json(401, { code: "PGRST301", details: "None of the keys was able to decode the JWT", hint: null, message: "No suitable key or wrong key type" });
const badApikey = () => json(401, { message: "Invalid API key", hint: "Double check your API key." });
function server({ good = "new-token", rest, refresh, logout = () => new Response(null, { status: 204 }), refusedWith = rejectedJwt }) {
  const calls = { refresh: 0, logout: 0, rest: 0, logoutScopes: [] };
  const fetch = async (url, init) => {
    const u = String(url);
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    if (u.includes("/auth/v1/token")) { calls.refresh++; return refresh(); }
    if (u.includes("/auth/v1/logout")) { calls.logout++; calls.logoutScopes.push(new URL(u).searchParams.get("scope")); return logout(); }
    calls.rest++;
    if (rest) return rest();
    if (auth !== `Bearer ${good}`) return refusedWith();
    const accept = new Headers(init?.headers).get("accept") ?? "";
    return json(200, accept.includes("vnd.pgrst.object") ? PROFILE : [PROFILE]);
  };
  return { fetch, calls };
}
const issued = () => {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  return json(200, { access_token: "new-token", refresh_token: "r2", expires_in: 3600, expires_at: exp, token_type: "bearer", user: { id: "u1" } });
};
const expiredJwt = () => json(401, { code: "PGRST303", details: null, hint: null, message: "JWT expired" });
const refused = (code) => () => json(400, { code: 400, error_code: code, msg: "Invalid Refresh Token: Refresh Token Not Found" });

test("real client #96: a refused token refreshes once and goes on to the feed, no sign-in", async (t) => {
  fastTimers(t);
  for (const [name, refusedWith] of Object.entries({ PGRST301: rejectedJwt, PGRST303: expiredJwt })) {
    const s = server({ refresh: issued, refusedWith });
    const { client, stored } = clientWith(t, s.fetch, { expired: false });
    assert.equal(await resolveEntry(entryDeps(client), LONG), "/tabs/feed", name);
    assert.equal(s.calls.refresh, 1, name);
    assert.equal(stored(), true, name);
  }
});

test("real client #96: a session ended on the server reaches login, though the token has not expired", async (t) => {
  // auth-js keeps a session whose access token is unexpired even after the
  // refresh is refused, so this is the case that stays on Try again for an
  // hour unless the entry route clears it.
  fastTimers(t);
  // refresh_token_already_used is dead too: GoTrue answers it only outside its
  // reuse window, and revokes the whole session family when it does.
  const dead = ["refresh_token_not_found", "refresh_token_already_used", "session_not_found", "session_expired", "user_not_found", "user_banned"];
  for (const code of dead) {
    const s = server({ refresh: refused(code) });
    const { client, stored } = clientWith(t, s.fetch, { expired: false });
    assert.equal(await resolveEntry(entryDeps(client), LONG), "/auth/login", code);
    assert.equal(stored(), false, code);
    assert.deepEqual(s.calls.logoutScopes, ["local"], `${code}: this device only, not every device`);
  }
});

test("real client #96: a wrong apikey is not a dead session: no refresh, session kept", async (t) => {
  fastTimers(t);
  const s = server({ rest: badApikey, refresh: issued });
  const { client, stored } = clientWith(t, s.fetch, { expired: false });
  assert.equal(await resolveEntry(entryDeps(client), LONG), "unreachable");
  assert.equal(s.calls.refresh, 0);
  assert.equal(stored(), true);
});

test("real client #96: a refresh refused for any other reason keeps the session", async (t) => {
  fastTimers(t);
  const answers = {
    "offline": offline,
    "server error": () => json(500, { message: "boom" }),
    "wrong apikey": badApikey,
    // A coded answer is not by itself a dead session.
    "rate limited": () => json(429, { code: 429, error_code: "over_request_rate_limit", msg: "Request rate limit reached" }),
  };
  for (const [name, refresh] of Object.entries(answers)) {
    const s = server({ refresh });
    const { client, stored } = clientWith(t, s.fetch, { expired: false });
    assert.equal(await resolveEntry(entryDeps(client), LONG), "unreachable", name);
    assert.equal(stored(), true, name);
    assert.equal(s.calls.logout, 0, name);
  }
});

test("real client #96: a server that refuses even the new token ends on Try again after one refresh", async (t) => {
  fastTimers(t);
  const s = server({ good: "nothing", refresh: issued });
  const { client } = clientWith(t, s.fetch, { expired: false });
  assert.equal(await resolveEntry(entryDeps(client), LONG), "unreachable");
  assert.equal(s.calls.refresh, 1);
  assert.equal(s.calls.rest, 2);
});

test("real client #96: Try again inside the refresh cooldown is not read as a new token", async (t) => {
  fastTimers(t);
  const s = server({ refresh: () => json(500, { message: "boom" }) });
  const { client, stored } = clientWith(t, s.fetch, { expired: false });
  assert.equal(await resolveEntry(entryDeps(client), LONG), "unreachable");
  const first = { ...s.calls }; // a 5xx is retried within the first attempt
  assert.equal(await resolveEntry(entryDeps(client), LONG), "unreachable");
  assert.equal(s.calls.refresh, first.refresh, "the second attempt is answered from the cooldown");
  assert.equal(s.calls.rest, first.rest + 1, "and does not re-read the profile on the old token");
  assert.equal(stored(), true);
});

test("real client #96: a local sign-out that fails keeps the resident on Try again, not on login", async (t) => {
  // The session is still stored, so login would be wrong: the next launch
  // would find it and come straight back here.
  fastTimers(t);
  const s = server({ refresh: refused("refresh_token_not_found"), logout: () => json(500, { message: "boom" }) });
  const { client, stored } = clientWith(t, s.fetch, { expired: false });
  assert.equal(await resolveEntry(entryDeps(client), LONG), "unreachable");
  assert.equal(stored(), true);
});

test("a session gone by the time a refresh succeeds is login", async () => {
  let reads = 0;
  const r = await resolveEntry({
    getUserId: async () => (reads++ === 0 ? "u1" : null),
    getProfile: profileOf(null, { code: "PGRST301" }),
    refresh: async () => "ok",
    clearSession: async () => {},
  });
  assert.equal(r, "/auth/login");
});
