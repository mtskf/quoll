// Prepended to the webview bundle in the scratch copy of Quoll that the restart rig
// installs, so it runs before Quoll's own code.
{
  // `old`: this page was there when the host died. `hung`: when it hung.
  // `refuse`: what localStorage refuses from now on. "text" is any value that holds
  // the word the rig types late, so a small note without text still fits; "all" is
  // every write. In `sessionStorage` it holds for every later page, from its start.
  // `dropEdits`: the host gets no edit from now on.
  const rig = {
    old: false,
    hung: false,
    refuse: sessionStorage.getItem("rig.refuse"),
    dropEdits: false,
  };
  globalThis.__quollRig = rig;

  const acquire = globalThis.acquireVsCodeApi;
  globalThis.acquireVsCodeApi = () => {
    const api = acquire();
    const postMessage = (message) =>
      rig.dropEdits && message.type === "edit" ? undefined : api.postMessage(message);
    return { ...api, postMessage };
  };

  const { setItem } = Storage.prototype;
  Storage.prototype.setItem = function (key, value) {
    if (this !== localStorage || !rig.refuse) {
      return setItem.call(this, key, value);
    }
    const late = value.includes("LATE");
    const refused = rig.refuse === "all" || late;
    // Did Quoll try to keep the late text once the host was dead? The next page is asked,
    // since this one is closing. Other keys do not count, nor does the small note that
    // only tells of a loss: `texts` is empty there. In any other entry the rig cannot see
    // the late text, so it cannot tell. Once the text was refused, that settles it.
    if (rig.old && key.startsWith("quoll.kept.") && !value.includes('"texts":[]')) {
      if (late || !sessionStorage.getItem("rig.keeping")) {
        setItem.call(sessionStorage, "rig.keeping", late ? "refused" : "unclear");
      }
    }
    if (refused) {
      throw new DOMException("refused by the restart rig", "QuotaExceededError");
    }
    return setItem.call(this, key, value);
  };
}
