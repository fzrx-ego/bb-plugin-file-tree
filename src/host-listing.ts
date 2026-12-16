import { lstat, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import type { TreeEntry } from "../contract";
import { shouldSkip, sortEntries } from "./ignore";
import { OutsideRootError, canonicalRelative, inside, resolveRealUnderRoot, resolveUnderRoot, toRelativePath } from "./paths";

export async function statHostPath(
  rootPath: string,
  relativePath: string,
): Promise<{ isDirectory: boolean } | null> {
  try {
    const absolute = await resolveRealUnderRoot(rootPath, relativePath);
    return { isDirectory: (await stat(absolute)).isDirectory() };
  } catch (cause) {
    if (cause instanceof Error && (cause instanceof OutsideRootError ||
      "code" in cause && ["ENOENT", "ENOTDIR", "ELOOP", "EACCES", "EPERM"].includes(String(cause.code)))) return null;
    throw cause;
  }
}

/** List only immediate children on the target host, including dotfiles when requested. */
export async function listHostDirectory(
  rootPath: string,
  relativePath: string,
  showSkipped: boolean,
): Promise<{ entries: TreeEntry[] }> {
  const absolute = await resolveRealUnderRoot(rootPath, relativePath);
  relativePath = canonicalRelative(relativePath, path);
  const dirents = await readdir(absolute, { withFileTypes: true });
  const entries: TreeEntry[] = [];
  for (const dirent of dirents) {
    if (!showSkipped && dirent.name.startsWith(".")) continue;
    let kind: TreeEntry["kind"];
    if (dirent.isDirectory()) kind = "directory";
    else if (dirent.isFile()) kind = "file";
    else if (dirent.isSymbolicLink()) kind = "symlink";
    else continue;
    const childPath = relativePath === "" ? dirent.name : `${relativePath}/${dirent.name}`;
    const entry = { name: dirent.name, relativePath: childPath, kind };
    if (!shouldSkip(entry, showSkipped)) entries.push(entry);
  }
  return { entries: sortEntries(entries) };
}

/** Only the final component may cross the root, and only on explicit activation. */
export async function resolveHostLink(rootPath: string, relativePath: string) {
  const link = resolveUnderRoot(rootPath, relativePath, path);
  const unavailable = (message: string) => ({ kind: "unavailable" as const, message });
  if (link === rootPath) return unavailable("Select a symbolic link.");
  try {
    const root = await realpath(rootPath);
    const parent = await realpath(path.dirname(link));
    if (!inside(root, parent, path)) return unavailable("Link parent is outside this folder.");
    const source = path.join(parent, path.basename(link));
    if (!(await lstat(source)).isSymbolicLink()) return unavailable("Link changed. Refresh this folder.");
    const target = await realpath(source);
    if (!inside(root, target, path)) return { kind: "external" as const, target };
    const info = await stat(target);
    if (!info.isFile() && !info.isDirectory()) return unavailable("Unsupported link target.");
    if (info.isDirectory() && inside(target, parent, path)) return unavailable("Link points to an ancestor.");
    return { kind: "local" as const, isDirectory: info.isDirectory(),
      relativePath: info.isDirectory() ? relativePath : toRelativePath(root, target, path) };
  } catch (cause) {
    if (cause instanceof Error && "code" in cause) {
      if (cause.code === "ELOOP") return unavailable("Circular link.");
      if (cause.code === "ENOENT" || cause.code === "ENOTDIR") return unavailable("Link target missing.");
      if (cause.code === "EACCES" || cause.code === "EPERM") return unavailable("Link target inaccessible.");
    }
    throw cause;
  }
}

/** Resolve aliases such as macOS /var on the owning host. Try direct prefixes first. */
export async function matchLinkTarget(target: string, roots: string[]) {
  const direct = (root: string) => Number(inside(root, target, path));
  for (const rootPath of roots.filter(root => path.isAbsolute(root))
    .sort((a, b) => direct(b) - direct(a) || b.length - a.length)) {
    try {
      const root = await realpath(rootPath);
      if (!inside(root, target, path)) continue;
      const relativePath = toRelativePath(root, target, path);
      const absolute = await resolveRealUnderRoot(rootPath, relativePath);
      if (absolute !== target) continue;
      const info = await stat(absolute);
      if (!info.isFile() && !info.isDirectory()) return null;
      return { rootPath, relativePath, isDirectory: info.isDirectory() };
    } catch (cause) {
      if (cause instanceof OutsideRootError || (cause instanceof Error && "code" in cause &&
        ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "ELOOP"].includes(String(cause.code)))) continue;
      throw cause;
    }
  }
  return null;
}
