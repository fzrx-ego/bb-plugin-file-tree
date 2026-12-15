import type { TreeEntry } from "../contract";
import { canonicalRelative, resolveUnderRoot, rootRules } from "./paths";
import { resolveRoot } from "./roots";

const LIST_TTL_MS = 8_000;
const MAX_CACHED_DIRECTORIES = 500;
type Listing = { entries: TreeEntry[] };
type Pending = { invalidated: boolean; result: Promise<Listing> };
const listCache = new Map<string, { at: number; listing: Listing }>();
const pending = new Map<string, Pending>();

export type HostDirectoryCall = (input: {
  hostId: string;
  rootPath: string;
  relativePath: string;
  showSkipped: boolean;
}) => Promise<Listing>;

export function invalidateListings(rootId?: string, directories?: readonly string[]): void {
  const matches = (key: string) => {
    if (rootId === undefined) return true;
    const [id, directory] = JSON.parse(key) as [string, string];
    return id === rootId && (!directories || directories.includes(directory));
  };
  for (const key of listCache.keys()) {
    if (matches(key)) listCache.delete(key);
  }
  for (const [key, request] of pending) {
    if (matches(key)) request.invalidated = true;
  }
}

export async function listDir(
  input: { rootId: string; relativePath: string; showSkipped: boolean; fresh?: boolean },
  callHost: HostDirectoryCall,
): Promise<Listing> {
  const root = resolveRoot(input.rootId);
  if (root === undefined) throw new Error("This file tree panel is out of date — reopen it and try again.");
  const { hostId, rootPath } = root;
  const relativePath = canonicalRelative(input.relativePath, rootRules(rootPath));
  resolveUnderRoot(rootPath, relativePath);
  const key = JSON.stringify([input.rootId, relativePath, input.showSkipped]);
  const running = pending.get(key);
  if (running) {
    if (!running.invalidated) return running.result;
    await running.result.catch(() => undefined);
    return listDir(input, callHost);
  }
  const cached = listCache.get(key);
  listCache.delete(key);
  if (!input.fresh && cached && Date.now() - cached.at < LIST_TTL_MS) {
    listCache.set(key, cached);
    return cached.listing;
  }

  const request: Pending = { invalidated: false, result: Promise.resolve().then(read) };
  pending.set(key, request);
  return request.result;

  async function read(): Promise<Listing> {
    try {
      const listing = await callHost({ hostId, rootPath, relativePath, showSkipped: input.showSkipped });
      if (!request.invalidated) {
        listCache.set(key, { at: Date.now(), listing });
        if (listCache.size > MAX_CACHED_DIRECTORIES) listCache.delete(listCache.keys().next().value!);
      }
      return listing;
    } finally {
      pending.delete(key);
    }
  }
}
