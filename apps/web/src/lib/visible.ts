/**
 * Ask on a timer, but only while somebody is looking.
 *
 * A tab left open in the background is the ordinary state of a tab, and on a
 * host that bills for the time a function is awake, asking "anything new?" on
 * behalf of nobody is money spent for nothing. So a hidden tab asks nothing,
 * and coming back to it asks at once — which is when the answer matters.
 *
 * The first call is the caller's: some want it before anything else happens,
 * some already have the answer.
 */
export function whileVisible(run: () => void, everyMs: number): () => void {
  let last = Date.now();

  const ask = () => {
    if (document.visibilityState !== "visible") return;
    last = Date.now();
    run();
  };
  // Returning to a tab fires both events, a few milliseconds apart.
  const onReturn = () => {
    if (Date.now() - last > 1000) ask();
  };

  const timer = setInterval(ask, everyMs);
  document.addEventListener("visibilitychange", onReturn);
  window.addEventListener("focus", onReturn);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", onReturn);
    window.removeEventListener("focus", onReturn);
  };
}
