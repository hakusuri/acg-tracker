/** Invalidating a view also invalidates successes, failures and finally handlers. */
export function createLatestRequest() {
  let sequence = 0;
  return {
    start() { const current = ++sequence; return () => current === sequence; },
    invalidate() { sequence++; },
  };
}
