import { randomUUID } from "node:crypto";
import { opendir, realpath, stat } from "node:fs/promises";
import type { Dir } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { CHAT_PAGE, CHAT_TTL, type HostChatInput, type HostChatOutput, type HostDirEntry } from "../chat-search-contract";
import { inside, isAbsolute, resolveUnderRoot } from "./paths";

const MAX_HANDLES = 24;
interface Page { dir: Dir; key: string; realPath: string; mtime: number; timer: ReturnType<typeof setTimeout> }

function absent(error: unknown): boolean {
  return error instanceof Error && (
    error.message === "path escapes the workspace" ||
    error.message === "path contains a null byte" ||
    "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")
  );
}

async function confined(root: string, relative: string, signal: AbortSignal) {
  const lexical = resolveUnderRoot(root, relative, path);
  signal.throwIfAborted();
  const realRoot = await realpath(root);
  signal.throwIfAborted();
  const realTarget = relative === "" ? realRoot : await realpath(lexical);
  if (!inside(realRoot, realTarget, path)) throw new Error("path escapes the workspace");
  signal.throwIfAborted();
  return realTarget;
}

export function createChatHost() {
  const pages = new Map<string, Page>();
  const close = async (dir: Dir) => {
    try { await dir.close(); } catch { /* A completed handle may already be closed. */ }
  };
  const remove = (id: string) => {
    const page = pages.get(id);
    if (!page) return;
    clearTimeout(page.timer);
    pages.delete(id);
    void close(page.dir);
  };
  let disposed = false;

  async function inspect(input: HostChatInput, signal: AbortSignal): Promise<HostChatOutput> {
    signal.throwIfAborted();
    if (disposed) return { kind: "expired" };
    if (input.kind === "home") return { kind: "home", path: homedir() };
    if (!isAbsolute(input.rootPath, path)) return { kind: "error" };
    if (input.kind === "stat") {
      try {
        const target = await confined(input.rootPath, input.relativePath, signal);
        return { kind: "stat", isDirectory: (await stat(target)).isDirectory() };
      } catch (error) {
        signal.throwIfAborted();
        return absent(error) ? { kind: "stat", isDirectory: null } : { kind: "error" };
      }
    }

    const key = JSON.stringify([input.rootPath, input.relativePath]);
    let dir: Dir | undefined;
    try {
      const target = await confined(input.rootPath, input.relativePath, signal);
      const mtime = (await stat(target)).mtimeMs;
      signal.throwIfAborted();
      if (input.cursor !== undefined) {
        const page = pages.get(input.cursor);
        if (!page || page.key !== key) return { kind: "expired" };
        pages.delete(input.cursor);
        clearTimeout(page.timer);
        dir = page.dir;
        if (target !== page.realPath || page.mtime !== mtime) return { kind: "expired" };
      } else {
        // A one-entry buffer makes the limit apply to entries fetched, even on cancellation.
        dir = await opendir(target, { bufferSize: 1 });
      }
      const entries: HostDirEntry[] = [];
      for (let n = 0; n < CHAT_PAGE; n++) {
        signal.throwIfAborted();
        const entry = await dir.read();
        if (entry === null) return { kind: "directory", entries };
        entries.push({ name: entry.name, kind: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other" });
      }
      signal.throwIfAborted();
      if (disposed) return { kind: "expired" };
      if (input.oneShot) return { kind: "directory", entries };
      if (pages.size >= MAX_HANDLES) remove(pages.keys().next().value!);
      const cursor = randomUUID();
      const timer = setTimeout(() => remove(cursor), CHAT_TTL);
      timer.unref();
      pages.set(cursor, { dir, key, realPath: target, mtime, timer });
      dir = undefined;
      return { kind: "directory", entries, cursor };
    } catch (error) {
      signal.throwIfAborted();
      if (absent(error) && input.cursor === undefined) return { kind: "directory", entries: [] };
      return { kind: "error" };
    } finally {
      if (dir) await close(dir);
    }
  }
  return { inspect, dispose() { disposed = true; for (const id of pages.keys()) remove(id); } };
}
