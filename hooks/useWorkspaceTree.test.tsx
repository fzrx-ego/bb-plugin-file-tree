import { found, chatTestTarget } from "../lib/chat-path-test-support.test-helper";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { mock } from "bun:test";
import { JSDOM } from "jsdom";
import { act, createElement, StrictMode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { mkdtemp, mkdir, rm, writeFile, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createDirectoryWatchManager as createWatchManager } from "../src/directory-watch";
import { statHostPath } from "../src/host-listing";
import { listHostDirectory } from "../src/host-listing";
import { visibleDirectories } from "../lib/visible-directories";
import { requestReveal, supersedeReveal } from "../lib/reveal-bus";

function createDirectoryWatchManager(
  emit: Parameters<typeof createWatchManager>[0],
  report: Parameters<typeof createWatchManager>[1],
  retain: () => { dispose(): Promise<void> },
  timing?: Parameters<typeof createWatchManager>[2],
) {
  const manager = createWatchManager(emit, report, timing);
  return { ...manager, update: (input: Parameters<typeof manager.update>[0]) => manager.update(input, retain) };
}

const dom = new JSDOM("<body></body>", { url: "http://localhost", pretendToBeVisual: true });
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true,
  Node: dom.window.Node, Element: dom.window.Element, HTMLElement: dom.window.HTMLElement,
  HTMLAnchorElement: dom.window.HTMLAnchorElement, MutationObserver: dom.window.MutationObserver,
  AbortController: dom.window.AbortController, CustomEvent: dom.window.CustomEvent,
  DOMRect: dom.window.DOMRect, HTMLInputElement: dom.window.HTMLInputElement,
  NodeFilter: dom.window.NodeFilter, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
});
let connection = "connected";
let freshSdkIdentities = false;
let showSkipped = false;
let rootPath = "";
const calls: { method: string; input: any }[] = [];
const subscribers = new Set<(payload: unknown) => void>();
const errors: unknown[] = [];
let watchManager: ReturnType<typeof createDirectoryWatchManager>;
let holdWatch: Promise<void> | null = null;
let overrideList: ((input: any) => Promise<any>) | null = null;
let overrideStat: ((input: any) => Promise<any>) | null = null;
let overrideResolve: ((input: any) => Promise<any>) | null = null;
let overridePaths: ((input: any) => Promise<any>) | null = null;
let overrideAnchors: ((input: any) => Promise<any>) | null = null;
let extraChangesRpc: ((method: string) => unknown) | null = null;
let previewResult: boolean | Error = true;
let openExternal: ((input: unknown) => boolean) | undefined;
let nativeOpen: { ok: true } | { ok: false; message: string } | undefined;
const rpc = { call: async (method: string, input: any) => {
  calls.push({ method, input });
  if (extraChangesRpc && (method === "gitSnapshot" || method === "chatChanges")) return extraChangesRpc(method);
  if (method === "openWithDefaultApp" && nativeOpen) return nativeOpen;
  if (method === "clientLog") return { ok: true };
  if (method === "checkChatPaths") {
    if (overridePaths) return overridePaths(input);
    if (overrideAnchors) return overrideAnchors(input);
    return { answers: input.candidates.map((candidate: any) => found(candidate)) };
  }
  if (method === "releaseChatPaths") return { ok: true };
  if (method === "chatPathContext") return "test-context";
  if (method === "confirmChatTarget") return "found";
  if (method === "listChatFolderPreview") return { entries: [] };
  if (method === "syncDirectoryWatch") {
    const result = await watchManager.update({ ...input, rootPath });
    if (holdWatch) await holdWatch;
    return { ok: true, ...result };
  }
  if (method === "statPath") return overrideStat ? overrideStat(input) : statHostPath(rootPath, input.relativePath);
  if (method === "resolveLink" && overrideResolve) return overrideResolve(input);
  if (method === "resolveInRoot") {
    if (overrideResolve) return overrideResolve(input);
    const target = await statHostPath(rootPath, input.path);
    return target ? { ok: true, relativePath: input.path, isDirectory: target.isDirectory, root: null } : { ok: false, message: "missing" };
  }
  if (method === "resolveInWorkspace" && overrideResolve) return overrideResolve(input);
  if (method === "resolveInWorkspace") return { ok: true, relativePath: input.path, isDirectory: false, root: null };
  if (method === "workspaceForThread") return { ok: true, workspace };
  if (method === "listDir") return overrideList ? overrideList(input) : listHostDirectory(rootPath, input.relativePath, input.showSkipped);
  throw new Error(`unexpected RPC ${method}`);
} };
mock.module("@get-bb/plugin-sdk/app", () => ({
  useBbContext: () => ({ projectId: null, threadId: null }),
  useRpc: () => freshSdkIdentities ? { call: rpc.call } : rpc,
  useBbNavigate: () => ({
    experimental_openFilePreview: () => {
      if (previewResult instanceof Error) throw previewResult;
      return previewResult;
    },
    experimental_openFileExternally: (input: unknown) => openExternal?.(input) ?? false,
  }),
  useSettings: () => ({ values: { showSkipped }, isLoading: false }),
  useRealtimeConnectionState: () => connection,
  useRealtime: (_channel: string, fn: (payload: unknown) => void) => {
    useEffect(() => { subscribers.add(fn); return () => { subscribers.delete(fn); }; }, [fn]);
  },
}));
mock.module("sonner", () => ({ toast: { error: (e: unknown) => errors.push(e) } }));
const { useWorkspaceTree } = await import("./useWorkspaceTree");
let model: ReturnType<typeof useWorkspaceTree>;
let mounted: Root | null = null;
let enabled = true;
let rootReady = true;
let workspace = { rootId: "root-1", rootPath: "", rootName: "Test", hostId: "host-1", environmentId: null };
function App() { model = useWorkspaceTree(rootReady ? workspace : null, enabled); return createElement("div", null, Object.entries(model.dirs).map(([key, state]) => createElement("p", { key }, state.status === "ready" ? state.entries.map((e) => e.name).join(",") : state.status))); }
const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function flush(ms = 20) { await act(async () => { await delay(ms); }); }
async function until(predicate: () => boolean) {
  for (let i = 0; i < 100 && !predicate(); i++) await flush(10);
  assert.ok(predicate(), document.body.textContent ?? "no DOM");
}
function names(directory = "") { const state = model.dirs[directory]; return state?.status === "ready" ? state.entries.map((e) => e.name) : []; }
async function setup(strict = false, ready = true) {
  rootPath = await mkdtemp(path.join(os.tmpdir(), "file-tree-react-"));
  workspace = { ...workspace, rootId: "root-1", rootPath };
  calls.length = 0; errors.length = 0; enabled = true; rootReady = ready; connection = "connected"; showSkipped = false; overrideList = null; overrideStat = null; overrideResolve = null; overridePaths = null; overrideAnchors = null; previewResult = true;
  watchManager = createDirectoryWatchManager(async (payload) => { for (const fn of subscribers) fn(payload); }, (e) => errors.push(e), () => ({ dispose: async () => {} }), { leaseMs: 90_000, batchMs: 30 });
  const container = document.createElement("main"); document.body.append(container);
  mounted = createRoot(container);
  await act(async () => { mounted!.render(strict ? createElement(StrictMode, null, createElement(App)) : createElement(App)); });
  await flush();
}
async function rerender() { await act(async () => { mounted!.render(createElement(App)); }); await flush(); }
afterEach(async () => {
  supersedeReveal();
  if (mounted) await act(async () => { mounted!.unmount(); });
  holdWatch = null;
  freshSdkIdentities = false;
  extraChangesRpc = null;
  openExternal = undefined;
  nativeOpen = undefined;
  mounted = null; watchManager?.dispose(); document.body.innerHTML = "";
  if (rootPath) await rm(rootPath, { recursive: true, force: true });
});

