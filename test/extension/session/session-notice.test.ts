import { describe, expect, it } from "vitest";
import {
  draftReasonText,
  sessionNoticeText,
} from "../../../src/extension/session/session-notice.js";

const fsPath = "/ws/notes.md";

// The exact text: how sure a save or recovery notice sounds is part of what it says.
describe("sessionNoticeText", () => {
  it.each([
    [
      { kind: "saveRefused", fsPath },
      "Quoll could not save /ws/notes.md. Reload the file or try again.",
    ],
    [{ kind: "saveFailed", detail: "boom" }, "Failed to save: boom"],
    [
      { kind: "saveInterrupted", fsPath, editsAtRisk: false },
      "Quoll hit an internal error while completing a save of /ws/notes.md. Reopen the file to check its contents.",
    ],
    [
      { kind: "saveInterrupted", fsPath, editsAtRisk: true },
      "Quoll hit an internal error while completing a save of /ws/notes.md. Recent edits may not have been saved — copy any text you can still see in the editor before reloading the window.",
    ],
    [
      { kind: "resyncFailed" },
      "Quoll could not update the editor view. If you have unsaved changes they may not have been saved — reload the window (Developer: Reload Window).",
    ],
  ] as const)("%o", (notice, text) => {
    expect(sessionNoticeText(notice)).toBe(text);
  });
});

describe("draftReasonText", () => {
  it.each([
    [{ kind: "saveRefused" }, "the preceding save was refused"],
    [{ kind: "saveFailed", detail: "boom" }, "the preceding save failed (boom)"],
    [
      { kind: "textNotAsIntended" },
      "the preceding write did not leave the intended text in the document",
    ],
    [
      { kind: "textUnverified" },
      "the preceding save completed but Quoll could not verify the document",
    ],
    [{ kind: "documentChanged" }, "the document changed before this later edit could be saved"],
    [{ kind: "notConfirmedWritable" }, "the file could not be confirmed writable"],
    [{ kind: "saveInterrupted" }, "an internal error interrupted the preceding save"],
  ] as const)("%o", (reason, text) => {
    expect(draftReasonText(reason)).toBe(text);
  });
});
