import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { mkdtemp, mkdir, rm, symlink, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createFakePluginHost, type ExperimentalFakeHostRpcCall } from "@get-bb/plugin-sdk/testing";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import hostEntry from "../host";
import plugin from "../server";
import { registerRoot } from "./roots";
import type { RevealResult } from "../contract";
import { type ChatCandidate, type ChatAnswer, type ChatConfirmation, type ChatTarget } from "../chat-search-contract";

type Around = (rpc: ExperimentalFakeHostRpcCall, next: () => Promise<unknown>) => Promise<unknown>;

function json(value: unknown): unknown {
  assert.deepEqual(value, JSON.parse(JSON.stringify(value)), "public RPC payload must have exactly the JSON shape");
  return value;
}

async function setup(settings: (base: string) => string = () => "") {
  const base = await mkdtemp(path.join(os.tmpdir(), "file-tree-public-rpc-"));
  const workspace = path.join(base, "workspace");
  await mkdir(workspace);
  const environment = { id: "env-a", hostId: "host-a", path: workspace };
  const sources: { path: string; hostId: string }[] = [];
  const storage = new Map<string, { hostId: string; storageRootPath: string }>();
  const traffic: ExperimentalFakeHostRpcCall[] = [];
  const host = experimental_createHostEntryHarness(hostEntry);
  let around: Around = async (_rpc, next) => next();
  let projects = 0;
  const { bb, harness } = createFakePluginHost({
    settings: { searchRoots: settings(base) },
    sdk: {
      threads: { get: async () => ({ environmentId: environment.id }), storageLocation: async ({ threadId }: any) => storage.get(threadId) ?? null },
      environments: { get: async () => ({ ...environment }) },
      projects: { list: async () => { projects++; return sources.map((item) => ({ name: path.basename(item.path), sources: [item] })); } },
      system: { config: async () => ({ primaryHostId: "host-a" }) },
    },
    experimental_callHostRpc: async (rpc) => {
      traffic.push(rpc);
      return around(rpc, () => host.experimental_call(rpc.method as "inspectChatPath", json(rpc.input) as never, { signal: rpc.signal }));
    },
  });
  await plugin(bb);
  const request = (threadId = "thr_fixture") => ({ threadId, requestId: randomUUID(), clientId: randomUUID() });
  const call = <T,>(method: string, value: unknown) => harness.behavior.callRpc(method, json(value)).then((response) => json(response) as T);
  return {
    base, workspace, sources, storage, traffic, environment, harness, call, request,
    projectCalls: () => projects,
    around(value: Around) { around = value; },
    async check(candidates: ChatCandidate[], threadId?: string) {
      return (await call<{ answers: ChatAnswer[] }>("checkChatPaths", { ...request(threadId), candidates })).answers;
    },
    async next(candidate: ChatCandidate, scope: string, cursor?: string) {
      return call<ChatAnswer>("continueChatPath", { ...request(), candidate, scope, ...(cursor ? { cursor } : {}) });
    },
    confirm(target: ChatTarget) { return call<ChatConfirmation>("confirmChatTarget", { ...request(), target }); },
    async dispose() { await harness.lifecycle.dispose(); await host.experimental_dispose(); await rm(base, { recursive: true, force: true }); },
  };
}

test("registered chat RPC preserves JSON on first and last pages and finds an absolute address beyond the first page", async () => {
  const f = await setup();
  try {
    const root = path.join(f.base, "external");
    await mkdir(root);
    for (let n = 0; n < 80; n++) await writeFile(path.join(root, `record-${n}.md`), "");
    f.sources.push({ path: root, hostId: "remote" });
    await writeFile(path.join(f.workspace, "local.md"), "");
    const [local, miss] = await f.check([{ text: "local.md" }, { text: "unknown.md" }]);
    assert.equal(local?.status, "found");
    assert.equal(miss?.status, "partial");
    const pages = f.traffic.filter((rpc) => rpc.hostId === "remote");
    const first = pages.find((rpc) => (rpc.input as any).kind === "directory");
    assert.ok(first);
    assert.equal(Object.hasOwn(first.input as object, "cursor"), false);
    const received = await hostPageNames(root);
    const later = Array.from({ length: 80 }, (_, n) => `record-${n}.md`).find((name) => !received.has(name))!;
    const [absolute] = await f.check([{ text: path.join(root, later) }]);
    assert.ok(absolute?.targets.some((target) => target.hostId === "remote" && target.relativePath === later));
    const scope = miss?.scopes?.find((item) => item.rootPath === root);
    assert.ok(scope);
    const manual = await f.next({ text: "unknown.md" }, scope.id);
    assert.equal(manual.status, "missing");
    assert.ok(!Object.hasOwn(manual, "scopeCursor"));
    assert.ok(!Object.hasOwn(manual, "cursor"));
  } finally { await f.dispose(); }
});