test("a document created by chat appears in an already open tree; rename and delete propagate", async () => {
  await setup();
  await writeFile(path.join(rootPath, "generated.md"), "generated by active chat");
  await until(() => names().includes("generated.md"));
  await rename(path.join(rootPath, "generated.md"), path.join(rootPath, "renamed.md"));
  await until(() => names().includes("renamed.md") && !names().includes("generated.md"));
  await rm(path.join(rootPath, "renamed.md"));
  await until(() => !names().includes("renamed.md"));
  assert.deepEqual(errors, []);
});

test("reopening a cached collapsed folder fetches changes; collapsed descendants hold no watches", async () => {
  await setup(); await mkdir(path.join(rootPath, "Docs", "deep"), { recursive: true });
  await until(() => names().includes("Docs"));
  await act(async () => { model.toggleDir("Docs"); }); await flush();
  await act(async () => { model.toggleDir("Docs/deep"); }); await flush();
  await act(async () => { model.toggleDir("Docs"); }); await flush();
  assert.deepEqual(visibleDirectories(model.expanded), [""]);
  assert.equal(watchManager.counts().watches, 1);
  await writeFile(path.join(rootPath, "Docs", "new.md"), "");
  await act(async () => { model.toggleDir("Docs"); });
  await until(() => names("Docs").includes("new.md"));
});

