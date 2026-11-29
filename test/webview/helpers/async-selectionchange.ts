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
  // happy-dom re-enters `this.dispatchEvent(event)` once per event phase, so an
  // event that was already deferred must pass straight through.
  const deferred = new WeakSet<Event>();
  doc.dispatchEvent = (event: Event): boolean => {
    if (event.type !== "selectionchange" || deferred.has(event)) {
      return dispatch(event);
    }
    deferred.add(event);
    setTimeout(() => dispatch(event), 0);
    return true;
  };
}