// Use the same filesystem enumeration semantics to pick a known entry
// beyond page one without assuming an OS directory order.
async function hostPageNames(rootPath: string) {
  const fs = await import("node:fs/promises");
  const dir = await fs.opendir(rootPath, { bufferSize: 1 });
  const names = new Set<string>();
  try {
    for (let n = 0; n < 32; n++) names.add((await dir.read())!.name);
    return names;
  } finally { await dir.close(); }
}

test("registered RPC finds Dockerfile and .config entries and continues into a configured subfolder", async () => {
  const f = await setup((base) => path.join(base, "documents"));
  try {
    const docker = path.join(f.workspace, "docker");
    await mkdir(docker); await writeFile(path.join(docker, "Dockerfile"), "");
    const dot = path.join(f.workspace, ".config");
    await mkdir(dot); await writeFile(path.join(dot, "theme.md"), "");
    const rules = path.join(f.base, "documents", "Unregistered", "rules");
    await mkdir(rules, { recursive: true });
    for (let n = 0; n < 40; n++) await mkdir(path.join(f.base, "documents", `sibling-${n}`));
    await writeFile(path.join(rules, "guide.mdc"), "");
    const [initial] = await f.check([{ text: "Dockerfile" }]);
    assert.notEqual(initial?.status, "missing");
    const dockerfile = await f.next({ text: "Dockerfile" }, "workspace");
    assert.ok(dockerfile.targets.some((target) => target.relativePath === "docker/Dockerfile"));
    const hidden = await f.next({ text: "theme.md" }, "workspace");
    assert.ok(hidden.targets.some((target) => target.relativePath === ".config/theme.md"));
    const candidate = { text: "rules/guide.mdc" };
    const [found] = await f.check([candidate]);
    assert.ok(found);
    assert.notEqual(found.status, "missing");
    const root = found.scopes?.find((scope) => scope.rootPath === path.join(f.base, "documents"));
    assert.ok(root || found.targets.length > 0);
    let page = found;
    if (root && page.targets.length === 0) {
      page = await f.next(candidate, root.id);
      for (let n = 0; n < 8 && page.cursor && page.targets.length === 0; n++) page = await f.next(candidate, root.id, page.cursor);
    }
    assert.ok(page.targets.some((target) => target.relativePath === "Unregistered/rules/guide.mdc"));
  } finally { await f.dispose(); }
});

test("registered RPC keeps completed files at the batch deadline and admits both clients fairly", async () => {
  const f = await setup();
  try {
    f.around(async (_rpc, next) => { await new Promise((resolve) => setTimeout(resolve, 120)); return next(); });
    const candidates = Array.from({ length: 8 }, (_, n) => ({ text: `slow-${n}.md` }));
    for (const { text } of candidates) await writeFile(path.join(f.workspace, text), "");
    const [answers, other] = await Promise.all([f.check(candidates), f.check([candidates[0]!], "thr_other")]);
    assert.equal(answers.length, 8);
    assert.ok(answers.some((item) => item.status === "found"));
    assert.ok(answers.some((item) => item.status === "deferred"));
    assert.equal(other[0]?.status, "found");
    assert.equal(await f.confirm(other[0]!.targets[0]!), "expired"); // signed for the other thread
  } finally { await f.dispose(); }
});

