import path from "node:path";
import { CHAT_TTL, type HostDirEntry } from "../chat-search-contract";
import { SKIP_DIR_NAMES } from "../contract";

export interface ChatRoot { hostId: string; rootPath: string; label: string }
export const rootKey = (root: ChatRoot) => JSON.stringify([root.hostId, root.rootPath]);
export const foldName = (name: string) => name.normalize("NFD").toLowerCase();
export const childPath = (dir: string, name: string) => dir === "" ? name : `${dir}/${name}`;

export interface ScanDirectory { relative: string; cursor?: string }
interface RootScan {
  root: ChatRoot;
  expires: number;
  queue: ScanDirectory[];
  firstNames: Set<string>;
  firstDirectories: Set<string>;
  directChildren: Map<string, { names: Set<string>; complete: boolean }>;
  firstReady: boolean;
  names: Map<string, Set<string>>;
  entries: number;
  bytes: number;
  limited: boolean;
}

const MAX_SCANS = 24;
const MAX_NAMES = 4096;
const MAX_BYTES = 256 * 1024;
const MAX_QUEUED_DIRS = 192;
const MAX_PER_NAME = 24;

export function createChatIndex() {
  const scans = new Map<string, RootScan>();
  const reverse = new Map<string, Set<string>>();
  function drop(key: string) {
    const scan = scans.get(key);
    if (!scan) return;
    scans.delete(key);
    for (const name of scan.firstNames) {
      const roots = reverse.get(name);
      roots?.delete(key);
      if (roots?.size === 0) reverse.delete(name);
    }
  }
  function get(root: ChatRoot, create: true): RootScan;
  function get(root: ChatRoot, create?: false): RootScan | undefined;
  function get(root: ChatRoot, create = false): RootScan | undefined {
    const key = rootKey(root);
    const prior = scans.get(key);
    if (prior && prior.expires > Date.now()) return prior;
    drop(key);
    if (!create) return undefined;
    if (scans.size >= MAX_SCANS) drop(scans.keys().next().value!);
    const scan = {
      root, expires: Date.now() + CHAT_TTL, queue: [{ relative: "" }],
      firstNames: new Set<string>(), firstDirectories: new Set<string>(), directChildren: new Map(), firstReady: false, names: new Map(), entries: 0, bytes: 0, limited: false,
    };
    scans.set(key, scan);
    return scan;
  }
  function rememberFirst(scan: RootScan, name: string) {
    scan.firstNames.add(name);
    let roots = reverse.get(name);
    if (!roots) reverse.set(name, roots = new Set());
    roots.add(rootKey(scan.root));
  }
  function seedFirst(scan: RootScan, names: readonly string[], checkedAt: number) {
    for (const name of names) rememberFirst(scan, foldName(name));
    scan.firstReady = true;
    scan.expires = Math.min(scan.expires, checkedAt + CHAT_TTL);
  }

  function record(scan: RootScan, directory: ScanDirectory, entries: HostDirEntry[], cursor: string | undefined) {
    const immediateChild = directory.relative !== "" && !directory.relative.includes("/");
    let names = immediateChild ? scan.directChildren.get(directory.relative) : undefined;
    if (!names && immediateChild) scan.directChildren.set(directory.relative, names = { names: new Set(), complete: false });
    for (const entry of entries) {
      scan.bytes += 2 * (directory.relative.length + entry.name.length * 2 + 40);
      if (++scan.entries > MAX_NAMES || scan.bytes > MAX_BYTES) {
        scan.limited = true;
        break;
      }
      const name = foldName(entry.name);
      names?.names.add(name);
      if (directory.relative === "") {
        rememberFirst(scan, name);
        if (entry.kind === "directory" && !SKIP_DIR_NAMES.has(entry.name) && !entry.name.startsWith(".")) scan.firstDirectories.add(entry.name);
      }
      const relative = childPath(directory.relative, entry.name);
      let matches = scan.names.get(name);
      if (!matches) scan.names.set(name, matches = new Set());
      if (matches.size < MAX_PER_NAME) matches.add(relative);
      else scan.limited = true;
      if (entry.kind !== "directory" || SKIP_DIR_NAMES.has(entry.name)) continue;
      if (scan.queue.length >= MAX_QUEUED_DIRS || relative.length > 3500) {
        scan.limited = true;
        continue;
      }
      scan.queue.push({ relative });
    }
    if (cursor === undefined) {
      if (directory.relative === "" && scan.entries <= MAX_NAMES && scan.bytes <= MAX_BYTES) scan.firstReady = true;
      if (names && scan.entries <= MAX_NAMES && scan.bytes <= MAX_BYTES) names.complete = true;
      scan.queue.shift();
    } else directory.cursor = cursor;
    if (scan.entries >= MAX_NAMES || scan.bytes > MAX_BYTES) scan.queue.length = 0;
  }
  return {
    get, record, drop, seedFirst,
    first(name: string) { return reverse.get(foldName(name)); },
    invalidate(hostId: string, absolute: string) {
      for (const [key, scan] of scans) {
        if (scan.root.hostId !== hostId) continue;
        if (inside(scan.root.rootPath, absolute) || inside(absolute, scan.root.rootPath)) drop(key);
      }
    },
    clear() { scans.clear(); reverse.clear(); },
  };
}

export function inside(root: string, absolute: string): boolean {
  const relative = path.relative(root, absolute);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith("../"));
}
