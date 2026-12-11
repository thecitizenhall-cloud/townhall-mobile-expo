import { useEffect, useRef, useState } from "react";
import {
  View, Text, StyleSheet, ActivityIndicator, TouchableOpacity, Alert,
} from "react-native";
import { WebView } from "react-native-webview";
import { useLocalSearchParams, router } from "expo-router";
import { supabase } from "../../lib/supabase";
import { attestationStatement, recordAttestation } from "../../lib/attestation";
import { useTheme, useStyles, type Palette } from "../../lib/themeContext";
import { useWebTheme } from "../../lib/useWebTheme";
import { armDeadline, withDeadline } from "../../lib/deadline";
import { createProvingGuard } from "../../lib/provingGuard";

// The ZK proof is generated in a WebView using the same snarkjs + WASM artifacts
// that the web app uses. This avoids shipping a React Native snarkjs port while
// keeping the exact same cryptographic circuit (residency.wasm + residency.zkey).
const SITE_URL = process.env.EXPO_PUBLIC_SITE_URL ?? "https://www.townhallcafe.org";
// Proof verification is the Supabase edge function — the same endpoint the web
// app hits (OnboardingScreen.jsx / VerifyResidencyModal.jsx). There is no
// Next.js /api/zk-verify route, so SITE_URL must NOT be used for verify.
const SUPABASE_URL = process.env.EXPO_PUBLIC_SUPABASE_URL ?? "";
// The prover page is the only thing this WebView should ever navigate to.
const SITE_ORIGIN = SITE_URL.replace(/^(https?:\/\/[^/]+).*$/, "$1");
// How long the prover page gets to post "ready" before we stop waiting.
const READY_TIMEOUT_MS = 20000;
// How long proving may go QUIET before the screen gives up and offers a retry.
// An inactivity deadline, not a total one: the prover page fetches snarkjs, the
// wasm and the zkey (about 8 MB) at the moment proving starts and the WebView
// cache is off, so on a slow link a fixed total deadline restarted the download
// from zero on every retry and could never finish. Every message from the page
// re-arms it, including the "progress" beacon injected below.
const PROVING_TIMEOUT_MS = 120000;
// How long the server verification call may take once the proof is in hand.
const VERIFY_TIMEOUT_MS = 60000;
// Best-effort activity signal that needs no web change: the page itself posts
// only ready / proof_generated / proof_error, so this reports each finished
// network resource (snarkjs, wasm, zkey) as { type: "progress" }. If it never
// fires the deadline degrades to a plain 120 s of silence, as before.
const PROGRESS_BEACON = `
  (function () {
    try {
      var post = function () {
        window.ReactNativeWebView && window.ReactNativeWebView.postMessage(JSON.stringify({ type: "progress" }));
      };
      if (window.PerformanceObserver) {
        new PerformanceObserver(post).observe({ type: "resource", buffered: false });
      }
    } catch (e) {}
  })();
  true;
`;

// CQ-MOB-3: first-five-minutes auto-follow, mirrors web's
// VerifyResidencyModal.jsx seedWatchers() — /api/seed-watchers keys
// neighborhood_scores by SLUG, so resolve the uuid first. Fire-and-forget: a
// failure here must never block onboarding.
async function seedWatchers(neighborhoodId: string, accessToken: string | undefined, userId: string) {
  try {
    const { data: hood } = await supabase.from("neighborhoods")
      .select("slug").eq("id", neighborhoodId).maybeSingle();
    if (!hood?.slug || !accessToken) return;
    fetch(`${SITE_URL}/api/seed-watchers`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ user_id: userId, neighborhood_id: hood.slug }),
    }).catch(() => {});
  } catch { /* non-blocking */ }
}

