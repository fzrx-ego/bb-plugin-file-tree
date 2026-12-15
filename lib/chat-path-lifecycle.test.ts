import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { mountChatPathButtons } from "./chat-path-buttons";
import type { ChatAnswer } from "../chat-search-contract";
import { chatTestTarget, chatTransport, found } from "./chat-path-test-support.test-helper";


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

test("an abandoned batch is released and its late reply cannot paint a remounted panel", () => inChat('<code>remount.md</code>', async (_dom, controllers) => {
  const first = controller(controllers);
  let finish!: (value: ChatAnswer[]) => void;
  let releases = 0;
  mountChatPathButtons(first.signal, "pending-path-remount", chatTransport(async () =>
    new Promise((resolve) => { finish = resolve; }), { release: () => { releases++; } }), () => {}, () => {});
  await until(() => Boolean(finish));
  first.abort();
  assert.equal(releases, 1);
  const second = controller(controllers);
  mountChatPathButtons(second.signal, "pending-path-remount", chatTransport(async () =>
    [{ status: "missing", targets: [] }]), () => {}, () => {});
  finish([{ status: "found", targets: [chatTestTarget("/old/remount.md")] }]);
  await delay(550);
  assert.equal(document.querySelector("code button"), null);
}));

test("focus and unrelated directory events reuse verdicts while a relevant create or delete updates them", () => inChat('<code>changed.md</code>', async (_dom, controllers) => {
  const active = controller(controllers);
  let exists = false;
  let calls = 0;
  const bridge = mountChatPathButtons(active.signal, "created-path-refresh", chatTransport(async (candidates) => {
    calls++;
    return candidates.map((candidate) => exists ? found(candidate, "/root/changed.md") : { status: "missing", targets: [] });
  }), () => {}, () => {});
  await until(() => calls === 1);
  assert.equal(document.querySelector("code button"), null);
  exists = true;
  for (let i = 0; i < 8; i++) window.dispatchEvent(new window.Event("focus"));
  bridge.refresh({ hostId: "other", rootPath: "/other", relativePaths: ["unrelated.txt"] });
  await delay(400);
  assert.equal(calls, 1);
  bridge.refresh({ hostId: "host", rootPath: "/root", relativePaths: ["changed.md"] });
  await until(() => document.querySelector("code button") !== null);
  exists = false;
  bridge.refresh({ hostId: "host", rootPath: "/root", relativePaths: ["changed.md"] });
  await until(() => calls === 3 && document.querySelector("code button") === null);
}));

test("a relevant change discards a verdict already in flight", () => inChat('<code>during.md</code>', async (_dom, controllers) => {
  let finish!: (value: ChatAnswer[]) => void;
  let calls = 0;
  const bridge = mountChatPathButtons(controller(controllers).signal, "in-flight-invalidation",
    chatTransport(async (candidates) => {
      calls++;
      if (calls === 1) return new Promise((resolve) => { finish = resolve; });
      return candidates.map((candidate) => found(candidate, "/root/during.md"));
    }), () => {}, () => {});
  await until(() => calls === 1);
  bridge.refresh({ hostId: "host", rootPath: "/root", relativePaths: ["during.md"] });
  finish([{ status: "missing", targets: [] }]);
  await until(() => document.querySelector("code button") !== null);
  assert.equal(calls, 2);
}));

test("an edited link no longer opens its previous repaired path", () => inChat('<a href="/missing/old.md">old.md</a>', async (_dom, controllers) => {
  const active = controller(controllers);
  let opened = 0;
  let finish!: (value: ChatAnswer[]) => void;
  mountChatPathButtons(active.signal, "edited-anchor", chatTransport(async ([candidate]) => {
    if (candidate?.href === "/new.md") return new Promise((resolve) => { finish = resolve; });
    return [{ status: "found", repair: true, targets: [chatTestTarget("/actual/old.md")] }];
  }), () => { opened++; }, () => {});
  const anchor = document.querySelector("a")!;
  await until(() => anchor.hasAttribute("data-file-tree-fixed"));
  anchor.href = "/new.md";
  anchor.firstChild!.textContent = "new.md";
  await until(() => typeof finish === "function");
  assert.equal(anchor.hasAttribute("data-file-tree-fixed"), false);
  anchor.click();
  assert.equal(opened, 0);
  finish([{ status: "missing", targets: [] }]);
}));

test("a partial result can continue in a chosen folder, retaining its cursor", () => inChat('<code>result.md</code>', async (_dom, controllers) => {
  const requests: Array<[string, string | undefined]> = [];
  mountChatPathButtons(controller(controllers).signal, "continue-search", chatTransport(async () => [{
    status: "partial", targets: [], scopes: [{ id: "project", rootPath: "/project", label: "Project", hostId: "remote" }],
  }], {
    async more(_request, _candidate, scope, cursor) {
      requests.push([scope, cursor]);
      return cursor ? { status: "found", targets: [chatTestTarget("/project/result.md")] }
        : { status: "partial", targets: [], cursor: "position" };
    },
  }), () => {}, () => {});
  await until(() => document.querySelector("code button") !== null);
  document.querySelector<HTMLButtonElement>("code button")!.click();
  const button = Array.from(document.querySelectorAll<HTMLButtonElement>("dialog button")).find((item) => item.textContent === "Продолжить поиск")!;
  button.click();
  await until(() => requests.length === 1 && !button.disabled);
  button.click();
  await until(() => document.querySelector("dialog li button") !== null);
  assert.deepEqual(requests, [["project", undefined], ["project", "position"]]);
}));