test("A→B of the same thread drops the old catalog and rejects context changes during confirmation", async () => {
  const f = await setup((base) => path.join(base, "docs"));
  try {
    const configured = path.join(f.base, "docs");
    await mkdir(configured);
    await writeFile(path.join(configured, "other.md"), "");
    const [old] = await f.check([{ text: "other.md" }]);
    assert.ok(old?.targets[0]);
    assert.equal(old.targets[0].hostId, "host-a");
    const nextWorkspace = path.join(f.base, "workspace-b");
    await mkdir(nextWorkspace);
    Object.assign(f.environment, { id: "env-b", hostId: "host-b", path: nextWorkspace });
    const [updated] = await f.check([{ text: "other.md" }]);
    assert.equal(updated?.targets[0]?.hostId, "host-b");
    assert.equal(await f.confirm(old.targets[0]), "expired");
    f.around(async (rpc, next) => {
      const result = await next();
      if (rpc.hostId === "host-b") f.environment.id = "env-c";
      return result;
    });
    assert.ok(updated?.targets[0]);
    assert.equal(await f.confirm(updated.targets[0]), "expired");
  } finally { await f.dispose(); }
});

test("configured folder nine and subsequent project pages stay accessible with one SDK catalog fetch", async () => {
  const f = await setup((base) => Array.from({ length: 9 }, (_, n) => path.join(base, `folder-${n}`)).join("\n"));
  try {
    for (let n = 0; n < 9; n++) await mkdir(path.join(f.base, `folder-${n}`));
    await writeFile(path.join(f.base, "folder-8", "last.md"), "");
    for (let i = 0; i < 130; i++) f.sources.push({ hostId: "remote", path: `/demo/project-${i}` });
    const candidate = { text: "last.md" };
    const start = await f.next(candidate, "all");
    assert.ok(start.scopeCursor);
    const secondPage = await f.next(candidate, "projects", start.scopeCursor);
    const ninth = secondPage.scopes?.find((item) => item.rootPath === path.join(f.base, "folder-8"));
    assert.ok(ninth);
    const selected = await f.next(candidate, ninth.id);
    assert.equal(selected.targets[0]?.relativePath, "last.md");
    assert.ok(secondPage.scopeCursor);
    const lastPage = await f.next(candidate, "projects", secondPage.scopeCursor);
    assert.ok(lastPage.scopes?.some((item) => item.rootPath.endsWith("project-129")));
    assert.equal(f.projectCalls(), 1);
  } finally { await f.dispose(); }
});

test("manual initial action preserves the descriptive href, thread host and range", async () => {
  const f = await setup();
  try {
    const root = path.join(f.base, "thr_other");
    await mkdir(root);
    await writeFile(path.join(root, "notes.md"), "");
    f.storage.set("thr_other", { hostId: "remote", storageRootPath: root });
    const result = await f.next({ text: "Исходная запись", href: path.join(root, "notes.md") + "#L3-L7" }, "all");
    const target = result.targets[0];
    assert.equal(target?.hostId, "remote");
    assert.deepEqual(target?.location, { kind: "range", startLine: 3, endLine: 7 });
    assert.equal(f.projectCalls(), 0);
    assert.ok(target);
    await rm(path.join(root, "notes.md"));
    await mkdir(path.join(root, "notes.md"));
    assert.equal(await f.confirm(target), "missing");
  } finally { await f.dispose(); }
});

