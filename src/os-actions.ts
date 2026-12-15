import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { resolveRealUnderRoot } from "./paths";

const execFileAsync = promisify(execFile);

export type OsAction = "reveal" | "open" | "copy";
export type OsActionResult = { ok: true } | { ok: false; message: string };

const COPY_FILE_APPLESCRIPT = `
on run argv
  set the clipboard to (POSIX file (item 1 of argv))
end run
`;

const WINDOWS_COMMANDS = {
  open: "Invoke-Item -LiteralPath $env:BB_FILE_TREE_ACTION_PATH -ErrorAction Stop",
  copy: "Set-Clipboard -LiteralPath $env:BB_FILE_TREE_ACTION_PATH -ErrorAction Stop",
} as const;

export function windowsAction(action: OsAction, absolute: string) {
  if (action === "reveal") {
    return { file: "explorer.exe", args: [`/select,${absolute}`] };
  }
  return {
    file: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-STA", "-Command", WINDOWS_COMMANDS[action]],
    env: { ...process.env, BB_FILE_TREE_ACTION_PATH: absolute },
  };
}

/** Runs inside the worker for the host that owns the registered tree root. */
export async function runOsAction(
  action: OsAction, rootPath: string, relativePath: string, signal: AbortSignal,
): Promise<OsActionResult> {
  try {
    const absolute = await resolveRealUnderRoot(rootPath, relativePath);
    if (process.platform === "win32") {
      const { file, args, env } = windowsAction(action, absolute);
      try {
        await execFileAsync(file, args, { env, signal });
      } catch (error) {
        // Explorer can return 1 after handing off to the running desktop shell.
        if (action !== "reveal" || !(error instanceof Error) || !("code" in error) ||
            error.code !== 1 || !("stderr" in error) || error.stderr !== "") throw error;
      }
    } else if (process.platform === "darwin") {
      if (action === "copy") await execFileAsync("osascript", ["-e", COPY_FILE_APPLESCRIPT, absolute], { signal });
      else await execFileAsync("open", action === "reveal" ? ["-R", absolute] : [absolute], { signal });
    } else {
      if (action === "copy") return { ok: false, message: "Copying a file to the clipboard is only supported on macOS and Windows." };
      await execFileAsync("xdg-open", [absolute], { signal });
    }
    return { ok: true };
  } catch (cause) {
    return { ok: false, message: cause instanceof Error ? cause.message : "Could not open or copy the file." };
  }
}
