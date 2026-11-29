// vitest setupFile (vitest.config.ts `setupFiles`). Runs in every unit file and
// acts only where a DOM environment (happy-dom) is installed.
//
// The Selection API spec QUEUES A TASK to fire `selectionchange`
// (https://w3c.github.io/selection-api/#selectionchange-event), and real
// Chromium does exactly that. happy-dom 21 dispatches it synchronously from
// inside the selection mutation instead. CodeMirror mutates the DOM selection
// while an update is in progress, so the synchronous event re-enters
// `DOMObserver.flush`; since @codemirror/view 6.43.15 (6.43.0 did not) flushes
// on a bare selection change, that re-entry throws "Calls to EditorView.update are not
// allowed while an update is in progress" — a test-environment artefact that
// cannot happen in the webview.
//
// Deferring the document's `selectionchange` dispatch to a macrotask restores
// the spec's ordering for every suite at once, so no test (and no `src/` code)
// carries its own workaround.
if (typeof document !== "undefined") {
  const doc = document;
  const dispatch = doc.dispatchEvent.bind(doc);
  doc.dispatchEvent = (event: Event): boolean => {
    // Only a fresh dispatch (eventPhase NONE) is deferred. happy-dom propagates
    // by calling `dispatchEvent` on each node of the path with the phase set, so
    // an event already in flight — including one targeted at an element that is
    // passing through the document — must not be intercepted. The deferred call
    // goes to the original method directly, so it is not re-deferred.
    if (event.type !== "selectionchange" || event.eventPhase !== Event.NONE) {
      return dispatch(event);
    }
    setTimeout(() => dispatch(event), 0);
    return true;
  };
}
