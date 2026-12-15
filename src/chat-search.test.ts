import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { mkdtemp, mkdir, rename, rm, symlink, writeFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { createChatHost } from "./chat-host";
import { CHAT_BUDGET, createChatSearch } from "./chat-search";
import type { HostChatInput, HostChatOutput } from "../chat-search-contract";

async function fixture(run: (f: {
  base: string; workspace: string; sources: { path: string; hostId: string }[];
  configured: () => string; setConfig: (value: string) => void;
  search: ReturnType<typeof createChatSearch>; operations: { hostId: string; input: HostChatInput }[];
  check: (text: string, href?: string) => ReturnType<ReturnType<typeof createChatSearch>["check"]>;
  request: () => { threadId: string; requestId: string; clientId: string };
  setInspector: (value: Inspector) => void;
}) => Promise<void>) {
  type Call = { hostId: string; input: HostChatInput };
  const base = await mkdtemp(path.join(os.tmpdir(), "file-tree-chat-search-"));
  const workspace = path.join(base, "workspace");
  await mkdir(workspace);
  const operations: Call[] = [];
  const sources: { path: string; hostId: string }[] = [];
  let rootConfig = "";
  const host = createChatHost();
  let inspect: Inspector = (_hostId, input, signal) => host.inspect(input, signal);
  const bb = { sdk: {
    threads: {
      get: async () => ({ environmentId: "env", projectId: "workspace" }),
      storageLocation: async ({ threadId }: { threadId: string }) =>
        threadId === "thr_other" ? { hostId: "remote", storageRootPath: path.join(base, "thr_other") } : null,
    },
    environments: { get: async () => ({ id: "env", path: workspace, hostId: "local" }) },
    projects: { list: async () => sources.map((source) => ({ sources: [source], name: path.basename(source.path) })) },
    system: { config: async () => ({ primaryHostId: "local" }) },
  } } as unknown as BbPluginApi;
  const search = createChatSearch(bb, async () => rootConfig, (hostId, input, signal) => {
    operations.push({ hostId, input });
    return inspect(hostId, input, signal);
  });
  const request = () => ({ threadId: "thr_fixture", clientId: randomUUID(), requestId: randomUUID() });
  try {
    await run({
      base, workspace, sources, search, operations, request, setConfig: (value) => { rootConfig = value; },
      configured: () => rootConfig,
      check: (text, href) => search.check({ ...request(), candidates: [{ text, ...(href ? { href } : {}) }] }),
      setInspector: (value) => { inspect = value; },
    });
  } finally {
    search.settingsChanged();
    host.dispose();
    await rm(base, { recursive: true, force: true });
  }
}

type Inspector = (hostId: string, input: HostChatInput, signal: AbortSignal) => Promise<HostChatOutput>;

test("a cold miss with 1200 registered roots stays in one fixed budget", () => fixture(async ({ sources, operations, check }) => {
  for (let i = 0; i < 1200; i++) sources.push({ hostId: "remote", path: `/projects/p${i}` });
  const result = await check("missing/report.md");
  assert.ok(result.answers[0]?.status !== "missing");
  assert.ok(operations.length <= CHAT_BUDGET.automatic.calls);
  assert.ok(operations.filter((call) => call.input.kind === "directory").length <= CHAT_BUDGET.automatic.pages);
  assert.ok(result.answers[0]?.scopes?.some((scope) => scope.hostId === "remote"));
}));

test("a fresh complete miss needs zero filesystem RPCs, and a nested basename survives first-level exclusion", () =>
  fixture(async ({ base, sources, operations, check }) => {
    const external = path.join(base, "external");
    await mkdir(path.join(external, "child"), { recursive: true });
    await writeFile(path.join(external, "child", "nested.md"), "");
    sources.push({ hostId: "remote", path: external });
    await check("missing/file.md");
    const warmed = await check("missing/file.md");
    assert.equal(warmed.answers[0]?.status, "missing");
    operations.length = 0;
    assert.equal((await check("missing/file.md")).answers[0]?.status, "missing");
    assert.equal(operations.length, 0);
    const nested = (await check("nested.md")).answers[0]!;
    assert.ok(nested.targets.some((item) => item.hostId === "remote" && item.relativePath === "child/nested.md"));
  }));

test("a wide folder advances by pages in a selected scope and preserves duplicate names", () =>
  fixture(async ({ base, sources, operations, check, search, request }) => {
    const root = path.join(base, "wide");
    await mkdir(path.join(root, "first"), { recursive: true });
    await mkdir(path.join(root, "second"));
    for (let n = 0; n < 550; n++) await writeFile(path.join(root, `file-${n}.txt`), "");
    await writeFile(path.join(root, "first", "result.md"), "");
    await writeFile(path.join(root, "second", "result.md"), "");
    sources.push({ hostId: "remote", path: root });
    const candidate = { text: "result.md" };
    const initial = (await check(candidate.text)).answers[0]!;
    assert.equal(initial.status, "partial");
    const scope = initial.scopes?.find((item) => item.rootPath === root)?.id;
    assert.ok(scope);
    operations.length = 0;
    const first = await search.continue({ ...request(), candidate, scope });
    assert.ok(first.cursor, JSON.stringify(first));
    const pages = operations.filter((op) => op.input.kind === "directory");
    assert.ok(pages.length <= CHAT_BUDGET.manual.pages);
    assert.ok(pages.every((op) => op.input.kind === "directory" && !!op.input.cursor));
    const second = await search.continue({ ...request(), candidate, scope, cursor: first.cursor });
    assert.deepEqual(second.targets.map((item) => item.relativePath).sort(), ["first/result.md", "second/result.md"]);
    assert.equal((await search.continue({ ...request(), candidate, scope, cursor: first.cursor })).status, "expired");
  }));

test("rename invalidates misses, directory snapshots and an older positive target", () =>
  fixture(async ({ workspace, check, search, request }) => {
    await writeFile(path.join(workspace, "before.md"), "");
    const old = (await check("before.md")).answers[0]?.targets[0];
    assert.ok(old);
    assert.equal((await check("after.md")).answers[0]?.status, "missing");
    await rename(path.join(workspace, "before.md"), path.join(workspace, "after.md"));
    search.changed({ hostId: "local", rootPath: workspace }, ["before.md", "after.md"]);
    assert.equal(await search.confirm({ ...request(), target: old }), "missing");
    assert.equal((await check("after.md")).answers[0]?.status, "found");
    await rm(path.join(workspace, "after.md"));
    search.changed({ hostId: "local", rootPath: workspace }, []);
    assert.equal((await check("after.md")).answers[0]?.status, "missing");
  }));

test("native links preserve line ranges and storage host without listing external roots", () =>
  fixture(async ({ base, workspace, operations, check }) => {
    await writeFile(path.join(workspace, "readme.md"), "");
    const cwd = (await check("readme.md", `${workspace}/readme.md#L3-L7`)).answers[0]!;
    assert.equal(cwd.status, "native");
    assert.deepEqual(cwd.targets[0]?.location, { kind: "range", startLine: 3, endLine: 7 });
    assert.equal(operations.length, 1);
    const file = path.join(base, "thr_other", "notes.md");
    await mkdir(path.dirname(file)); await writeFile(file, "");
    const stored = (await check("Notes", `${file}#L10`)).answers[0]!;
    assert.equal(stored.status, "native");
    assert.equal(stored.targets[0]?.hostId, "remote");
    assert.ok(operations.every((op) => op.input.kind === "stat"));
  }));

test("root prefix and explicit skipped names open with native volume case and symlink boundaries", () =>
  fixture(async ({ base, workspace, check }) => {
    await mkdir(path.join(workspace, ".git"));
    await writeFile(path.join(workspace, ".git", "Case.md"), "");
    await writeFile(path.join(base, "outside.md"), "");
    await symlink(path.join(base, "outside.md"), path.join(workspace, "leak.md"));
    await symlink(path.join(workspace, ".git", "Case.md"), path.join(workspace, "safe.md"));
    assert.equal((await check("workspace/.git/Case.md")).answers[0]?.status, "found");
    const insensitive = await stat(path.join(workspace, ".git", "case.md")).then(() => true, () => false);
    assert.equal((await check("./.git/case.md")).answers[0]?.status === "found", insensitive);
    assert.equal((await check("safe.md")).answers[0]?.status, "found");
    assert.equal((await check("leak.md")).answers[0]?.targets.length, 0);
    assert.equal((await check("../outside.md")).answers[0]?.targets.length, 0);
  }));

test("a remote failure is distinguished from a miss and never probes the local host as fallback", () =>
  fixture(async ({ base, sources, operations, check, setInspector }) => {
    sources.push({ hostId: "remote", path: path.join(base, "other") });
    setInspector(async (id, input) => {
      if (id === "remote") throw new Error("Host is offline");
      return input.kind === "directory" ? { kind: "directory", entries: [] } : { kind: "stat", isDirectory: null };
    });
    assert.equal((await check("missing.md")).answers[0]?.status, "unavailable");
    assert.ok(operations.some((op) => op.hostId === "remote"));
    assert.ok(operations.every(({ hostId, input }) => !(hostId === "local" && input.kind !== "home" && input.rootPath.endsWith("/other"))));
  }));

test("the first client releases shared work, the last stops it and a late host answer cannot seed the next context", () =>
  fixture(async ({ workspace, operations, search, request, setInspector }) => {
    let finish!: (value: HostChatOutput) => void;
    let operationSignal!: AbortSignal;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    setInspector(async (_host, _input, signal) => {
      operationSignal = signal;
      return new Promise((resolve) => { finish = resolve; started(); });
    });
    const candidates = [{ text: "late.md" }];
    const first = { ...request(), candidates };
    const second = { ...request(), candidates };
    const a = search.check(first);
    const b = search.check(second);
    await ready;
    search.release(first);
    assert.equal(operationSignal.aborted, false);
    search.release(second);
    assert.equal(operationSignal.aborted, true);
    finish({ kind: "stat", isDirectory: false });
    assert.equal((await a).answers[0]?.status, "expired");
    assert.equal((await b).answers[0]?.status, "expired");
    assert.equal(operations.length, 1);
    search.changed({ hostId: "local", rootPath: workspace }, ["late.md"]);
    setInspector(async (_host, input) =>
      input.kind === "directory" ? { kind: "directory", entries: [] } : { kind: "stat", isDirectory: null });
    assert.equal((await search.check({ ...request(), candidates })).answers[0]?.status, "missing");
  }));

test("settings invalidate an in-flight directory page before it reaches the reverse index", () =>
  fixture(async ({ search, request, setInspector, check }) => {
    let complete!: (value: HostChatOutput) => void;
    let start!: () => void;
    const started = new Promise<void>((resolve) => { start = resolve; });
    setInspector(async (_host, input) => input.kind === "directory"
      ? new Promise((resolve) => { complete = resolve; start(); })
      : { kind: "stat", isDirectory: null });
    const pending = search.check({ ...request(), candidates: [{ text: "src/old.md" }] });
    await started;
    search.settingsChanged();
    complete({ kind: "directory", entries: [{ name: "src", kind: "directory" }] });
    assert.equal((await pending).answers[0]?.status, "expired");
    setInspector(async (_host, input) => input.kind === "directory"
      ? { kind: "directory", entries: [] } : { kind: "stat", isDirectory: null });
    assert.equal((await check("src/old.md")).answers[0]?.status, "missing");
  }));

test("a project outside the first automatic catalog page can be selected and searched explicitly", () =>
  fixture(async ({ base, sources, check, search, request }) => {
    for (let i = 0; i < 73; i++) sources.push({ hostId: "remote", path: `/example/project-${i}` });
    const chosen = path.join(base, "registered-later");
    await mkdir(chosen);
    await writeFile(path.join(chosen, "chosen.md"), "");
    sources.push({ hostId: "remote", path: chosen });
    const candidate = { text: "chosen.md" };
    const first = (await check(candidate.text)).answers[0]!;
    assert.ok(first.scopeCursor);
    assert.ok(first.scopes?.every((scope) => scope.rootPath !== chosen));
    const next = await search.continue({ ...request(), candidate, scope: "projects", cursor: first.scopeCursor });
    const matching = next.scopes?.find((scope) => scope.rootPath === chosen);
    assert.ok(matching);
    const selected = await search.continue({ ...request(), candidate, scope: matching.id });
    assert.equal(selected.status, "found");
    assert.equal(selected.targets[0]?.hostId, "remote");
  }));

test("a generated dead link with a spaced project prefix repairs to the exact external path and line", () =>
  fixture(async ({ base, workspace, sources, check }) => {
    const outside = path.join(base, "Other Project");
    await mkdir(path.join(outside, "docs"), { recursive: true });
    await writeFile(path.join(outside, "docs", "page.md"), "");
    sources.push({ hostId: "remote", path: outside });
    const text = "Other Project/docs/page.md";
    const href = path.join(workspace, text) + "#L12";
    await check(text, href);
    const result = (await check(text, href)).answers[0]!;
    assert.equal(result.status, "found");
    assert.equal(result.repair, true);
    assert.equal(result.targets[0]?.relativePath, "docs/page.md");
    assert.deepEqual(result.targets[0]?.location, { kind: "line", line: 12, column: null });
  }));

test("the public host RPC paginates all first-level names, including skipped folders and symlinks", async () => {
  const { experimental_createHostEntryHarness } = await import("@get-bb/plugin-sdk/testing/host");
  const { default: entry } = await import("../host");
  const harness = experimental_createHostEntryHarness(entry);
  const rootPath = await mkdtemp(path.join(os.tmpdir(), "file-tree-host-chat-"));
  try {
    await mkdir(path.join(rootPath, ".git"));
    for (let n = 0; n < 51; n++) await writeFile(path.join(rootPath, `entry-${n}.md`), "");
    await symlink(path.join(rootPath, "entry-1.md"), path.join(rootPath, "alias"));
    const input = { kind: "directory" as const, rootPath, relativePath: "" };
    const first = await harness.experimental_call("inspectChatPath", input);
    assert.equal(first.kind, "directory");
    if (first.kind !== "directory") return;
    assert.equal(first.entries.length, 32);
    assert.ok(first.cursor);
    const next = await harness.experimental_call("inspectChatPath", { ...input, cursor: first.cursor });
    assert.equal(next.kind, "directory");
    if (next.kind !== "directory") return;
    assert.equal(next.cursor, undefined);
    const names = new Set([...first.entries, ...next.entries].map((entry) => entry.name));
    assert.equal(names.size, 53);
    assert.ok(names.has(".git"));
    assert.ok(names.has("alias"));
  } finally {
    await harness.experimental_dispose();
    await rm(rootPath, { recursive: true, force: true });
  }
});