test("hiding the panel releases watches; showing it reconciles files created while hidden", async () => {
  await setup();
  enabled = false; await rerender();
  assert.equal(watchManager.counts().watches, 0);
  const requestCount = calls.filter((c) => c.method === "listDir").length;
  await writeFile(path.join(rootPath, "hidden.md"), ""); await flush(60);
  assert.equal(calls.filter((c) => c.method === "listDir").length, requestCount);
  enabled = true; await rerender();
  await until(() => names().includes("hidden.md"));
});

test("document visibility and realtime reconnect reconcile missed events", async () => {
  await setup();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
  await act(async () => { document.dispatchEvent(new dom.window.Event("visibilitychange")); }); await flush();
  assert.equal(watchManager.counts().watches, 0);
  await writeFile(path.join(rootPath, "missed.md"), "");
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  await act(async () => { document.dispatchEvent(new dom.window.Event("visibilitychange")); });
  await until(() => names().includes("missed.md"));
  connection = "reconnecting"; await rerender();
  await writeFile(path.join(rootPath, "reconnect.md"), "");
  connection = "connected"; await rerender();
  await until(() => names().includes("reconnect.md"));
});

test("late response from a different root cannot replace current tree entries", async () => {
  await setup(); enabled = false; await rerender();
  let release!: (value: any) => void;
  overrideList = async () => new Promise((r) => { release = r; });
  await act(async () => { model.reload(); });
  overrideList = null;
  workspace = { ...workspace, rootId: "root-2", rootPath: rootPath + "/other" };
  await writeFile(path.join(rootPath, "current.md"), "");
  await rerender();
  await until(() => names().includes("current.md"));
  await act(async () => { release({ entries: [{ name: "stale.md", relativePath: "stale.md", kind: "file" }] }); });
  assert.ok(names().includes("current.md")); assert.ok(!names().includes("stale.md"));
});


test("a deleted and recreated expanded folder resumes automatic updates", async () => {
  await setup(); await mkdir(path.join(rootPath, "Docs"));
  await until(() => names().includes("Docs"));
  await act(async () => { model.toggleDir("Docs"); }); await flush();
  await rm(path.join(rootPath, "Docs"), { recursive: true });
  await until(() => !names().includes("Docs"));
  await mkdir(path.join(rootPath, "Docs"));
  await until(() => names().includes("Docs"));
  await writeFile(path.join(rootPath, "Docs", "recreated.md"), "");
  await until(() => names("Docs").includes("recreated.md"));
});


test("lease renewal after a worker restart reconciles files created while no watches existed", async () => {
  const originalSetInterval = globalThis.setInterval;
  let renew: (() => void) | undefined;
  globalThis.setInterval = ((callback: () => void, ms: number, ...args: unknown[]) => {
    if (ms === 30_000) renew = callback;
    return originalSetInterval(callback, ms, ...args);
  }) as typeof setInterval;
  try {
    await setup();
    watchManager.dispose();
    watchManager = createDirectoryWatchManager(async (payload) => { for (const fn of subscribers) fn(payload); }, (e) => errors.push(e), () => ({ dispose: async () => {} }));
    await writeFile(path.join(rootPath, "during-restart.md"), "");
    await act(async () => { renew!(); });
    await until(() => names().includes("during-restart.md"));
    assert.equal(watchManager.counts().sessions, 1);
  } finally { globalThis.setInterval = originalSetInterval; }
});


