import { useCallback, useEffect, useState } from "react";
import { View, Text, TextInput, Pressable, StyleSheet, ActivityIndicator } from "react-native";
import { router } from "expo-router";
import { T } from "../lib/theme";
import { goVerify } from "../lib/residency";
import { muniLabel } from "../lib/cardArea";
import {
  getCardLinks, searchCardsToLink, linkCards, unlinkCard,
  type CardLink, type LinkableCard,
} from "../lib/cardLinks";

// Resident-curated cross-references between matters, deliberately distinct from
// the algorithmic "Related civic items" block: this one says a NEIGHBOR decided
// these two belong together, which is a claim the engine cannot make.
//
// Ported from the web components/ConcernCardDetailScreen.jsx "Connected
// concerns" section. Two deliberate differences, both matching what mobile
// already does elsewhere (see StandingQuestions.tsx):
//   - unverified residents get a button that STARTS verification via goVerify(),
//     rather than the web's inline "sign in and verify" sentence;
//   - a connection is tappable and routes to that card, since a phone has no
//     second pane to open it in.

type Props = {
  card: { id: string; municipality_id?: string | null };
  user?: { id: string } | null;
  verified?: boolean;
};

function fmt(d?: string | null): string {
  if (!d) return "";
  try {
    return new Date(String(d).length === 10 ? `${d}T12:00:00` : d)
      .toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" });
  } catch { return ""; }
}

export default function ConnectedConcerns({ card, user, verified }: Props) {
  const [links, setLinks]         = useState<CardLink[]>([]);
  const [loading, setLoading]     = useState(true);
  const [open, setOpen]           = useState(false);
  const [query, setQuery]         = useState("");
  const [results, setResults]     = useState<LinkableCard[]>([]);
  const [searching, setSearching] = useState(false);
  const [busy, setBusy]           = useState(false);
  const [error, setError]         = useState("");

  const load = useCallback(async () => {
    if (!card?.id) return;
    setLinks(await getCardLinks(card.id));
    setLoading(false);
  }, [card?.id]);

  useEffect(() => { load(); }, [load]);

  // Debounced title search, scoped to this card's town.
  useEffect(() => {
    if (!open || !card) return;
    const q = query.trim();
    if (q.length < 2) { setResults([]); setSearching(false); return; }
    setSearching(true);
    const t = setTimeout(async () => {
      const exclude = [card.id, ...links.map((l) => l.card.id)];
      setResults(await searchCardsToLink(card.municipality_id, q, exclude));
      setSearching(false);
    }, 300);
    return () => clearTimeout(t);
  }, [query, open, card?.id, card?.municipality_id, links]);

  async function connect(rc: LinkableCard) {
    if (busy || !user?.id) return;
    setBusy(true);
    setError("");
    const res = await linkCards(user.id, card.id, rc.id);
    setBusy(false);
    if (!res.success) { setError(res.error || "Could not connect those."); return; }
    // A duplicate pair (23505) succeeds without returning a row, so there is no
    // link id to render a remove button against — re-read instead of inventing
    // one. Any other insert gives us the id and can go straight into the list.
    if (res.id) setLinks((prev) => [{ linkId: res.id as string, createdBy: user.id, card: rc }, ...prev]);
    else load();
    setOpen(false);
    setQuery("");
    setResults([]);
  }

  async function disconnect(linkId: string) {
    if (!user?.id) return;
    const prev = links;
    setLinks((l) => l.filter((x) => x.linkId !== linkId));
    const res = await unlinkCard(user.id, linkId);
    // Put it back rather than leaving the screen claiming a removal the row
    // never got — RLS refuses anyone but the creator.
    if (!res.success) { setLinks(prev); setError(res.error || "Could not remove that connection."); }
  }

  return (
    <View style={s.window}>
      <View style={s.windowHead}>
        <Text style={s.windowHeadText}>🔗 Connected concerns</Text>
        {links.length > 0 ? <Text style={s.windowCount}>{links.length}</Text> : null}
      </View>

      {loading ? (
        <ActivityIndicator color={T.amber} style={{ marginVertical: 14 }} />
      ) : links.length === 0 && !open ? (
        <Text style={s.lede}>
          No connections yet — residents can link this to a related concern when the town is really
          deciding one thing in two rooms.
        </Text>
      ) : null}

      {links.map((l) => (
        <View key={l.linkId} style={s.item}>
          <Pressable style={s.itemMain} onPress={() => router.push(`/card/${l.card.id}` as any)} hitSlop={4}>
            <Text style={s.itemTitle}>{l.card.title}</Text>
            <Text style={s.itemMeta}>
              {[muniLabel(l.card.municipality_id), fmt(l.card.meeting_date)].filter(Boolean).join(" · ")}
            </Text>
          </Pressable>
          {l.createdBy === user?.id ? (
            <Pressable onPress={() => disconnect(l.linkId)} hitSlop={10} accessibilityLabel="Remove this connection">
              <Text style={s.remove}>×</Text>
            </Pressable>
          ) : null}
        </View>
      ))}

      {error ? <Text style={s.error}>{error}</Text> : null}

      {!user || !verified ? (
        <Pressable style={s.openBtn} onPress={() => goVerify()}>
          <Text style={s.openBtnText}>Verify residency to connect concerns</Text>
        </Pressable>
      ) : !open ? (
        <Pressable style={s.openBtn} onPress={() => { setOpen(true); setError(""); }}>
          <Text style={s.openBtnText}>+ Connect a related concern</Text>
        </Pressable>
      ) : (
        <View style={s.form}>
          <TextInput
            style={s.input}
            value={query}
            onChangeText={setQuery}
            autoFocus
            placeholder="Search this town’s concerns by title…"
            placeholderTextColor={T.creamFaint}
          />
          {searching ? <Text style={s.hint}>Searching…</Text> : null}
          {!searching && query.trim().length >= 2 && results.length === 0 ? (
            <Text style={s.hint}>No matching concerns found.</Text>
          ) : null}
          {results.map((rc) => (
            <Pressable key={rc.id} style={[s.result, busy ? s.resultOff : null]} disabled={busy} onPress={() => connect(rc)}>
              <Text style={s.resultTitle}>{rc.title}</Text>
              <Text style={s.resultLink}>{busy ? "…" : "Link →"}</Text>
            </Pressable>
          ))}
          <Pressable style={s.cancel} onPress={() => { setOpen(false); setQuery(""); setResults([]); setError(""); }}>
            <Text style={s.cancelText}>Cancel</Text>
          </Pressable>
        </View>
      )}
    </View>
  );
}

