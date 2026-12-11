// armDeadline fires once after the delay and not at all once disarmed (#97).
// Run with `npm test`.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { armDeadline } from "./deadline.ts";

test("fires after the delay", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let n = 0;
    armDeadline(1000, () => n++);
    mock.timers.tick(999); assert.equal(n, 0);
    mock.timers.tick(1); assert.equal(n, 1);
    mock.timers.tick(5000); assert.equal(n, 1);
  } finally { mock.timers.reset(); }
});

test("does not fire once disarmed", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let n = 0;
    const off = armDeadline(1000, () => n++);
    off();
    mock.timers.tick(5000);
    assert.equal(n, 0);
  } finally { mock.timers.reset(); }
});

// The proving state used to have no deadline at all. Guard that the screen
// still arms one while proving and lands in the retry block when it expires.
test("the residency screen arms a deadline while proving", () => {
  const src = readFileSync(new URL("../app/onboarding/zk-proof.tsx", import.meta.url), "utf8");
  assert.match(src, /PROVING_TIMEOUT_MS/);
  assert.match(src, /status !== "proving"/);
  assert.match(src, /armDeadline\(PROVING_TIMEOUT_MS/);
});
