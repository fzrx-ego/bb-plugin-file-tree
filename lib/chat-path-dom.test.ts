import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { mountChatPathButtons } from "./chat-path-buttons";
import { chatTransport, found } from "./chat-path-test-support.test-helper";
import { subscribeReveal } from "./reveal-bus";

// This test runs alone: DOM globals also serve React tests in the full suite.
test("file links with prose labels reveal their href with or without BB's glyph", async () => {
  const dom = new JSDOM('<body><div class="group/message"><a id="plain" href="file:///tmp/thread-storage/transcript.md">Полный транскрипт</a><a id="pdf" href="file:///tmp/thread-storage/transcript.pdf">PDF<span><svg></svg></span></a><a id="web" href="https://example.com/report.md">Web report</a></div></body>', { url: "http://localhost" });
  const globals = ["window", "document", "Node", "Element", "HTMLElement", "HTMLAnchorElement", "MutationObserver", "AbortController", "CustomEvent"];
  const previous = new Map(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: (dom.window as any)[key] });
  const controller = new dom.window.AbortController();
  const reveals: string[] = [];
  const stop = subscribeReveal(({ path }) => reveals.push(path));
  const paths = ["/tmp/thread-storage/transcript.md", "/tmp/thread-storage/transcript.pdf"];
  let validations = 0;
  let nativeClicks = 0;
  document.addEventListener("click", (event) => {
    if ((event.target as Element)?.closest('a[href^="file:"]')) {
      nativeClicks++;
      event.stopImmediatePropagation();
      event.preventDefault();
    }
  }, { capture: true });
  try {
    mountChatPathButtons(controller.signal as AbortSignal, "dom-thread-links", chatTransport(async (candidates) => {
      validations++; return candidates.map((candidate) => paths.includes(candidate.href ?? "")
        ? found(candidate) : { status: "missing", targets: [] });
    }), () => {}, () => {});
    const deadline = Date.now() + 2500;
    while (document.querySelectorAll('button[data-file-tree-reveal]').length !== 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
    assert.equal(document.querySelectorAll('button[data-file-tree-reveal]').length, 2);
    assert.equal(document.querySelector('#web button'), null);
    for (const id of ["plain", "pdf"]) {
      (document.querySelector(`#${id} button`) as HTMLButtonElement).click();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(reveals, paths);
    assert.equal(nativeClicks, 0);
    (document.querySelector("#plain") as HTMLAnchorElement).click();
    assert.equal(nativeClicks, 1);
    const before = validations;
    await new Promise((r) => setTimeout(r, 850));
    assert.equal(validations, before);
    controller.abort();
    assert.equal(document.querySelectorAll('button[data-file-tree-reveal]').length, 0);
  } finally {
    controller.abort(); stop(); dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
  }
});

test("the chat scanner submits Windows shapes and URL line hints, and leaves semantic links alone", async () => {
  const dom = new JSDOM('<body><div class="group/message"></div></body>', { url: "http://localhost" });
  const globals = ["window", "document", "Node", "Element", "HTMLElement", "HTMLAnchorElement", "MutationObserver", "AbortController"];
  const previous = new Map(globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of globals) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: (dom.window as any)[key] });
  const controller = new dom.window.AbortController();
  try {
    const message = document.querySelector(".group\\/message") ?? document.querySelector("div")!;
    const paths = ["C:\\repo\\src\\app.ts", "C:/repo/src/app.ts", "src\\app.ts"];
    for (const text of [...paths, "ordinary words", "a+b"]) {
      const code = document.createElement("code");
      code.textContent = text;
      message.append(code);
    }
    for (const href of ["file:///C:/repo/Read%23L4.md#L2-L5", "file://Server/Share/app.ts", "bb-file://workspace/src/app.ts"]) {
      const anchor = document.createElement("a");
      anchor.setAttribute("href", href);
      anchor.textContent = "Document";
      message.append(anchor);
    }
    let receive!: (value: import("../chat-search-contract").ChatCandidate[]) => void;
    const batch = new Promise<import("../chat-search-contract").ChatCandidate[]>((resolve) => { receive = resolve; });
    mountChatPathButtons(controller.signal as AbortSignal, "win-dom-links", chatTransport(async (candidates) => {
      receive(candidates);
      return candidates.map(() => ({ status: "missing", targets: [] }));
    }), () => {}, () => {});
    const candidates = await batch;
    assert.deepEqual(candidates, [
      ...paths.map((text) => ({ text })),
      { text: "Document", href: "C:/repo/Read#L4.md", hrefLocation: { kind: "range", startLine: 2, endLine: 5 } },
      { text: "Document", href: "\\\\Server\\Share\\app.ts", hrefLocation: null },
    ]);
  } finally {
    controller.abort(); dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
  }
});
