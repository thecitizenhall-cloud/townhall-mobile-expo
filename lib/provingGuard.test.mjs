// Behaviour of the proving inactivity deadline and the stale-attempt guard (#97).
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { createProvingGuard } from "./provingGuard.ts";

const withTimers = (fn) => () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try { fn(); } finally { mock.timers.reset(); }
};

test("expires after a quiet period and then rejects the attempt", withTimers(() => {
  let expired = 0;
  const g = createProvingGuard(1000, () => expired++);
  g.open(1); g.arm();
  mock.timers.tick(999); assert.equal(expired, 0); assert.equal(g.accepts(1), true);
  mock.timers.tick(1);   assert.equal(expired, 1);
  assert.equal(g.accepts(1), false, "a late proof_generated from the timed-out page is dropped");
}));

test("activity from the page resets the deadline (a slow link that is moving is not cut off)", withTimers(() => {
  let expired = 0;
  const g = createProvingGuard(1000, () => expired++);
  g.open(1); g.arm();
  for (let i = 0; i < 10; i++) { mock.timers.tick(900); g.touch(1); }
  assert.equal(expired, 0, "9 s of wall time, never 1 s quiet");
  mock.timers.tick(1000);
  assert.equal(expired, 1);
}));

test("a stale attempt is neither accepted nor allowed to keep the deadline alive", withTimers(() => {
  let expired = 0;
  const g = createProvingGuard(1000, () => expired++);
  g.open(1); g.open(2); g.arm();
  assert.equal(g.accepts(1), false);
  assert.equal(g.accepts(2), true);
  mock.timers.tick(900); g.touch(1);          // chatter from the old WebView
  mock.timers.tick(100);
  assert.equal(expired, 1, "old page's messages must not extend the new attempt");
}));

test("opening a new attempt after an expiry accepts again and disarms the old timer", withTimers(() => {
  let expired = 0;
  const g = createProvingGuard(1000, () => expired++);
  g.open(1); g.arm(); mock.timers.tick(1000);
  assert.equal(g.accepts(1), false);
  g.open(2);
  assert.equal(g.accepts(2), true);
  mock.timers.tick(5000);
  assert.equal(expired, 1, "not armed until proving starts again");
}));

test("disarm stops the deadline; touch before arm does not start one", withTimers(() => {
  let expired = 0;
  const g = createProvingGuard(1000, () => expired++);
  g.open(1); g.touch(1); mock.timers.tick(5000);
  assert.equal(expired, 0);
  g.arm(); mock.timers.tick(500); g.disarm(); mock.timers.tick(5000);
  assert.equal(expired, 0);
  assert.equal(g.accepts(1), true);
}));
