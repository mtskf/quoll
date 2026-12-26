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
    const refused = rig.refuse === "all" || (rig.refuse === "text" && value.includes("LATE"));
    if (this === localStorage && refused) {
      if (rig.old && value.includes("LATE")) {
        // For the scenario, which can only ask the next page: this one is closing.
        setItem.call(sessionStorage, "rig.refused", key);
      }
      throw new DOMException("refused by the restart rig", "QuotaExceededError");
    }
    return setItem.call(this, key, value);
  };
}
