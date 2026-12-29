// The one way out for a VS Code notification. A path or an error text in a
// message comes from outside Quoll, and VS Code turns `[a](command:b)` in a
// message into a link. Cleaning the whole message here, not each value at its
// call site, leaves no route to forget.
// test/build/notification-choke-point.test.ts keeps every other module off the
// window API. The clipboard and the log keep the text as it is.

import { window } from "vscode";

const API = {
  info: "showInformationMessage",
  warning: "showWarningMessage",
  error: "showErrorMessage",
} as const;

const plainText = (message: string): string => message.replace(/[[\]\r\n\u2028\u2029]/g, " ");

/** Show `message` as plain text, with `buttons`. Resolves to the pressed button,
 *  or to undefined when the user closed the notification or VS Code could not
 *  show it. That failure is logged here, so a caller need not wait for the
 *  result. Only a synchronous throw of the window API reaches the caller. */
export function notify(
  level: keyof typeof API,
  message: string,
  ...buttons: string[]
): Promise<string | undefined> {
  const api = API[level];
  return Promise.resolve(window[api](plainText(message), ...buttons)).catch((err: unknown) => {
    console.error(`[quoll] ${api} rejected`, err);
    return undefined;
  });
}