test("continuous changes with a slow listing show intermediate progress with one request in flight", async () => {
  await setup();
  let concurrent = 0;
  let peak = 0;
  let version = 0;
  overrideList = async () => {
    concurrent++; peak = Math.max(peak, concurrent);
    const snapshot = ++version;
    await delay(110);
    concurrent--;
    return { entries: [{ name: `v${snapshot}.md`, relativePath: `v${snapshot}.md`, kind: "file" }] };
  };
  const watchId = calls.findLast((c) => c.method === "syncDirectoryWatch" && c.input.relativePaths.length)?.input.watchId;
  const observations: string[] = [];
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      for (const fn of subscribers) fn({ watchId, rootId: workspace.rootId, relativePaths: [""] });
      await delay(60);
    });
    observations.push(names().join(","));
  }
  assert.equal(peak, 1);
  assert.ok(new Set(observations.filter(Boolean)).size >= 2, `no intermediate progress: ${observations}`);
  await until(() => concurrent === 0);
  assert.deepEqual(errors, []);
});

test("external rename and delete remove the old chat reveal without hiding existing hidden targets", async () => {
  await setup();
  await writeFile(path.join(rootPath, "revealed.md"), "");
  await until(() => names().includes("revealed.md"));
  await act(async () => { await model.reveal("revealed.md"); });
  await rename(path.join(rootPath, "revealed.md"), path.join(rootPath, "renamed.md"));
  await until(() => !names().includes("revealed.md") && names().includes("renamed.md"));
  await act(async () => { await model.reveal("renamed.md"); });
  await rm(path.join(rootPath, "renamed.md"));
  await until(() => !names().includes("renamed.md"));
  await mkdir(path.join(rootPath, ".hidden"));
  await writeFile(path.join(rootPath, ".hidden", "existing.md"), "");
  await act(async () => { await model.reveal(".hidden/existing.md"); });
  await until(() => names(".hidden").includes("existing.md"));
  await writeFile(path.join(rootPath, "another.md"), "");
  await until(() => names().includes("another.md"));
  assert.ok(names().includes(".hidden"));
  assert.ok(names(".hidden").includes("existing.md"));
  await rm(path.join(rootPath, ".hidden", "existing.md"));
  await until(() => !names(".hidden").includes("existing.md"));
  assert.deepEqual(errors, []);
});


test("React StrictMode effect cleanup cannot strand the initial directory in loading", async () => {
  await setup(true);
  await until(() => model.dirs[""]?.status === "ready");
  await writeFile(path.join(rootPath, "strict-mode.md"), "");
  await until(() => names().includes("strict-mode.md"));
});


test("continuous changes with slow stat remove the deleted reveal before events stop and keep one probe in flight", async () => {
  await setup();
  await writeFile(path.join(rootPath, "slow-reveal.md"), "");
  await until(() => names().includes("slow-reveal.md"));
  await act(async () => { await model.reveal("slow-reveal.md"); });
  let concurrent = 0; let peak = 0;
  overrideStat = async (input) => {
    concurrent++; peak = Math.max(peak, concurrent);
    const result = await statHostPath(rootPath, input.relativePath);
    await delay(110);
    concurrent--;
    return result;
  };
  await rm(path.join(rootPath, "slow-reveal.md"));
  const watchId = calls.findLast((c) => c.method === "syncDirectoryWatch" && c.input.relativePaths.length)?.input.watchId;
  const observations: boolean[] = [];
  for (let i = 0; i < 8; i++) {
    await act(async () => {
      for (const fn of subscribers) fn({ watchId, rootId: workspace.rootId, relativePaths: [""] });
      await delay(60);
    });
    observations.push(names().includes("slow-reveal.md"));
  }
  assert.equal(peak, 1);
  assert.ok(observations.slice(0, -1).some((visible) => !visible), `deleted reveal persisted: ${observations}`);
  await until(() => concurrent === 0);
  assert.ok(!names().includes("slow-reveal.md"));
  assert.deepEqual(errors, []);
});