test("ready name hints and manual pages verify the written spelling and resume past spent stat variants", async () => {
  const f = await setup();
  try {
    for (let i = 0; i < 15; i++) {
      const directory = path.join(f.workspace, `candidate-${i}`);
      await mkdir(directory); await writeFile(path.join(directory, "Report.md"), "");
    }
    const search = await f.call<{ hits: unknown[] }>("searchFiles", {
      threadId: "thr_fixture", query: "Report.md", limit: 10,
    });
    assert.ok(search.hits.length);
    const confirmed: string[] = [];
    f.around(async (rpc, next) => {
      const input = rpc.input as { kind?: string; relativePath?: string };
      if (input.kind !== "stat") return next();
      const value = input.relativePath ?? "";
      confirmed.push(value);
      // Simulate a case-sensitive host, regardless of the fixture's volume.
      return { kind: "stat", isDirectory: value === "candidate-14/report.md" ? false : null };
    });
    const [result] = await f.check([{ text: "report.md" }]);
    assert.ok(result?.targets.every((target) => target.relativePath.endsWith("/report.md")));
    assert.ok(confirmed.every((relative) => !relative.includes("Report.md")));
    f.traffic.length = 0;
    const candidate = { text: "report.md" };
    let resultPage = await f.next(candidate, "workspace");
    const first = new Set(f.traffic.flatMap((rpc) => (rpc.input as any).kind === "stat" ? [(rpc.input as any).relativePath] : []));
    assert.ok(resultPage.cursor);
    f.traffic.length = 0;
    for (let n = 0; n < 4 && resultPage.cursor; n++) resultPage = await f.next(candidate, "workspace", resultPage.cursor);
    const later = f.traffic.flatMap((rpc) => (rpc.input as any).kind === "stat" ? [(rpc.input as any).relativePath] : []);
    assert.ok(later.length > 0 && later.every((relative) => !first.has(relative)));
    assert.ok(resultPage.targets.some((target) => target.relativePath === "candidate-14/report.md"));
  } finally { await f.dispose(); }
});

test("a full queue reports busy for confirmation of an existing file", async () => {
  const f = await setup();
  try {
    const name = "existing.md";
    await writeFile(path.join(f.workspace, name), "");
    const [found] = await f.check([{ text: name }]);
    assert.ok(found?.targets[0]);
    let start!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    f.around(async (_rpc, next) => { start(); await waiting; return next(); });
    const jobs = Array.from({ length: 8 }, (_, n) => f.request(`thr_${n}`));
    const work = jobs.map((request) => f.call("checkChatPaths", { ...request, candidates: [{ text: name }] }));
    await started;
    try { assert.equal(await f.confirm(found.targets[0]), "busy"); }
    finally {
      await Promise.all(jobs.map((request) => f.call("releaseChatPaths", request)));
      release();
      await Promise.all(work);
    }
  } finally { await f.dispose(); }
});

function syntheticWindowsHost(f: Awaited<ReturnType<typeof setup>>, initial: string[]) {
  const files = new Set(initial.map((file) => path.win32.normalize(file)));
  f.around(async (rpc, next) => {
    if (rpc.hostId !== "host-win") return next();
    const input = rpc.input as import("../chat-search-contract").HostChatInput;
    if (rpc.method === "desktopAction") return { ok: true };
    if (input.kind === "home") return { kind: "home", path: "C:\\Users\\Юрий" };
    const relative = input.relativePath;
    assert.ok(!relative.includes("\\") && !path.win32.isAbsolute(relative), relative);
    const absolute = path.win32.join(input.rootPath, relative);
    const items = new Map<string, "file" | "directory">();
    const prefix = absolute.endsWith("\\") ? absolute : absolute + "\\";
    for (const file of files) {
      if (!file.startsWith(prefix)) continue;
      const [name, child] = file.slice(prefix.length).split("\\");
      items.set(name!, child ? "directory" : "file");
    }
    if (rpc.method === "statPath") return files.has(absolute) ? { isDirectory: false } : items.size ? { isDirectory: true } : null;
    if (rpc.method === "listDirectory") return { entries: [...items].map(([name, kind]) => ({
      name, kind, relativePath: relative ? relative + "/" + name : name,
    })) };
    if (input.kind === "stat") return { kind: "stat", isDirectory: files.has(absolute) ? false : items.size ? true : null };
    assert.equal(input.kind, "directory");
    return { kind: "directory", entries: [...items].map(([name, kind]) => ({ name, kind })) };
  });
  return files;
}

