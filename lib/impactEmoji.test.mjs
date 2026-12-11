// The feed's icon map must cover every impact_type the engine writes (#98).
// Run with `npm test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { impactEmoji, IMPACT_EMOJI } from "./impactEmoji.ts";

const ENGINE_TYPES = ["zoning", "budget", "infrastructure", "education", "other"];

test("every engine impact_type has its own entry", () => {
  for (const t of ENGINE_TYPES) assert.ok(t in IMPACT_EMOJI, `${t} missing from the icon map`);
});

test("only 'other' gets the generic clipboard", () => {
  for (const t of ENGINE_TYPES.filter((t) => t !== "other")) {
    assert.notEqual(impactEmoji(t), impactEmoji("other"), `${t} fell through to the generic icon`);
  }
});

test("casing and unknown values are tolerated", () => {
  assert.equal(impactEmoji("ZONING"), impactEmoji("zoning"));
  assert.equal(impactEmoji(null), impactEmoji("other"));
  assert.equal(impactEmoji("nonsense"), impactEmoji("other"));
});