test("chat reveal buttons survive header rerenders with new SDK handle identities", async () => {
  await setup();
  const { ChatPathBridge } = await import("../components/ChatPathBridge");
  const { subscribeReveal } = await import("../lib/reveal-bus");
  const message = document.createElement("div"); message.className = "group/message";
  const anchor = document.createElement("a"); anchor.href = "file:///tmp/bridge-summary.md"; anchor.textContent = "Executive summary";
  message.append(anchor); document.body.append(message);
  freshSdkIdentities = true;
  await act(async () => { mounted!.render(createElement(ChatPathBridge, { threadId: "bridge-rerender-thread" })); });
  await until(() => anchor.querySelector("button[data-file-tree-reveal]") !== null);
  const original = anchor.querySelector("button") as HTMLButtonElement;
  const reveals: string[] = []; const stop = subscribeReveal(({ path }) => reveals.push(path));
  try {
    original.dispatchEvent(new dom.window.MouseEvent("pointerdown", { bubbles: true }));
    await act(async () => { mounted!.render(createElement(ChatPathBridge, { threadId: "bridge-rerender-thread" })); });
    assert.equal(original.isConnected, true, "rerender removed the pressed button");
    assert.equal(anchor.querySelector("button"), original);
    original.dispatchEvent(new dom.window.MouseEvent("pointerup", { bubbles: true }));
    original.click();
    await until(() => reveals.length === 1);
    assert.deepEqual(reveals, ["/tmp/bridge-summary.md"]);
    assert.equal(calls.filter((c) => c.method === "checkChatPaths").length, 1);
  } finally { stop(); }
});

test("a chat click waits for the tree root to finish loading", async () => {
  await setup(false, false);
  await writeFile(path.join(rootPath, "waiting.md"), "");
  requestReveal("waiting.md", "loading-thread");
  await flush();
  rootReady = true;
  await rerender();
  await until(() => model.selected === "waiting.md");
  assert.deepEqual(errors, []);
});

test("the most recent reveal wins when replies arrive out of order", async () => {
  await setup();
  const releases = new Map<string, (value: any) => void>();
  overrideResolve = (input) => new Promise((resolve) => { releases.set(input.path, resolve); });
  let first!: ReturnType<typeof model.reveal>;
  let second!: ReturnType<typeof model.reveal>;
  await act(async () => { first = model.reveal("older.md"); second = model.reveal("newer.md"); });
  await act(async () => { releases.get("newer.md")!({ ok: true, relativePath: "newer.md", isDirectory: false, root: null }); await second; });
  await act(async () => { releases.get("older.md")!({ ok: true, relativePath: "older.md", isDirectory: false, root: null }); await first; });
  assert.equal(model.selected, "newer.md");
  assert.equal(await first, null, "a stale reveal must not let its caller open the old preview");
});

test("a reveal from a previous pinned folder cannot change the current tree", async () => {
  await setup();
  let release!: (value: any) => void;
  overrideResolve = () => new Promise((resolve) => { release = resolve; });
  let pending!: ReturnType<typeof model.reveal>;
  await act(async () => { pending = model.reveal("old.md"); });
  workspace = { ...workspace, rootId: "root-replaced", rootPath: rootPath + "/replacement" };
  await rerender();
  await act(async () => { release({ ok: true, relativePath: "old.md", isDirectory: false, root: null }); await pending; });
  assert.equal(model.selected, null);
  assert.equal(model.active?.rootId, "root-replaced");
  assert.equal(await pending, null);
});

test("a manual file selection cancels a slower pending reveal and its preview", async () => {
  await setup();
  let release!: (value: any) => void;
  overrideResolve = () => new Promise((resolve) => { release = resolve; });
  let pending!: ReturnType<typeof model.reveal>;
  await act(async () => { pending = model.reveal("older.md"); });
  await act(async () => { model.setSelected("clicked.md"); });
  await act(async () => { release({ ok: true, relativePath: "older.md", isDirectory: false, root: null }); await pending; });
  assert.equal(model.selected, "clicked.md");
  assert.equal(await pending, null);
});

test("a real directory-change notification refreshes a missing chat path", async () => {
  await setup();
  const { ChatPathBridge } = await import("../components/ChatPathBridge");
  const message = document.createElement("div"); message.className = "group/message";
  message.innerHTML = "<code>new-document.md</code>"; document.body.append(message);
  let exists = false;
  overridePaths = async (input) => ({ answers: input.candidates.map((candidate: any) => exists ? found(candidate) : { status: "missing", targets: [] }) });
  await act(async () => { mounted!.render(createElement(ChatPathBridge, { threadId: "notification-thread" })); });
  await until(() => calls.some((call) => call.method === "checkChatPaths"));
  assert.equal(message.querySelector("button"), null);
  exists = true;
  await act(async () => {
    for (const fn of subscribers) fn({ hostId: workspace.hostId, rootPath: workspace.rootPath, relativePaths: ["new-document.md"] });
  });
  await until(() => message.querySelector("button[data-file-tree-reveal]") !== null);
});

