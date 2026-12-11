import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { mountChatPathButtons } from "./chat-path-buttons";
import type { AnchorFix } from "../contract";

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(predicate: () => boolean) {
  const deadline = Date.now() + 2500;
  while (!predicate() && Date.now() < deadline) await delay(20);
  assert.ok(predicate(), "chat path did not reconcile");
}

async function inChat(html: string, run: (dom: JSDOM, controllers: AbortController[]) => Promise<void>) {
  const dom = new JSDOM(`<body><div class="group/message">${html}</div></body>`, { url: "http://localhost" });
  const keys = ["window", "document", "Node", "Element", "HTMLElement", "HTMLAnchorElement", "MutationObserver", "AbortController", "CustomEvent"];
  const previous = new Map(keys.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const key of keys) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: (dom.window as any)[key] });
  const controllers: AbortController[] = [];
  try { await run(dom, controllers); }
  finally {
    for (const controller of controllers) controller.abort();
    dom.window.close();
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as any)[key];
    }
  }
}

function controller(controllers: AbortController[]) {
  const result = new AbortController(); controllers.push(result); return result;
}

test("a remount paints the path validation that completed in the previous mount", () => inChat('<code>remount.md</code>', async (_dom, controllers) => {
  const first = controller(controllers);
  let release!: (value: Set<string>) => void;
  let calls = 0;
  mountChatPathButtons(first.signal, "pending-path-remount", async () => {
    calls++; return new Promise((resolve) => { release = resolve; });
  }, async () => [], () => {});
  await until(() => calls === 1);
  first.abort();
  const second = controller(controllers);
  mountChatPathButtons(second.signal, "pending-path-remount", async () => {
    calls++; return new Set(["remount.md"]);
  }, async () => [], () => {});
  await delay(700); // The second mount is waiting behind the first validation.
  release(new Set(["remount.md"]));
  await until(() => document.querySelector("code button") !== null);
  assert.equal(calls, 1, "a remount should reuse the in-flight result");
}));

test("a remount applies an anchor repair that completed in the previous mount", () => inChat('<a href="/missing/remount.md">remount.md</a>', async (_dom, controllers) => {
  const first = controller(controllers);
  let release!: (value: AnchorFix[]) => void;
  let calls = 0;
  mountChatPathButtons(first.signal, "pending-anchor-remount", async () => new Set(), async () => {
    calls++; return new Promise((resolve) => { release = resolve; });
  }, () => {});
  await until(() => calls === 1);
  first.abort();
  const second = controller(controllers);
  mountChatPathButtons(second.signal, "pending-anchor-remount", async () => new Set(), async () => {
    calls++; return [];
  }, () => {});
  await delay(700);
  release([{ text: "remount.md", href: "/missing/remount.md", absolutePath: "/actual/remount.md", hostId: "host", isDirectory: false }]);
  await until(() => document.querySelector("a[data-file-tree-fixed]") !== null);
  assert.equal(document.querySelector<HTMLButtonElement>("a button")?.dataset.fileTreeRevealPath, "/actual/remount.md");
  assert.equal(calls, 1);
}));

test("streaming text-node edits replace the button's path", () => inChat('<code>before.md</code>', async (_dom, controllers) => {
  const active = controller(controllers);
  mountChatPathButtons(active.signal, "text-node-change", async (paths) => new Set(paths), async () => [], () => {});
  await until(() => document.querySelector("code button") !== null);
  await delay(1000); // Let the observer finish the mutation caused by its own button.
  (document.querySelector("code")!.firstChild as Text).data = "after.md";
  await until(() => document.querySelector<HTMLButtonElement>("code button")?.dataset.fileTreeRevealPath === "after.md");
}));

test("filesystem refresh makes a previously missing path available without remounting", () => inChat('<code>created.md</code>', async (_dom, controllers) => {
  const active = controller(controllers);
  let exists = false;
  let calls = 0;
  const bridge = mountChatPathButtons(active.signal, "created-path-refresh", async (paths) => {
    calls++; return new Set(exists ? paths : []);
  }, async () => [], () => {});
  await until(() => calls === 1);
  await delay(300);
  assert.equal(document.querySelector("code button"), null);
  exists = true;
  bridge.refresh();
  await until(() => document.querySelector("code button") !== null);
  assert.equal(calls, 2);
  await delay(1000);
  assert.equal(calls, 2, "refresh must not start a polling loop");
}));

test("a filesystem change discards a missing-path result that was already in flight", () => inChat('<code>during-check.md</code>', async (_dom, controllers) => {
  const active = controller(controllers);
  let release!: (value: Set<string>) => void;
  let calls = 0;
  const bridge = mountChatPathButtons(active.signal, "in-flight-invalidation", async (paths) => {
    calls++;
    if (calls === 1) return new Promise((resolve) => { release = resolve; });
    return new Set(paths);
  }, async () => [], () => {});
  await until(() => calls === 1);
  bridge.refresh();
  release(new Set());
  await until(() => document.querySelector("code button") !== null);
  assert.equal(calls, 2);
}));

test("an edited link cannot keep opening its previous repaired path while the new check is pending", () => inChat('<a href="/missing/old.md">old.md</a>', async (_dom, controllers) => {
  const active = controller(controllers);
  let opened = 0;
  let release!: (value: AnchorFix[]) => void;
  mountChatPathButtons(active.signal, "edited-anchor", async () => new Set(), async (anchors) => {
    if (anchors[0]?.href === "/new.md") return new Promise((resolve) => { release = resolve; });
    return anchors.map((anchor) => ({ ...anchor, absolutePath: "/actual/old.md", hostId: "host", isDirectory: false }));
  }, () => { opened++; });
  const anchor = document.querySelector("a")!;
  await until(() => anchor.hasAttribute("data-file-tree-fixed"));
  anchor.href = "/new.md";
  anchor.firstChild!.textContent = "new.md";
  await until(() => typeof release === "function");
  assert.equal(anchor.hasAttribute("data-file-tree-fixed"), false);
  anchor.click();
  assert.equal(opened, 0);
  release([]);
}));


test("filesystem refresh removes a deleted path button", () => inChat('<code>deleted.md</code>', async (_dom, controllers) => {
  let exists = true;
  const bridge = mountChatPathButtons(controller(controllers).signal, "deleted-path-refresh", async (paths) => new Set(exists ? paths : []), async () => [], () => {});
  await until(() => document.querySelector("code button") !== null);
  exists = false;
  bridge.refresh();
  await until(() => document.querySelector("code button") === null);
}));
