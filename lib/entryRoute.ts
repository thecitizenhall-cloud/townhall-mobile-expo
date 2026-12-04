// Where the app opens to, decided once at launch (app/index.tsx).
//
// "unreachable" is its own answer. It used to be folded into "not onboarded":
// a failed profile read and a missing profile both came back as null, so an
// onboarded resident who opened the app without a connection was sent back to
// onboarding step 1. A read that hangs instead of failing gets the same answer
// after ENTRY_TIMEOUT_MS, instead of a spinner for as long as the network
// stack takes to give up (about 30s on a phone with Wi-Fi off).

import { isAuthSessionMissingError, type SupabaseClient } from "@supabase/supabase-js";

export type EntryRoute =
  | "/auth/login"
  | "/onboarding/account"
  | "/onboarding/neighborhood"
  | "/tabs/feed"
  | "unreachable";

export type EntryProfile = { onboarded?: boolean | null; neighborhood_id?: string | null } | null;

export type EntryDeps = {
  // The signed-in user's id, or null when there is no session.
  getUserId: () => Promise<string | null>;
  // A profile read. `profile` is null when the row does not exist; `error` is
  // set when the read itself failed and the answer is unknown.
  getProfile: (userId: string) => Promise<{ profile: EntryProfile; error: unknown }>;
  // Asks the auth server for a new token. "dead" is the server saying the
  // session no longer exists; "failed" is anything else, network included.
  refresh: () => Promise<"ok" | "dead" | "failed">;
  // Drops the stored session on this device.
  clearSession: () => Promise<void>;
};

export const ENTRY_TIMEOUT_MS = 10_000;

async function decide(deps: EntryDeps): Promise<EntryRoute> {
  const userId = await deps.getUserId();
  if (!userId) return "/auth/login";

  let read = await deps.getProfile(userId);

  // The server refusing a token the client still thinks is good: the signing
  // key was rotated, or the session was ended elsewhere. Waiting does not fix
  // it until the token expires, about an hour (#96). Refresh once and ask
  // again. If the auth server says the session is gone, clear it here: the
  // client keeps a session whose access token has not expired yet even after
  // its refresh is refused, so without this the resident would stay on Try
  // again. Only once, so a server that keeps refusing ends on Try again
  // rather than looping.
  if (jwtRejected(read.error)) {
    const refreshed = await deps.refresh();
    if (refreshed === "dead") {
      await deps.clearSession();
      return (await deps.getUserId()) ? "unreachable" : "/auth/login";
    }
    // A failed refresh, including one answered from the client's failure
    // cooldown without asking the server, is not a new token.
    if (refreshed !== "ok") return "unreachable";
    const again = await deps.getUserId();
    if (!again) return "/auth/login";
    read = await deps.getProfile(again);
  }

  const { profile, error } = read;
  if (error) return "unreachable";

  // Both, not onboarded alone — web gates on both too (pages/app.jsx:219,
  // :275, :400). A resident with neighborhood_id null reaches the feed
  // unscoped: platform-wide posts, an empty council record, and Jackson
  // bulletins served to a Lakewood resident. They have an account already,
  // so send them to the neighborhood step rather than back to the top.
  if (!profile?.onboarded) return "/onboarding/account";
  if (!profile.neighborhood_id) return "/onboarding/neighborhood";
  return "/tabs/feed";
}

// PostgREST's codes for a JWT it will not accept: PGRST301 cannot be
// verified, PGRST303 failed its claims (expired). Keyed on the code, not on
// 401: a wrong apikey is also a 401, from the gateway and with no code, and
// that is our configuration, which no refresh or sign-in fixes.
const JWT_REJECTED = new Set(["PGRST301", "PGRST303"]);
function jwtRejected(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && JWT_REJECTED.has(code);
}

// The auth server's codes for a refresh that can never succeed. Anything else
// (a network failure, a 5xx, a wrong apikey) leaves the session alone.
// session_not_found never arrives as a code: auth-js turns it into an
// AuthSessionMissingError, checked separately below.
const SESSION_DEAD = new Set([
  "refresh_token_not_found",
  "refresh_token_already_used",
  "session_not_found",
  "session_expired",
  "user_not_found",
  "user_banned",
]);

// Never rejects. A throw or a timeout is "unreachable". The race settles once,
// so an answer arriving after the timeout cannot navigate away from Try again.
export function resolveEntry(deps: EntryDeps, timeoutMs: number = ENTRY_TIMEOUT_MS): Promise<EntryRoute> {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<EntryRoute>((resolve) => {
    timer = setTimeout(() => resolve("unreachable"), timeoutMs);
  });
  const decided = decide(deps).catch((): EntryRoute => "unreachable");
  return Promise.race([decided, timeout]).finally(() => clearTimeout(timer));
}

// The real reads.
export function entryDeps(client: SupabaseClient): EntryDeps {
  return {
    // With an expired token and no network, getSession returns session: null
    // WITH an error while the session stays in storage. That is "we don't
    // know", not "signed out". A revoked refresh token is different: the client
    // clears the session as it starts, so this reads as no session: login.
    getUserId: async () => {
      const { data, error } = await client.auth.getSession();
      if (error) throw error;
      return data.session?.user.id ?? null;
    },
    // maybeSingle, not single: no row is an answer (data null, no error) and
    // still means onboarding. With single it is an error, so a resident with
    // no profile row would be stuck on Try again.
    getProfile: async (id) => {
      const { data, error } = await client
        .from("profiles")
        .select("onboarded, neighborhood_id")
        .eq("id", id)
        .maybeSingle();
      return { profile: data, error };
    },
    refresh: async () => {
      const { error } = await client.auth.refreshSession();
      if (!error) return "ok";
      if (isAuthSessionMissingError(error)) return "dead";
      return typeof error.code === "string" && SESSION_DEAD.has(error.code) ? "dead" : "failed";
    },
    // Local scope: this device only. The server already refused this token,
    // and signOut treats its 401 for the logout call as done.
    clearSession: async () => {
      await client.auth.signOut({ scope: "local" });
    },
  };
}
