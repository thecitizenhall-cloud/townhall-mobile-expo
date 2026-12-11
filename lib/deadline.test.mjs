// armDeadline fires once after the delay and not at all once disarmed (#97).
// Run with `npm test`.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { armDeadline, withDeadline } from "./deadline.ts";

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

// The gap between "proof arrived" and "verify request sent" awaited two network
// calls with no deadline, so a stalled link left an endless spinner (#97).
test("withDeadline rejects a call that never settles", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const hung = new Promise(() => {});
    const p = withDeadline(hung, 60000, "too slow");
    let err;
    p.catch(e => { err = e; });
    mock.timers.tick(59999); await Promise.resolve();
    assert.equal(err, undefined);
    mock.timers.tick(1); await Promise.resolve(); await Promise.resolve();
    assert.equal(err?.message, "too slow");
  } finally { mock.timers.reset(); }
});

test("withDeadline passes through a call that settles in time, and stops its timer", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    assert.equal(await withDeadline(Promise.resolve(7), 1000, "x"), 7);
    await assert.rejects(withDeadline(Promise.reject(new Error("boom")), 1000, "x"), /boom/);
    mock.timers.tick(5000); // nothing pending to fire late
  } finally { mock.timers.reset(); }
});

test("the residency screen puts the pre-verify auth calls under a deadline", () => {
  const src = readFileSync(new URL("../app/onboarding/zk-proof.tsx", import.meta.url), "utf8");
  assert.match(src, /withDeadline\(\s*supabase\.auth\.getUser\(\)/);
  assert.match(src, /withDeadline\(\s*supabase\.auth\.getSession\(\)/);
});