test("a repaired chat link shows a visible error when BB declines or throws while opening preview", async () => {
  await setup();
  const { ChatPathBridge } = await import("../components/ChatPathBridge");
  const message = document.createElement("div"); message.className = "group/message";
  message.innerHTML = '<a href="/missing/preview.md">preview.md</a>'; document.body.append(message);
  overrideAnchors = async () => ({ answers: [{ status: "found", repair: true, targets: [chatTestTarget("/actual/preview.md")] }] });
  await act(async () => { mounted!.render(createElement(ChatPathBridge, { threadId: "preview-error-thread" })); });
  await until(() => message.querySelector("a[data-file-tree-fixed]") !== null);
  const anchor = message.querySelector("a")!;
  for (const result of [false, new Error("panel gone")]) {
    previewResult = result;
    anchor.click();
    await until(() => errors.length === (result === false ? 1 : 2));
  }
  assert.deepEqual(errors, ["Could not open the file preview.", "Could not open the file preview."]);
  assert.equal(calls.filter((call) => call.method === "confirmChatTarget").length, 2);
});


test("a chat reveal survives when the tree remounts after delivery", async () => {
  await setup();
  await writeFile(path.join(rootPath, "remounted.md"), "");
  let release!: (value: any) => void;
  let resolutions = 0;
  overrideResolve = async () => {
    resolutions++;
    if (resolutions === 1) return new Promise((resolve) => { release = resolve; });
    return { ok: true, relativePath: "remounted.md", isDirectory: false, root: null };
  };
  requestReveal("remounted.md", "remount-after-delivery");
  await until(() => resolutions === 1);
  await act(async () => { mounted!.render(createElement(App, { key: "replacement-tree" })); });
  await until(() => model.selected === "remounted.md");
  await act(async () => { release({ ok: true, relativePath: "old-response.md", isDirectory: false, root: null }); });
  assert.equal(model.selected, "remounted.md");
});

test("a newer direct preview cancels a slower search reveal", async () => {
  await setup();
  const { openFileTarget } = await import("../lib/open-preview");
  let release!: (value: any) => void;
  overrideResolve = () => new Promise((resolve) => { release = resolve; });
  let pending!: ReturnType<typeof model.reveal>;
  await act(async () => { pending = model.reveal("older-search.md"); });
  let opened: unknown;
  const navigation = { experimental_openFilePreview: (options: unknown) => { opened = options; return true; } } as Parameters<typeof openFileTarget>[0];
  const target = { target: { kind: "host" as const, hostId: "host-1", path: "/newer-chat.md" }, location: null };
  assert.equal(openFileTarget(navigation, target), true);
  await act(async () => { release({ ok: true, relativePath: "older-search.md", isDirectory: false, root: null }); await pending; });
  assert.equal(await pending, null);
  assert.equal(model.selected, null);
  assert.deepEqual(opened, target);
});

test("chat reveal displays its verified branch before any ancestor listing, with an explicit full-folder action", async () => {
  await setup();
  await until(() => model.dirs[""]?.status === "ready");
  await mkdir(path.join(rootPath, "wide", "child"), { recursive: true });
  await writeFile(path.join(rootPath, "wide/child/example.md"), "");
  const before = calls.length;
  await act(async () => {
    requestReveal(path.join(rootPath, "wide/child/example.md"), "revealed-thread", {
      ok: true, relativePath: "wide/child/example.md", isDirectory: false,
      root: { rootId: workspace.rootId, hostId: workspace.hostId, rootPath: workspace.rootPath, rootName: workspace.rootName },
    });
  });
  await until(() => model.selected === "wide/child/example.md");
  const state = model.dirs["wide/child"];
  assert.equal(state?.status, "ready");
  if (state?.status === "ready") assert.ok(state.entries.some((entry) => entry.relativePath === "wide/child/example.md"));
  assert.ok(calls.slice(before).every((call) => call.method !== "listDir" || call.input.relativePath === ""));
  await act(async () => { model.showFolderContents("wide/child"); });
  await until(() => model.dirs["wide/child"]?.status === "ready" &&
    calls.slice(before).some((call) => call.method === "listDir" && call.input.relativePath === "wide/child"));
  await flush();
});

