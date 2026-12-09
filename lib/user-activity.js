// Record use of the signed-in app, including browsing without a sign-in or edit.
export function observeActivity(report) {
  let lastSentAt = -Infinity;
  let inFlight = false;
  let stopped = false;
  const interval = 60_000;
  const events = ['pointerdown', 'keydown', 'touchstart', 'scroll'];
  const record = async (event) => {
    if (stopped || inFlight || document.visibilityState !== 'visible'
      || (event && !event.isTrusted) || performance.now() - lastSentAt < interval) return;
    inFlight = true;
    const observedAt = performance.now();
    try {
      await report();
      lastSentAt = observedAt;
    } catch {
      // Retry on the next interaction, with backoff while offline.
      lastSentAt = performance.now() - interval + 5000;
    } finally {
      inFlight = false;
    }
  };
  for (const name of events) window.addEventListener(name, record, { passive: true, capture: true });
  void record();
  return () => {
    stopped = true;
    for (const name of events) window.removeEventListener(name, record, true);
  };
}
