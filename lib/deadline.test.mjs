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

// The proving state used to have no deadline at all. The behaviour is tested in
// provingGuard.test.mjs; this only guards that the screen is wired to it.
test("the residency screen wires the proving guard", () => {
  const src = readFileSync(new URL("../app/onboarding/zk-proof.tsx", import.meta.url), "utf8");
  assert.match(src, /createProvingGuard\(PROVING_TIMEOUT_MS/);
  assert.match(src, /guard\.accepts\(attempt\)/);
  assert.match(src, /\{!stopped && <WebView/);
});