test("Windows ChangesPanel keeps the order and reveals the moved target with Git status", async () => {
  await setup();
  const { ChangesPanel } = await import("../components/ChangesPanel");
  const windowsWorkspace = { ...workspace, hostId: "win-host", rootPath: "C:\\Repo", environmentId: "env-win" };
  const revealed: unknown[] = [];
  const modelForPanel = { ...model, reveal: async (...args: unknown[]) => { revealed.push(args); return null; } };
  extraChangesRpc = (method) => {
    if (method === "chatChanges") return { workspace: windowsWorkspace, hasOlderRows: false, changes: [
      { eventId: "move", sourceSeqEnd: 3, path: "OLD.md", movePath: "src\\Мой файл.md", kind: "moved" },
      { eventId: "edit", sourceSeqEnd: 2, path: "C:/Repo/Edit.md", kind: "modified" },
      { eventId: "ambiguous", sourceSeqEnd: 1, path: "C:wrong.md", kind: "modified" },
    ] };
    return { entries: [{ relativePath: "src/Мой файл.md", index: "R", worktree: " " }] };
  };
  await act(async () => { mounted!.render(createElement(ChangesPanel, {
    tree: modelForPanel, workspace: windowsWorkspace, threadId: "thread-win", enabled: true,
  })); });
  await act(async () => { document.querySelector("button")!.click(); });
  const buttons = Array.from(document.querySelectorAll("button")).slice(-3);
  assert.match(buttons[0]!.textContent!, /OLD\.md → src\\Мой файл\.md.*Переименован/u);
  assert.match(buttons[1]!.textContent!, /C:\/Repo\/Edit\.md/u);
  assert.equal(buttons[2]!.disabled, true);
  await act(async () => { buttons[0]!.click(); buttons[1]!.click(); });
  assert.deepEqual(revealed, [["C:\\Repo\\src\\Мой файл.md", { threadId: "thread-win" }], ["C:/Repo/Edit.md", { threadId: "thread-win" }]]);
});

test("opening or closing a child keeps the existing root watch and avoids extra root listings", async () => {
  await setup();
  await mkdir(path.join(rootPath, "Docs"));
  await until(() => names().includes("Docs"));
  const rootReads = () => calls.filter(({ method, input }) => method === "listDir" && input.relativePath === "").length;
  const reads = rootReads();
  await act(async () => { model.toggleDir("Docs"); });
  await until(() => watchManager.counts().watches === 2 && model.dirs["Docs"]?.status === "ready");
  await act(async () => { model.toggleDir("Docs"); });
  await until(() => watchManager.counts().watches === 1);
  assert.equal(rootReads(), reads);
});


test("Open in default app delegates only remote native refusals to BB with the owning host and path", async () => {
  await setup();
  const { FileTreeBody } = await import("../components/FileTreeBody");
  const entry = { name: "отчёт.txt", relativePath: "Docs/отчёт.txt", kind: "file" as const };
  const remote = { ...workspace, hostId: "win-remote", rootId: "remote-root", rootPath: "D:\\Projects" };
  const externalCalls: unknown[] = [];
  let accepted = true;
  openExternal = (target) => { externalCalls.push(target); return accepted; };
  const renderTree = (active: typeof workspace) => act(async () => {
    mounted!.render(createElement(FileTreeBody, {
      tree: { ...model, active, dirs: { "": { status: "ready", entries: [entry] } } },
      enabled: true, showFolderSizes: false,
    }));
  });
  const openFromMenu = async () => {
    const row = document.querySelector<HTMLButtonElement>('button[title="Docs/отчёт.txt"]');
    assert.ok(row);
    await act(async () => {
      row.dispatchEvent(new dom.window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2 }));
    });
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
      .find((element) => element.textContent?.trim() === "Open in default app");
    assert.ok(item);
    await act(async () => { item.click(); });
  };
  const remoteRefusal = "This file is on another computer.";
  const target = { target: { kind: "host", hostId: "win-remote", path: "D:\\Projects\\Docs\\отчёт.txt" }, location: null };
  nativeOpen = { ok: false, message: remoteRefusal };
  await renderTree(remote);
  await openFromMenu();
  assert.deepEqual(externalCalls, [target]);
  assert.deepEqual(errors, []);

  accepted = false;
  await openFromMenu();
  assert.deepEqual(externalCalls, [target, target]);
  assert.deepEqual(errors, [remoteRefusal]);

  nativeOpen = { ok: false, message: "Access denied" };
  await openFromMenu();
  assert.deepEqual(externalCalls, [target, target]);
  assert.deepEqual(errors, [remoteRefusal, "Access denied"]);

  nativeOpen = { ok: true };
  await renderTree(workspace);
  await openFromMenu();
  assert.deepEqual(externalCalls, [target, target]);
  assert.deepEqual(errors, [remoteRefusal, "Access denied"]);
  const nativeRequests = calls.filter(({ method }) => method === "openWithDefaultApp");
  assert.deepEqual(nativeRequests.map(({ input }) => input), [remote, remote, remote, workspace]
    .map(({ rootId }) => ({ rootId, relativePath: entry.relativePath })));
});