test("synthetic Win32 host: cold and warm RPC target has canonical tree branch; watch invalidates it", async () => {
  const f = await setup();
  try {
    const root = String.raw`C:\repo`;
    const old = String.raw`C:\repo\src\app.ts`;
    const files = syntheticWindowsHost(f, [old]);
    Object.assign(f.environment, { hostId: "host-win", path: root });
    const spellings = [String.raw`C:\repo\src\app.ts`, "C:/repo/src/app.ts", String.raw`src\app.ts`, "src/app.ts"];
    const cold = await f.check(spellings.map((text) => ({ text })));
    assert.equal(cold.length, spellings.length);
    for (const answer of cold) {
      assert.equal(answer.status, "found");
      assert.equal(answer.targets[0]?.relativePath, "src/app.ts");
    }
    const target = cold[0]!.targets[0]!;
    const directory = await f.call<{ entries: { relativePath: string }[] }>("listDir", { rootId: target.rootId, relativePath: "src\\.", showSkipped: true });
    assert.deepEqual(directory.entries.map((entry) => entry.relativePath), ["src/app.ts"]);
    const { chatRevealParents, includeRevealedChild } = await import("../lib/visible-reveal");
    const reveal = { ...target, fromChat: true };
    assert.deepEqual(chatRevealParents(reveal), ["", "src"]);
    assert.deepEqual(includeRevealedChild([], "", reveal).map((item) => [item.name, item.relativePath]), [["src", "src"]]);
    assert.deepEqual(includeRevealedChild([], "src", reveal).map((item) => [item.name, item.relativePath]), [["app.ts", "src/app.ts"]]);

    assert.equal((await f.next({ text: "absent.md" }, "workspace")).status, "missing");
    const [warm] = await f.check([{ text: "src/app.ts" }]);
    assert.equal(warm?.status, "found");
    assert.equal(warm?.targets[0]?.relativePath, "src/app.ts");

    files.delete(old);
    files.add(String.raw`C:\repo\lib\new.ts`);
    await f.harness.behavior.experimental_emitHostSignal("host-win", "directoriesChanged", {
      watchId: randomUUID(), rootId: target.rootId, relativePaths: [""], changedPaths: ["src", "lib"],
    });
    assert.equal(await f.confirm(target), "missing");
    const [renamed] = await f.check([{ text: String.raw`lib\new.ts` }]);
    assert.equal(renamed?.targets[0]?.relativePath, "lib/new.ts");
  } finally { await f.dispose(); }
});

test("synthetic Win32 host: mixed-host project, UNC link and native routing retain the owner", async () => {
  const f = await setup();
  try {
    const drive = "D:/";
    const share = String.raw`\\Server\Share`;
    const driveFile = "D:/Моя папка/Plan.md";
    const uncFile = String.raw`\\Server\Share\Docs\Read#L4.md`;
    syntheticWindowsHost(f, [driveFile, uncFile]);
    f.sources.push({ path: drive, hostId: "host-win" }, { path: share, hostId: "host-win" });
    const [fromDrive, fromShare] = await f.check([
      { text: driveFile },
      { text: "Документ", href: uncFile, hrefLocation: { kind: "range", startLine: 2, endLine: 5 } },
    ]);
    assert.deepEqual(fromDrive?.targets.map((target) => [target.hostId, target.rootPath, target.relativePath]),
      [["host-win", drive, "Моя папка/Plan.md"]]);
    const target = fromShare?.targets[0];
    assert.ok(target);
    assert.equal(fromShare.repair, true);
    assert.equal(target.hostId, "host-win");
    assert.equal(target.rootPath, share);
    assert.equal(target.relativePath, "Docs/Read#L4.md");
    assert.deepEqual(target.location, { kind: "range", startLine: 2, endLine: 5 });
    for (const action of ["revealInFinder", "openWithDefaultApp", "copyFileToClipboard"]) {
      assert.deepEqual(await f.call(action, { rootId: target.rootId, relativePath: target.relativePath }),
        { ok: false, message: "This file is on another computer." });
    }
    assert.ok(!f.traffic.some((rpc) => rpc.method === "desktopAction"));
    f.harness.sdk.stub("system.config", async () => ({ primaryHostId: "host-win" }));
    assert.deepEqual(await f.call("openWithDefaultApp", { rootId: target.rootId, relativePath: target.relativePath }), { ok: true });
    assert.equal(f.traffic.at(-1)?.hostId, "host-win");
    assert.deepEqual(f.traffic.at(-1)?.input, { action: "open", rootPath: share, relativePath: "Docs/Read#L4.md" });
  } finally { await f.dispose(); }
});

