import { absolutePath, joinTreePath, slashPath, windowsAbsolute } from "./path-syntax";

export const gitLabels: Record<string,string> = {" ":"Без изменений", M:"Изменён", A:"Добавлен", D:"Удалён", R:"Переименован", C:"Скопирован", T:"Изменён тип", U:"Конфликт", "?":"Не отслеживается", "!":"Игнорируется"};
export const conflicts: Record<string,string> = {DD:"Удалён с обеих сторон", AU:"Добавлен нами", UD:"Удалён другой стороной", UA:"Добавлен другой стороной", DU:"Удалён нами", AA:"Добавлен с обеих сторон", UU:"Изменён с обеих сторон"};
export function gitDescription(index: string, worktree: string) {
  return conflicts[index+worktree] ?? (index+worktree === "??" ? "Новый, не в Git" : index+worktree === "!!" ? "Игнорируется Git" : `Staged: ${gitLabels[index] ?? index}; рабочая папка: ${gitLabels[worktree] ?? worktree}`);
}
function normalizeAbsolute(raw: string, windows: boolean): string | null {
  if (raw.includes("\0")) return null;
  const value = slashPath(raw, windows);
  const anchor = windows ? /^[a-z]:\/|^\/\/[^/]+\/[^/]+\/?/iu.exec(value)?.[0] : value.startsWith("/") ? "/" : undefined;
  if (!anchor) return null;
  const parts: string[] = [];
  for (const part of value.slice(anchor.length).split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else {
      if (windows && /:|^\.{1,2} +$/u.test(part)) return null;
      parts.push(part);
    }
  }
  return parts.length ? joinTreePath(anchor, parts.join("/")) : anchor;
}

export function relativeChatPath(rootPath: string, raw: string): string | null {
  const windows = windowsAbsolute(rootPath);
  if (!absolutePath(raw)) {
    const relative = slashPath(raw, windows);
    return relative.split(/[\\/]/u).includes("..") || (windows && /:|^\//u.test(relative))
      ? null : relative.replace(/^\.\/|\/$/gu, "");
  }
  const root = normalizeAbsolute(rootPath, windows)?.replace(/\/$/u, "");
  const target = normalizeAbsolute(raw, windows)?.replace(/\/$/u, "");
  if (root === undefined || target === undefined) return null;
  const base = windows ? root.toLowerCase() : root;
  const compared = windows ? target.toLowerCase() : target;
  if (compared === base) return "";
  return compared.startsWith(base + "/") ? target.slice(root.length + 1) : null;
}

export function absoluteChatPath(workspace: { rootPath: string } | null, change: { path: string; movePath?: string | null }) {
  const raw = change.movePath ?? change.path;
  const windows = workspace ? windowsAbsolute(workspace.rootPath) : windowsAbsolute(raw);
  if (absolutePath(raw)) {
    const normalized = normalizeAbsolute(raw, windows);
    return windows && raw.includes("\\") ? normalized?.replaceAll("/", "\\") ?? null : normalized;
  }
  if (!workspace) return null;
  const relative = relativeChatPath(workspace.rootPath, raw);
  if (relative === null || !normalizeAbsolute(workspace.rootPath, windows)) return null;
  return joinTreePath(workspace.rootPath, relative);
}
export function latestByPath<T extends {path:string;sourceSeqEnd:number}>(changes:T[]):T[] {
  const latest=new Map<string,T>();
  for(const change of changes) {
    const previous=latest.get(change.path);
    if(!previous || change.sourceSeqEnd>previous.sourceSeqEnd)latest.set(change.path,change);
  }
  return [...latest.values()];
}
export function findGitEntry(entries:{relativePath:string;index:string;worktree:string;originalPath:string|null}[], relativePath:string) {
  return entries.find(e=>e.relativePath===relativePath || e.relativePath.replace(/\/$/, "")===relativePath)
    ?? entries.find(e=>e.index==="!" && e.relativePath.endsWith("/") && relativePath.startsWith(e.relativePath));
}