export default function OnboardingZKProof() {
  const T = useTheme();
  const s = useStyles(makeStyles);
  const params = useLocalSearchParams<{
    neighborhoodId: string;
    neighborhoodName: string;
    cityId: string;
    lat: string;
    lng: string;
  }>();

  const webRef = useRef<WebView>(null);
  const webTheme = useWebTheme(webRef);
  const [status, setStatus] = useState<"idle" | "proving" | "done" | "error">("idle");
  const [statusMsg, setStatusMsg] = useState("Waiting to start…");
  const [attested, setAttested] = useState(false);
  const [webReady, setWebReady] = useState(false); // WebView has posted "ready"
  const [attempt, setAttempt] = useState(0);        // bumped to remount the WebView
  const [stopped, setStopped] = useState(false);    // WebView unmounted after a failure/timeout

  // The prover page never loading used to be a terminal state: only onMessage
  // was wired, so offline, a 5xx from /zk-prover or a dead render process all
  // left webReady false and the button disabled on "Preparing…" for good.
  // Every one of those now lands in the error block, which has a retry and
  // the "Read without verifying" exit.
  function loadFailed(why: string) {
    // Unmount the page too: a prover that is still running after we gave up
    // keeps burning CPU and data, and its late answer must not land (#97).
    setStopped(true);
    setWebReady(false);
    setStatus(prev => (prev === "done" ? prev : "error"));
    setStatusMsg(prev => (prev === "Residency verified!" ? prev : why));
  }

  // A load that neither fails nor posts "ready" (a stalled connection) fires
  // none of the WebView's error callbacks, so it gets a deadline too.
  useEffect(() => {
    if (webReady || stopped) return;
    const t = setTimeout(
      () => loadFailed("Couldn't load the residency prover. Check your connection and try again."),
      READY_TIMEOUT_MS,
    );
    return () => clearTimeout(t);
  }, [webReady, attempt, stopped]);

  // Proving had no deadline: once the button was pressed the ready deadline
  // above was already cleared, so a prover that never reported back left the
  // spinner up forever with no retry or exit on screen (#97). It is now an
  // inactivity deadline owned by the guard: expiry lands in the error block,
  // unmounts the WebView, and the guard drops anything that page still sends.
  const onExpireRef = useRef<() => void>(() => {});
  onExpireRef.current = () => loadFailed("Proving stopped responding. Check your connection and try again.");
  const guardRef = useRef<ReturnType<typeof createProvingGuard> | undefined>(undefined);
  if (!guardRef.current) {
    guardRef.current = createProvingGuard(PROVING_TIMEOUT_MS, () => onExpireRef.current());
  }
  const guard = guardRef.current;

  // The WebView for this attempt is the only one whose messages count.
  useEffect(() => { guard.open(attempt); }, [attempt]);

  useEffect(() => {
    if (status !== "proving") return;
    guard.arm();
    return () => guard.disarm();
  }, [status, attempt]);

  // Set params before page JS runs so they're available when the page posts "ready".
  // The page itself posts { type: "ready" } after its event listener is wired —
  // do NOT post "ready" here, because this script fires before page JS and the
  // listener would miss the subsequent injectJavaScript dispatch.
  const injectedJS = `
    (function() {
      // JSON.stringify, not interpolation. lat/lng were laundered through
      // parseFloat but neighborhoodId went in raw, and expo-router makes every
      // route deep-linkable under the "townhallcafe" scheme (app.json), so a
      // crafted link could close the string literal and run its own JavaScript
      // inside a WebView whose origin is the live site -- owning the
      // postMessage bridge handleMessage trusts below.
      window.TOWNHALL_ZK_PARAMS = ${JSON.stringify({
        lat: parseFloat(params.lat) || 0,
        lng: parseFloat(params.lng) || 0,
        neighborhoodId: String(params.neighborhoodId ?? ""),
      })};
    })();
    true;
  `;

  async function handleMessage(event: { nativeEvent: { data: string } }) {
    // Drop anything from a WebView that is no longer the live one (timed out,
    // replaced by "Try again"); any message from the live one is activity.
    if (!guard.accepts(attempt)) return;
    guard.touch(attempt);
    try {
      const msg = JSON.parse(event.nativeEvent.data);

      if (msg.type === "progress") return;

      if (msg.type === "ready") {
        // Do NOT start proving here — that would bypass the sworn attestation.
        // Just mark the WebView ready; proving starts only when the resident
        // checks the affirmation box and taps "Generate proof" below.
        setWebReady(true);
        return;
      }

      if (msg.type === "proof_generated") {
        guard.disarm(); // the auth calls and the verify request below each have their own deadline
        setStatusMsg("Verifying proof on server…");
        const { data: { user } } = await withDeadline(
          supabase.auth.getUser(), VERIFY_TIMEOUT_MS, "Verification took too long. Try again.",
        );
        // Not a bare return. status is already "proving", so returning here
        // leaves the resident on a spinner that never stops: the idle and error
        // blocks are both unmounted, and their proof was
        // never submitted, so they gain no standing either. getUser() is a
        // network round trip that returns null on a transient failure or an
        // expired session -- a realistic state mid-onboarding. Throw into the
        // catch below, which renders the retry path. neighborhood.tsx already
        // wraps its own write in try/finally for exactly this reason.
        if (!user) throw new Error("You're signed out — sign in and try again.");

        const { data: { session } } = await withDeadline(
          supabase.auth.getSession(), VERIFY_TIMEOUT_MS, "Verification took too long. Try again.",
        );
        const ctl = new AbortController();
        const stopVerifyDeadline = armDeadline(VERIFY_TIMEOUT_MS, () => ctl.abort());
        let res: Response;
        try {
          res = await fetch(`${SUPABASE_URL}/functions/v1/zk-verify`, {
          signal: ctl.signal,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session?.access_token}`,
          },
          body: JSON.stringify({
            proof: msg.proof,
            publicSignals: msg.publicSignals,
            neighborhoodId: params.neighborhoodId,
          }),
          });
        } catch (e: any) {
          throw new Error(e?.name === "AbortError" ? "Verification took too long. Try again." : (e?.message || "Verification failed"));
        } finally {
          stopVerifyDeadline();
        }

        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          throw new Error(err.error || "Verification failed");
        }

        setStatus("done");
        setStatusMsg("Residency verified!");
        // The proof is verified and the screen already says so. An attestation
        // write failing here must not flip a verified resident to "Something
        // went wrong".
        try {
          await recordAttestation(params.neighborhoodName);
        } catch (attestErr) {
          console.warn("[zk] attestation record failed after verification:", attestErr);
        }
        seedWatchers(params.neighborhoodId, session?.access_token, user.id); // deliberately not awaited
        router.replace("/onboarding/welcome");
        return;
      }

      if (msg.type === "proof_error") {
        throw new Error(msg.error || "ZK proof generation failed");
      }
    } catch (e: any) {
      if (!guard.accepts(attempt)) return; // superseded while we were awaiting
      setStatus("error");
      setStatusMsg(e.message || "Something went wrong");
    }
  }

  return (
    <View style={s.root}>
      <Text style={s.title}>Proving residency</Text>
      <Text style={s.sub}>
        Your device is generating a zero-knowledge proof that you live in{" "}
        <Text style={{ color: T.amberHi }}>{params.neighborhoodName}</Text>.
        Your exact coordinates never leave this device.
      </Text>

      <View style={s.statusBox}>
        {(status === "proving") && <ActivityIndicator color={T.amber} style={{ marginBottom: 10 }} />}
        {status === "done" && <Text style={s.checkmark}>✓</Text>}
        {status === "error" && <Text style={s.errorMark}>✗</Text>}
        <Text style={[s.statusText, status === "error" && { color: T.redHi }]}>
          {statusMsg}
        </Text>
      </View>

      {/* WebView loads the site's ZK proof page which handles snarkjs + WASM */}
      {!stopped && <WebView
        key={attempt}
        ref={webRef}
        source={{ uri: `${SITE_URL}/zk-prover?native=1` }}
        originWhitelist={[SITE_ORIGIN]}
        onError={() => loadFailed("Couldn't load the residency prover. Check your connection and try again.")}
        onHttpError={(e) => loadFailed(`The residency prover is unavailable right now (${e.nativeEvent.statusCode}). Try again in a moment.`)}
        onRenderProcessGone={() => loadFailed("The residency prover stopped unexpectedly. Try again.")}
        onContentProcessDidTerminate={() => loadFailed("The residency prover stopped unexpectedly. Try again.")}
        style={{ height: 1, width: 1, opacity: 0 }}
        injectedJavaScriptBeforeContentLoaded={webTheme + injectedJS + PROGRESS_BEACON}
        injectedJavaScript={webTheme}
        onMessage={handleMessage}
        javaScriptEnabled
        domStorageEnabled
        cacheEnabled={false}
      />}

      {status === "idle" && (
        <>
          <TouchableOpacity style={s.attestRow} activeOpacity={0.7} onPress={() => setAttested(a => !a)}>
            <View style={[s.checkbox, attested && s.checkboxOn]}>
              {attested && <Text style={s.checkboxMark}>✓</Text>}
            </View>
            <Text style={s.attestText}>{attestationStatement(params.neighborhoodName)}</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[s.btn, (!attested || !webReady) && s.btnDisabled]}
            disabled={!attested || !webReady}
            onPress={() => {
              setStatus("proving");
              setStatusMsg(webReady ? "Requesting location permission…" : "Preparing…");
              webRef.current?.injectJavaScript(`
                window.dispatchEvent(new CustomEvent("townhall:start-zk"));
                true;
              `);
            }}
          >
            <Text style={s.btnText}>{webReady ? "Generate proof" : "Preparing…"}</Text>
          </TouchableOpacity>
        </>
      )}

      {status === "error" && (
        <>
          <TouchableOpacity style={s.btn} onPress={() => {
            setStatus("idle");
            setStatusMsg("Waiting to start…");
            // Nothing to retry against if the page never came up (or died):
            // remount the WebView, which also restarts the ready deadline.
            if (!webReady) { setStopped(false); setAttempt(a => a + 1); }
          }}>
            <Text style={s.btnText}>Try again</Text>
          </TouchableOpacity>
          <TouchableOpacity style={s.btnSkip} onPress={() => router.replace("/onboarding/welcome")}>
            <Text style={s.btnSkipText}>Read without verifying</Text>
          </TouchableOpacity>
          <Text style={s.skipNote}>
            You can read your neighborhood feed and follow items now. Voting and
            sharing a stake need a verified residency, and so do notifications
            about what you follow. You can verify anytime.
          </Text>
        </>
      )}
    </View>
  );
}

const makeStyles = (T: Palette) => StyleSheet.create({
  root: { flex: 1, padding: 28, paddingTop: 32, backgroundColor: T.bg },
  title: { color: T.cream, fontSize: 24, fontWeight: "600", marginBottom: 10 },
  sub: { color: T.creamDim, fontSize: 14, lineHeight: 22, marginBottom: 28 },
  statusBox: {
    backgroundColor: T.surface, borderWidth: 1, borderColor: T.border,
    borderRadius: 14, padding: 28, alignItems: "center", marginBottom: 28,
    minHeight: 100, justifyContent: "center",
  },
  statusText: { color: T.creamDim, fontSize: 14, textAlign: "center" },
  checkmark: { color: T.teal, fontSize: 36, marginBottom: 8 },
  errorMark: { color: T.redHi, fontSize: 36, marginBottom: 8 },
  btn: { backgroundColor: T.amber, borderRadius: 10, padding: 16, alignItems: "center", marginTop: 8 },
  btnDisabled: { opacity: 0.5 },
  btnText: { color: T.bg, fontSize: 15, fontWeight: "600" },
  attestRow: { flexDirection: "row", alignItems: "flex-start", gap: 10, marginBottom: 18, paddingHorizontal: 2 },
  checkbox: {
    width: 22, height: 22, borderRadius: 6, borderWidth: 1, borderColor: T.border,
    backgroundColor: T.surface, alignItems: "center", justifyContent: "center", marginTop: 1,
  },
  checkboxOn: { backgroundColor: T.amber, borderColor: T.amber },
  checkboxMark: { color: T.bg, fontSize: 14, fontWeight: "700", lineHeight: 16 },
  attestText: { flex: 1, color: T.creamDim, fontSize: 13, lineHeight: 19 },
  btnSkip: { padding: 16, alignItems: "center" },
  btnSkipText: { color: T.creamDim, fontSize: 14 },
  skipNote: { color: T.creamFaint, fontSize: 12, lineHeight: 18, textAlign: "center", paddingHorizontal: 8 },
});
