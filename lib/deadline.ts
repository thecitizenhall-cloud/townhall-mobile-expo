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