const s = StyleSheet.create({
  window: { borderWidth: 1, borderColor: T.border, borderRadius: 14, backgroundColor: T.surface, padding: 14, marginTop: 14 },
  windowHead: { flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 8 },
  windowHeadText: { flex: 1, fontSize: 11, fontWeight: "600", color: T.cream, textTransform: "uppercase", letterSpacing: 0.8 },
  windowCount: { fontSize: 11, color: T.creamDim },
  lede: { fontSize: 13, lineHeight: 20, color: T.creamDim, marginBottom: 12 },

  item: { borderWidth: 1, borderColor: T.border, borderRadius: 10, padding: 12, marginBottom: 10, backgroundColor: T.bg, flexDirection: "row", alignItems: "center", gap: 10 },
  itemMain: { flex: 1, minWidth: 0 },
  itemTitle: { fontSize: 14, lineHeight: 21, color: T.cream, fontWeight: "500" },
  itemMeta: { fontSize: 12, color: T.creamFaint, marginTop: 3 },
  remove: { fontSize: 20, lineHeight: 24, color: T.creamFaint, paddingHorizontal: 4 },

  openBtn: { minHeight: 44, borderRadius: 10, borderWidth: 1, borderColor: T.borderHi, borderStyle: "dashed", alignItems: "center", justifyContent: "center", paddingHorizontal: 14 },
  openBtnText: { color: T.amberHi, fontSize: 14, fontWeight: "600" },

  form: { borderWidth: 1, borderColor: T.border, borderRadius: 10, padding: 14, backgroundColor: T.bg },
  input: { minHeight: 44, borderRadius: 8, borderWidth: 1, borderColor: T.borderCtl, backgroundColor: "#141310", color: T.cream, fontSize: 14, paddingHorizontal: 10, paddingVertical: 8 },
  hint: { fontSize: 12, color: T.creamFaint, marginTop: 8 },

  result: { flexDirection: "row", alignItems: "center", gap: 10, minHeight: 44, paddingVertical: 8, marginTop: 6, borderTopWidth: 1, borderTopColor: T.border },
  resultOff: { opacity: 0.5 },
  resultTitle: { flex: 1, fontSize: 13, lineHeight: 19, color: T.creamDim },
  resultLink: { fontSize: 12, color: T.blueHi, fontWeight: "600" },

  error: { marginBottom: 10, fontSize: 12, color: T.redHi },
  cancel: { minHeight: 44, marginTop: 10, borderRadius: 8, borderWidth: 1, borderColor: T.border, alignItems: "center", justifyContent: "center" },
  cancelText: { color: T.creamDim, fontSize: 14 },
});
