import { realpath } from "node:fs/promises";
import path from "node:path";
import { homeRelative, slashPath, windowsAbsolute } from "../lib/path-syntax";

type PathRules = typeof path.posix;

/** BB's SDK supplies rooted paths with their owner, but no host OS field. */
export function rootRules(root: string): PathRules {
  return windowsAbsolute(root) ? path.win32 : path.posix;
}

export function isAbsolute(value: string, rules = rootRules(value)): boolean {
  return rules === path.win32 ? windowsAbsolute(value) : rules.isAbsolute(value);
}

export function rootName(root: string): string {
  return rootRules(root).basename(root) || root;
}

export function assertSafeRelative(relativePath: string, rules: PathRules): void {
  if (relativePath.includes("\0")) throw new Error("path contains a null byte");
  if (relativePath.split(/[\\/]/u).includes("..") ||
      (rules === path.win32 && /:|(?:^|[\\/])\.{1,2} +(?:[\\/]|$)/u.test(relativePath))) {
    throw new Error("path escapes the workspace");
  }
}

export function canonicalRelative(value: string, rules: PathRules): string {
  assertSafeRelative(value, rules);
  if (rules.isAbsolute(value)) throw new Error("path escapes the workspace");
  if (value === "") return "";
  const normalized = slashPath(rules.normalize(value), rules === path.win32).replace(/\/$/u, "");
  return normalized === "." ? "" : normalized;
}

export function inside(root: string, absolute: string, rules = rootRules(root)): boolean {
  if (!isAbsolute(root, rules) || !isAbsolute(absolute, rules)) return false;
  const relative = rules.relative(root, absolute);
  return relative !== ".." && !relative.startsWith(`..${rules.sep}`) && !rules.isAbsolute(relative);
}

export function toRelativePath(root: string, absolute: string, rules = rootRules(root)): string {
  if (!inside(root, absolute, rules)) throw new Error("path escapes the workspace");
  return canonicalRelative(rules.relative(root, absolute), rules);
}

export function relativeInput(root: string, raw: string): string | null {
  const rules = rootRules(root);
  if (raw === "" || homeRelative(raw, rules === path.win32) !== null || raw.includes("\0") || raw.split(/[\\/]/u).includes("..")) return null;
  try {
    if (isAbsolute(raw, rules)) return toRelativePath(root, raw, rules);
    if (windowsAbsolute(raw)) return null;
    return canonicalRelative(raw, rules);
  } catch {
    return null;
  }
}

export function configuredPath(value: string, ownerRoot?: string, home?: string): string | null {
  const rules = rootRules(ownerRoot ?? home ?? value);
  const relative = homeRelative(value, rules === path.win32);
  if (relative !== null) return home && isAbsolute(home, rules) ? rules.join(home, relative) : null;
  return isAbsolute(value, rules) && !value.includes("\0") ? rules.normalize(value) : null;
}

export function resolveUnderRoot(root: string, relative: string, rules = rootRules(root)): string {
  const joined = rules.join(root, canonicalRelative(relative, rules));
  if (!inside(root, joined, rules)) throw new Error("path escapes the workspace");
  return joined;
}

export class OutsideRootError extends Error {}

/** Resolve symlinks and verify containment on the owning filesystem. */
export async function resolveRealUnderRoot(root: string, relative: string): Promise<string> {
  const lexical = resolveUnderRoot(root, relative, path);
  const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(lexical)]);
  if (!inside(realRoot, realTarget, path)) throw new OutsideRootError("path escapes the workspace");
  return realTarget;
}
