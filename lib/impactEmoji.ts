// Icon for a feed card's impact_type. The engine writes exactly five values
// (zoning, budget, infrastructure, education, other); the map used to be keyed
// on a different vocabulary, so every card but "other" fell through to the
// generic clipboard (#98). The older keys stay as aliases: the card detail
// screen and older rows still use them, and an unknown value is not an error.
export const IMPACT_EMOJI: Record<string, string> = {
  zoning: "🏛️", budget: "💰", infrastructure: "🔧", education: "🏫", other: "📋",
  housing: "🏘️", traffic: "🚗", schools: "🏫", taxes: "💰",
  environment: "🌳", safety: "🚨",
};

export function impactEmoji(impactType: unknown): string {
  return IMPACT_EMOJI[String(impactType || "").toLowerCase()] ?? "📋";
}
