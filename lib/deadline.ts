// A deadline for a state that waits on something outside the app (a WebView
// page, a network call). Returns the function that disarms it. The timer
// functions are injectable so the behaviour is testable without real waiting.
export function armDeadline(
  ms: number,
  onExpire: () => void,
  timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } = { setTimeout, clearTimeout },
): () => void {
  const t = timers.setTimeout(onExpire, ms);
  return () => timers.clearTimeout(t);
}

// Races a call against a deadline: rejects with `message` if it has not settled
// in `ms`. The timer is always cleared. The late result of the original call is
// ignored, so use it for reads, not for something that must be cancelled.
export function withDeadline<T>(
  p: PromiseLike<T>,
  ms: number,
  message: string,
  timers: { setTimeout: typeof setTimeout; clearTimeout: typeof clearTimeout } = { setTimeout, clearTimeout },
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const off = armDeadline(ms, () => reject(new Error(message)), timers);
    Promise.resolve(p).then(
      v => { off(); resolve(v); },
      e => { off(); reject(e); },
    );
  });
}
