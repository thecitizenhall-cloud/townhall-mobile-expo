// lib/cardLinks.ts
//
// Resident-curated connections between concern cards (card_links, migration
// 088). Undirected: a link is stored once (card_id, linked_card_id) but read
// from either side, so callers always get "the other card" regardless of which
// end they're looking from.
//
// Mirror of the web lib/cardLinks.js — keep the two in step. The only
// differences are TypeScript types and the explicit `removed_at` update shape.
import { supabase } from "./supabase";

// Local copy until lib/escapeLike.ts lands on main (it arrives with the
// onboarding fixes); switch to that import then. '%' and '_' are wildcards in
// an ilike pattern and both are ordinary characters in card titles.
const escapeLike = (v: string) => v.replace(/[\\%_]/g, (m) => "\\" + m);

export type LinkableCard = {
  id: string;
  title: string;
  municipality_id?: string | null;
  meeting_date?: string | null;
};

export type CardLink = {
  linkId: string;
  createdBy: string | null;
  card: LinkableCard;
};

/** All active connections for a card, from either side of the pair. Newest first. */
export async function getCardLinks(cardId: string): Promise<CardLink[]> {
  const [{ data: asCard }, { data: asLinked }] = await Promise.all([
    supabase.from("card_links")
      .select("id, created_by, created_at, other:concern_cards!card_links_linked_card_id_fkey(*)")
      .eq("card_id", cardId).is("removed_at", null),
    supabase.from("card_links")
      .select("id, created_by, created_at, other:concern_cards!card_links_card_id_fkey(*)")
      .eq("linked_card_id", cardId).is("removed_at", null),
  ]);
  return [...((asCard as any[]) || []), ...((asLinked as any[]) || [])]
    // A merged-away (archived) or taken-down card is not a live connection.
    .filter((l) => l.other && !l.other.archived && !l.other.removed_at)
    .sort((a, b) => +new Date(b.created_at) - +new Date(a.created_at))
    .map((l) => ({ linkId: l.id, createdBy: l.created_by, card: l.other as LinkableCard }));
}

/**
 * Search concern cards to connect to, scoped to the card's TOWN rather than its
 * exact board, so a planning-board item can be connected to a budget item on the
 * same town's council record. municipality_id encodes "<town>_<state>[_<board>]"
 * (e.g. "jackson_nj", "jackson_nj_planning"), so the town+state prefix is always
 * the first two underscore-delimited segments. Excludes the card itself and
 * anything already connected.
 */
export async function searchCardsToLink(
  municipalityId: string | null | undefined,
  query: string,
  excludeIds: string[] = [],
): Promise<LinkableCard[]> {
  const q = query.trim();
  if (q.length < 2 || !municipalityId) return [];
  const townPrefix = municipalityId.split("_").slice(0, 2).join("_");
  let req = supabase.from("concern_cards")
    .select("id, title, municipality_id, meeting_date")
    .ilike("municipality_id", `${townPrefix}%`)
    // archived/removed are implied by surfaces_to_feed since web migration
    // 121's trigger, but stated here so this reader is right on its own:
    // offering a merged-away card writes a card_links row to a duplicate.
    .eq("surfaces_to_feed", true)
    .eq("archived", false)
    .is("removed_at", null)
    .ilike("title", `%${escapeLike(q)}%`)
    .order("meeting_date", { ascending: false })
    .limit(8);
  if (excludeIds.length) req = req.not("id", "in", `(${excludeIds.join(",")})`);
  const { data } = await req;
  return (data as LinkableCard[]) || [];
}

/**
 * Connect two cards. 23505 (duplicate pair, either direction) is treated as
 * success — the connection already exists.
 */
export async function linkCards(
  userId: string, cardId: string, linkedCardId: string,
): Promise<{ success: boolean; id?: string; error: string | null }> {
  const { data, error } = await supabase.from("card_links")
    .insert({ card_id: cardId, linked_card_id: linkedCardId, created_by: userId })
    .select("id").single();
  if (error && error.code !== "23505") return { success: false, error: error.message };
  return { success: true, id: (data as any)?.id, error: null };
}

/**
 * Remove a connection. RLS also enforces created_by = auth.uid(); the .eq here
 * just avoids a doomed round-trip if the caller isn't the creator.
 */
export async function unlinkCard(
  userId: string, linkId: string,
): Promise<{ success: boolean; error: string | null }> {
  const { error } = await supabase.from("card_links")
    .update({ removed_at: new Date().toISOString() })
    .eq("id", linkId).eq("created_by", userId);
  return { success: !error, error: error?.message || null };
}
