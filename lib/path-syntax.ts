const DRIVE_ROOT = /^[a-z]:[\\/]/iu;
const UNC_ROOT = /^[\\/]{2}[^\\/?\.][^\\/]*[\\/][^\\/]+(?=[\\/]|$)/u;

export function windowsAbsolute(value: string): boolean {
  return DRIVE_ROOT.test(value) || UNC_ROOT.test(value);
}

export function absolutePath(value: string): boolean {
  return value.startsWith("/") || windowsAbsolute(value);
}

export function slashPath(value: string, windows: boolean): string {
  return windows ? value.replaceAll("\\", "/") : value;
}

export function joinTreePath(root: string, relative: string): string {
  if (relative === "") return root;
  if (windowsAbsolute(root) && root.includes("\\")) {
    return `${root.replace(/[\\/]+$/u, "")}\\${relative.replaceAll("/", "\\")}`;
  }
  return `${root.replace(/\/+$/u, "")}/${relative}`;
}

export function homeRelative(value: string, windows: boolean): string | null {
  if (value === "~") return "";
  return value.startsWith("~/") || (windows && value.startsWith("~\\"))
    ? value.slice(2) : null;
}
