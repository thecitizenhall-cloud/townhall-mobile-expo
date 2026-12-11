// Tracks ONE prover WebView at a time and gives the proving step an
// INACTIVITY deadline: any message from the live page (including a "progress"
// beacon) re-arms it, so a slow link that is still moving is not cut off, while
// a prover that goes quiet for `ms` is. Once it expires, the guard stops
// accepting messages from that WebView, so a late "proof_generated" cannot land
// on a screen that already showed the retry block (#97).
//
// Pure and timer-injectable, so the behaviour is testable without real waiting.
type Timers = { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout };

export interface ProvingGuard {
  /** A new WebView (attempt number) is now the only one whose messages count. */
  open(attempt: number): void;
  /** True while `attempt` is the live WebView and it has not timed out. */
  accepts(attempt: number): boolean;
  /** Start the inactivity deadline (proving began). */
  arm(): void;
  /** Activity from the page: re-arm if armed. Ignored for a stale/expired attempt. */
  touch(attempt: number): void;
  /** Stop the deadline without expiring (proof arrived, or the screen left proving). */
  disarm(): void;
}

export function createProvingGuard(
  ms: number,
  onExpire: () => void,
  timers: Timers = { setTimeout, clearTimeout },
): ProvingGuard {
  let current = -1;
  let live = false;
  let armed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clear = () => { if (timer !== undefined) timers.clearTimeout(timer); timer = undefined; };
  const schedule = () => {
    clear();
    timer = timers.setTimeout(() => {
      timer = undefined;
      armed = false;
      live = false; // from here on nothing from this WebView is accepted
      onExpire();
    }, ms);
  };

  return {
    open(attempt) { clear(); armed = false; current = attempt; live = true; },
    accepts: (attempt) => live && attempt === current,
    arm() { if (!live) return; armed = true; schedule(); },
    touch(attempt) { if (live && armed && attempt === current) schedule(); },
    disarm() { armed = false; clear(); },
  };
}