test("synthetic Win32 host: home and searchRoots follow the hosting workspace; drive-relative is rejected", async () => {
  const f = await setup(() => String.raw`~\Docs
D:/Reports`);
  try {
    syntheticWindowsHost(f, ["C:\\Users\\Юрий\\Docs\\home.md", String.raw`D:\Reports\annual.md`]);
    Object.assign(f.environment, { hostId: "host-win", path: "C:/repo" });
    const [home, external, ambiguous] = await f.check([
      { text: String.raw`~\Docs\home.md` }, { text: "annual.md" }, { text: "D:annual.md" },
    ]);
    assert.deepEqual(home?.targets.map((t) => [t.hostId, t.relativePath]), [["host-win", "home.md"]]);
    assert.deepEqual(external?.targets.map((t) => [t.hostId, t.relativePath]), [["host-win", "annual.md"]]);
    assert.deepEqual(ambiguous?.targets, []);
    assert.ok(f.traffic.some((rpc) => rpc.hostId === "host-win" && (rpc.input as { kind?: string }).kind === "home"));
    assert.ok(f.traffic.every((rpc) => rpc.hostId === "host-win"));
    await f.harness.behavior.setSettings({ treeRoot: "~\\Docs" });
    f.harness.sdk.stub("threads.get", async () => ({ environmentId: f.environment.id, projectId: "proj_personal" }));
    const personal = await f.call<import("../contract").WorkspaceResult>("workspaceForThread", { threadId: "thr_fixture" });
    assert.ok(personal.ok);
    assert.equal(personal.workspace.rootPath, "C:\\Users\\Юрий\\Docs");
    assert.equal(personal.workspace.rootName, "Docs");
    assert.equal(personal.workspace.hostId, "host-win");
  } finally { await f.dispose(); }
});

test("link activation is exact, host-bound and lazy, including missing links and loops", async () => {
  const f = await setup(base => path.join(base, "shared"));
  try {
    const rootId = registerRoot("host-a", f.workspace);
    const open = (relativePath: string) => f.call<RevealResult>("resolveLink", { rootId, relativePath });
    const shared = path.join(f.base, "shared");
    const other = path.join(f.base, "other");
    await mkdir(path.join(shared, "docs"), { recursive: true });
    await mkdir(other);
    await mkdir(path.join(f.workspace, "docs"));
    await writeFile(path.join(f.workspace, "file.md"), "local");
    for (const [name, target] of Object.entries({
      local: "docs", file: "file.md", outside: path.join(shared, "docs"), chain: "outside",
      broken: "missing", loop: "loop", back: ".", private: other,
    })) await symlink(target, path.join(f.workspace, name));
    const listing = await f.call<{ entries: { kind: string }[] }>("listDir", { rootId, relativePath: "", showSkipped: true });
    assert.equal(listing.entries.filter(e => e.kind === "symlink").length, 8);
    assert.deepEqual(f.traffic.map(t => t.method), ["listDirectory"]);
    assert.deepEqual(await open("local"), { ok: true, relativePath: "local", isDirectory: true, root: null });
    assert.deepEqual(await open("file"), { ok: true, relativePath: "file.md", isDirectory: false, root: null });
    for (const name of ["broken", "loop", "back", "private", "outside/nested", "docs"]) assert.equal((await open(name)).ok, false, name);
    await assert.rejects(open("../other"));
    f.sources.push({ path: await realpath(other), hostId: "host-b" });
    assert.equal((await open("private")).ok, false);
    f.sources.push({ path: await realpath(other), hostId: "host-a" });
    assert.equal((await open("private")).ok, true);
    const hit = await open("chain");
    assert.ok(hit.ok && hit.root && hit.isDirectory);
    assert.equal(hit.relativePath, "docs");
    assert.equal(hit.root.rootPath, shared);
    assert.equal(hit.root.hostId, "host-a");
    assert.equal(f.traffic.filter(t => t.method === "listDirectory").length, 1);
  } finally { await f.dispose(); }
});
