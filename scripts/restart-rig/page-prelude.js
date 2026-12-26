// Prepended to the webview bundle in the scratch copy of Quoll that the restart rig
// installs, so it runs before Quoll's own code.
{
  // `old`: this page was there when the host died.
  // `refuse`: what localStorage refuses from now on. "text" is any value that holds
  // the word the rig types late, so a small note without text still fits; "all" is
  // every write.
  const rig = { old: false, refuse: null };
  globalThis.__quollRig = rig;

  const { setItem } = Storage.prototype;
  Storage.prototype.setItem = function (key, value) {
    if (this !== localStorage || !rig.refuse) {
      return setItem.call(this, key, value);
    }
    const refused = rig.refuse === "all" || value.includes("LATE");
    // What became of Quoll's attempts to keep the text once the host was dead, for the
    // next page to read, since this one is closing. Other keys are not such an attempt.
    // One refusal is enough: a small note may well be stored after it.
    if (rig.old && key.startsWith("quoll.kept.")) {
      if (refused || !sessionStorage.getItem("rig.keeping")) {
        setItem.call(sessionStorage, "rig.keeping", refused ? "refused" : "stored");
      }
    }
    if (refused) {
      throw new DOMException("refused by the restart rig", "QuotaExceededError");
    }
    return setItem.call(this, key, value);
  };
}
