// @vitest-environment happy-dom
//
// Pins the setupFile in ./async-selectionchange.ts (loaded for every unit file
// through vitest.config.ts `setupFiles`): a selection mutation notifies after a
// task, as the Selection API spec requires, and an event already propagating
// through the document is left alone.
import { afterEach, expect, it } from "vitest";

let host: HTMLElement | null = null;
afterEach(() => {
  host?.remove();
  host = null;
});

it("a selection mutation fires selectionchange after a task, not synchronously", async () => {
  host = document.createElement("p");
  host.textContent = "hello";
  document.body.appendChild(host);
  let fired = 0;
  document.addEventListener("selectionchange", () => fired++);

  document.getSelection()?.collapse(host.firstChild, 2);
  expect(fired).toBe(0);

  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(fired).toBe(1);
});

it("a bubbling element-targeted selectionchange reaches the document once with its own target", async () => {
  host = document.createElement("input");
  document.body.appendChild(host);
  const targets: (EventTarget | null)[] = [];
  const listener = (event: Event): void => {
    targets.push(event.target);
  };
  document.addEventListener("selectionchange", listener);

  host.dispatchEvent(new Event("selectionchange", { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  document.removeEventListener("selectionchange", listener);

  expect(targets).toEqual([host]);
});