test("link click shows inline failure, navigates on retry and restores the pinned branch", async () => {
  await setup();
  const { FileTreeBody } = await import("../components/FileTreeBody");
  dom.window.HTMLElement.prototype.scrollIntoView = () => {};
  await mkdir(path.join(rootPath, "Docs"));
  const dest = { ...workspace, rootId: "root-2", rootName: "Shared", rootPath: path.join(rootPath, "Shared") };
  overrideList = async ({ relativePath }) => relativePath === "Docs"
    ? { entries: [{ name: "alias", relativePath: "Docs/alias", kind: "symlink" }] }
    : listHostDirectory(rootPath, relativePath, true);
  overrideResolve = async () => ({ ok: false, message: "Link target missing." });
  function Panel() {
    model = useWorkspaceTree(workspace);
    return createElement(FileTreeBody, { tree: model, enabled: true, showFolderSizes: false });
  }
  await act(async () => { mounted!.render(createElement(Panel)); });
  const click = async (title: string) => {
    const row = document.querySelector<HTMLButtonElement>('button[title^="' + title + '"]');
    assert.ok(row, title);
    await act(async () => { row.click(); });
    await flush();
  };
  await until(() => names().includes("Docs"));
  await click("Docs");
  await click("Docs/alias");
  assert.match(document.body.textContent!, /Link target missing/);
  assert.ok(!model.expanded.has("Docs/alias"));
  overrideResolve = async () => ({ ok: true, relativePath: "readme.md", isDirectory: false, root: dest });
  await act(async () => {
    const file = await model.reveal("Docs/alias", { linkError: assert.fail });
    assert.equal(file?.workspace.rootId, dest.rootId);
  });
  assert.equal(model.active?.rootId, workspace.rootId);
  overrideResolve = async () => ({ ok: true, relativePath: "", isDirectory: true, root: dest });
  await click("Docs/alias");
  assert.equal(model.active?.rootId, dest.rootId);
  await click(dest.rootPath + " —");
  assert.equal(model.active?.rootId, workspace.rootId);
  assert.equal(model.selected, "Docs/alias");
  assert.ok(model.expanded.has("Docs"));
  assert.ok(!calls.some(c => c.method === "syncDirectoryWatch" && c.input.relativePaths.includes("Docs/alias")));
  assert.deepEqual(errors, []);
});

test("a worker reset during a change of expanded paths still reconciles the root", async () => {
  await setup();
  await mkdir(path.join(rootPath, "Docs"));
  await until(() => names().includes("Docs"));
  await flush(80);
  watchManager.dispose();
  watchManager = createDirectoryWatchManager(async () => {}, (e) => errors.push(e), () => ({ dispose: async () => {} }));
  await writeFile(path.join(rootPath, "missed.md"), "");
  let release!: () => void;
  holdWatch = new Promise<void>(resolve => { release = resolve; });
  // A directory change triggers a renewal without the explicit focus refresh flag.
  const id = calls.findLast(c => c.method === "syncDirectoryWatch" && c.input.relativePaths.length)!.input.watchId;
  await act(async () => {
    for (const fn of subscribers) fn({ watchId: id, rootId: workspace.rootId, relativePaths: ["unrelated"] });
  });
  await until(() => watchManager.counts().watches === 1);
  await act(async () => { model.toggleDir("Docs"); });
  await act(async () => { release(); });
  await until(() => names().includes("missed.md"));
  assert.deepEqual(errors, []);
});