test("a stale positive still confirms and a fourth relevant batch can use the next window", () => inChat('<code>item.md</code>', async (_dom, controllers) => {
  let foundFile = true;
  let checks = 0;
  let confirms = 0;
  let failure = "";
  const bridge = mountChatPathButtons(controller(controllers).signal, "window-and-expiry", chatTransport(async (candidates) => {
    checks++;
    return candidates.map((candidate) => foundFile ? found(candidate, "/root/item.md") : { status: "missing", targets: [] });
  }, { confirm: async () => { confirms++; return "missing"; } }), () => {}, (status) => { failure = status; });
  await until(() => document.querySelector("code button") !== null);
  const original = Date.now;
  let offset = 60000;
  Date.now = () => original() + offset;
  try {
    document.querySelector<HTMLButtonElement>("code button")!.click();
    await until(() => failure === "missing");
    assert.equal(confirms, 1);
    assert.equal(document.querySelector("code button"), null);
    assert.equal(document.querySelector("dialog"), null);
    foundFile = false;
    for (let turns = 2; turns <= 4; turns++) {
      bridge.refresh({ hostId: "host", rootPath: "/root", relativePaths: ["item.md"], exact: true });
      await until(() => checks === turns);
      await delay(180);
    }
    foundFile = true;
    offset += 60000;
    bridge.refresh({ hostId: "host", rootPath: "/root", relativePaths: ["item.md"], exact: true });
    await until(() => checks === 5 && document.querySelector("code button") !== null);
  } finally { Date.now = original; }
}));

test("unresolved code identifiers stay undecorated and exact creation invalidates both line spellings", () =>
  inChat("<code>useEffect</code><code>true</code><code>x.md:12:3</code><code>x.md#L3-L7</code>", async (_dom, controllers) => {
    let file = false;
    let checks = 0;
    const bridge = mountChatPathButtons(controller(controllers).signal, "positions", chatTransport(async (candidates) => {
      checks++;
      return candidates.map((candidate) => candidate.text.startsWith("x.md")
        ? file ? found(candidate, "/root/x.md") : { status: "missing", targets: [] }
        : { status: "partial", targets: [] });
    }), () => {}, () => {});
    await until(() => checks === 1);
    await delay(200);
    assert.equal(document.querySelectorAll("code button").length, 0);
    file = true;
    bridge.refresh({ hostId: "host", rootPath: "/root", relativePaths: ["x.md"], exact: true });
    await until(() => document.querySelectorAll("code button").length === 2);
  }));

test("an unrelated event preserves a choice, selecting a duplicate opens its range, and closing releases only the dialog request", () =>
  inChat('<a href="/missing/duplicate.md#L3-L7">duplicate.md</a>', async (_dom, controllers) => {
    const location = { kind: "range", startLine: 3, endLine: 7 } as const;
    const targets = ["/one/duplicate.md", "/two/duplicate.md"].map((item) => ({ ...chatTestTarget(item), location }));
    const released: string[] = [];
    const opened: string[] = [];
    let manual = "";
    let finish!: (value: ChatAnswer) => void;
    const bridge = mountChatPathButtons(controller(controllers).signal, "dialog-lifetime", chatTransport(async () => [{
      status: "partial", targets, scopes: [{ id: "project", rootPath: "/one", label: "One", hostId: "host" }],
    }], {
      more(id) { manual = id; return new Promise((resolve) => { finish = resolve; }); },
      release(id) { released.push(id); },
    }), (target) => { assert.deepEqual(target.location, location); opened.push(target.rootPath); }, () => {});

    await until(() => document.querySelector("a button") !== null);
    document.querySelector<HTMLButtonElement>("a button")!.click();
    bridge.refresh({ hostId: "elsewhere", rootPath: "/another", relativePaths: ["unrelated.md"], exact: true });
    assert.ok(document.querySelector("dialog"));
    document.querySelectorAll<HTMLButtonElement>("dialog li button")[1]!.click();
    await until(() => opened.length === 1);
    assert.deepEqual(opened, ["/two"]);

    document.querySelector<HTMLButtonElement>("a button")!.click();
    Array.from(document.querySelectorAll<HTMLButtonElement>("dialog button")).find((button) => button.textContent === "Продолжить поиск")!.click();
    await until(() => Boolean(manual));
    Array.from(document.querySelectorAll<HTMLButtonElement>("dialog button")).find((button) => button.textContent === "Закрыть")!.click();
    assert.deepEqual(released, [manual]);
    finish({ status: "found", targets });
    await delay(20);
    assert.equal(document.querySelector("dialog"), null);
  }));
