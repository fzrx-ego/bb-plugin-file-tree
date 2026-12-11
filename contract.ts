import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { directoryChangeSchema } from "./directory-change";

export { directoryChangeSchema };

export const SKIP_DIR_NAMES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  "__pycache__",
  ".venv",
  "venv",
]);

export const SKIP_FILE_NAMES = new Set([".DS_Store"]);

export const treeEntrySchema = z.object({
  name: z.string(),
  relativePath: z.string(),
  kind: z.enum(["file", "directory"]),
});
export type TreeEntry = z.infer<typeof treeEntrySchema>;

export const workspaceSchema = z.object({
  /**
   * Null when the root on screen is not this thread's environment — a reveal
   * that landed in another registered project re-roots the tree there.
   */
  environmentId: z.string().nullable(),
  hostId: z.string(),
  rootPath: z.string(),
  rootName: z.string(),
  /**
   * Opaque id the server minted for {hostId, rootPath}. `listDir`,
   * `revealInFinder` and `copyFileToClipboard` take this instead of the raw
   * pair, so the server — not whatever called the RPC — decides which host
   * and path an operation actually touches.
   */
  rootId: z.string(),
});
export type Workspace = z.infer<typeof workspaceSchema>;

export const rootChoiceSchema = z.object({
  id: z.string(),
  /** Project name, or "Thread workspace"; the path is `workspace.rootPath`. */
  label: z.string(),
  projectId: z.string().nullable(),
  workspace: workspaceSchema,
});
export type RootChoice = z.infer<typeof rootChoiceSchema>;

export const workspaceResultSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    workspace: workspaceSchema,
  }),
  z.object({
    ok: z.literal(false),
    reason: z.enum(["no_thread", "no_environment", "no_checkout"]),
  }),
]);
export type WorkspaceResult = z.infer<typeof workspaceResultSchema>;

/** Where a reveal landed, when that is not the thread's own workspace. */
export const revealRootSchema = z.object({
  hostId: z.string(),
  rootPath: z.string(),
  rootName: z.string(),
  rootId: z.string(),
});
export type RevealRoot = z.infer<typeof revealRootSchema>;

export const revealResultSchema = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    relativePath: z.string(),
    isDirectory: z.boolean(),
    /**
     * Set when the path lives in another registered project. Agents cite
     * paths from anywhere, so the tree re-roots there rather than reporting
     * a path the user can plainly see is real.
     */
    root: revealRootSchema.nullable(),
  }),
  z.object({ ok: z.literal(false), message: z.string() }),
]);
export type RevealResult = z.infer<typeof revealResultSchema>;

/**
 * One row in the find-a-file list: enough to draw it, and the absolute path a
 * click hands back to the same reveal that chat paths use.
 */
export const searchHitSchema = z.object({
  name: z.string(),
  /** Relative to the root named below, so a row can show where the file lives. */
  relativePath: z.string(),
  absolutePath: z.string(),
  rootName: z.string(),
});
export type SearchHit = z.infer<typeof searchHitSchema>;

/**
 * A chat link bb aimed at a file that is not there, and the file the same text
 * really names. `text` and `href` identify the anchor the fix belongs to.
 */
export const anchorFixSchema = z.object({
  text: z.string(),
  href: z.string(),
  absolutePath: z.string(),
  hostId: z.string(),
  isDirectory: z.boolean(),
});
export type AnchorFix = z.infer<typeof anchorFixSchema>;

export const gitEntrySchema = z.object({
  relativePath: z.string(), index: z.string(), worktree: z.string(),
  originalPath: z.string().nullable(),
});
export const gitSnapshotSchema = z.object({
  branch: z.string(),
  entries: z.array(gitEntrySchema),
  stashes: z.array(z.string()),
  stashError: z.string().nullable(),
  checkedAt: z.number(),
});
export const chatChangesSchema = z.object({
  workspace: workspaceSchema.nullable(),
  changes: z.array(z.object({
    path: z.string(), movePath: z.string().nullable(), kind: z.string(),
    sourceSeqEnd: z.number(), eventId: z.string(),
  })),
  hasOlderRows: z.boolean(),
});

export const folderSizeSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("pending") }),
  z.object({ state: z.literal("ready"), kib: z.number().int().nonnegative(), checkedAt: z.number(), stale: z.boolean() }),
  z.object({ state: z.enum(["unavailable", "skipped"]), checkedAt: z.number() }),
]);
export const folderSizeDemandId = z.uuid();
export const folderSizePaths = z.array(z.string().min(1)).max(256);
export const folderSizesSchema = z.object({
  sizes: z.record(z.string(), folderSizeSchema),
  pending: z.number().int().nonnegative(),
});
export type FolderSize = z.infer<typeof folderSizeSchema>;
export type FolderSizes = z.infer<typeof folderSizesSchema>;

export const folderSizesContract = defineRpcContract({
  folderSizes: {
    input: z.object({ rootId: z.string().min(1), demandId: folderSizeDemandId, paths: folderSizePaths }).strict(),
    output: folderSizesSchema,
  },
  stopFolderSizes: {
    input: z.object({ rootId: z.string().min(1), demandId: folderSizeDemandId }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
});

export const changesContract = defineRpcContract({
  gitSnapshot: { input: z.object({ rootId: z.string() }).strict(), output: gitSnapshotSchema },
  chatChanges: { input: z.object({ threadId: z.string().min(1) }).strict(), output: chatChangesSchema },
});

export const rpcContract = defineRpcContract({
  statPath: {
    input: z.object({ rootId: z.string().min(1), relativePath: z.string().max(4096) }).strict(),
    output: z.object({ isDirectory: z.boolean() }).strict().nullable(),
  },
  syncDirectoryWatch: {
    input: directoryChangeSchema,
    output: z.object({ ok: z.literal(true), reset: z.boolean() }),
  },
  listRootChoices: {
    input: z.object({
      currentThreadId: z.string().min(1).nullable(),
      pinnedThreadId: z.string().min(1).nullable(),
    }).strict(),
    output: z.object({ choices: z.array(rootChoiceSchema) }),
  },
  resolveInRoot: {
    input: z.object({ rootId: z.string().min(1), path: z.string().trim().min(1).max(4096) }).strict(),
    output: revealResultSchema,
  },
  searchFilesInRoot: {
    input: z.object({ rootId: z.string().min(1), query: z.string().trim().min(1).max(1024), limit: z.number().int().min(1).max(50) }).strict(),
    output: z.object({ hits: z.array(searchHitSchema) }),
  },
  workspaceForThread: {
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: workspaceResultSchema,
  },
  workspaceForProject: {
    input: z.object({ projectId: z.string().min(1) }).strict(),
    output: workspaceResultSchema,
  },
  /** Turn a path as written in a chat message into a workspace-relative one. */
  resolveInWorkspace: {
    input: z
      .object({
        threadId: z.string().min(1),
        path: z.string().trim().min(1).max(4096),
      })
      .strict(),
    output: revealResultSchema,
  },
  /**
   * Which of these candidates are real paths in the thread's workspace.
   * `packs/gws` and `and/or` are the same shape, so the filesystem decides
   * which strings in a message get a reveal affordance.
   */
  /** Diagnostics from the browser, so DOM behaviour is observable in bb.log. */
  clientLog: {
    input: z.object({ message: z.string().max(2000) }).strict(),
    output: z.object({ ok: z.boolean() }),
  },
  resolvePaths: {
    input: z
      .object({
        threadId: z.string().min(1),
        paths: z.array(z.string().trim().min(1).max(4096)).max(200),
      })
      .strict(),
    output: z.object({ known: z.array(z.string()) }),
  },
  /**
   * Find a file by name, or by part of its path, across the thread workspace
   * and the search roots. This is the typed query behind the tree's search
   * box; `resolveInWorkspace` is the same question asked about one written
   * string.
   */
  searchFiles: {
    input: z
      .object({
        threadId: z.string().min(1),
        query: z.string().trim().min(1).max(1024),
        limit: z.number().int().min(1).max(50),
      })
      .strict(),
    output: z.object({ hits: z.array(searchHitSchema) }),
  },
  /**
   * Which of these chat links point at a file that does not exist, and where
   * the linked text actually lives. bb resolves a path written in a message
   * against the thread's own workspace root, so a message that names a file in
   * another project links to a path that was never there.
   */
  resolveFileAnchors: {
    input: z
      .object({
        threadId: z.string().min(1),
        anchors: z
          .array(
            z.object({
              text: z.string().trim().min(1).max(512),
              href: z.string().trim().min(1).max(4096),
            }),
          )
          .max(100),
      })
      .strict(),
    output: z.object({ fixes: z.array(anchorFixSchema) }),
  },
  listDir: {
    input: z
      .object({
        rootId: z.string().min(1),
        relativePath: z.string(),
        showSkipped: z.boolean(),
        fresh: z.boolean().optional(),
      })
      .strict(),
    output: z.object({ entries: z.array(treeEntrySchema) }),
  },
  revealInFinder: {
    input: z
      .object({
        rootId: z.string().min(1),
        relativePath: z.string(),
      })
      .strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true) }),
      z.object({ ok: z.literal(false), message: z.string() }),
    ]),
  },
  openWithDefaultApp: {
    input: z
      .object({
        rootId: z.string().min(1),
        relativePath: z.string(),
      })
      .strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true) }),
      z.object({ ok: z.literal(false), message: z.string() }),
    ]),
  },
  copyFileToClipboard: {
    input: z
      .object({
        rootId: z.string().min(1),
        relativePath: z.string(),
      })
      .strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true) }),
      z.object({ ok: z.literal(false), message: z.string() }),
    ]),
  },
  /**
   * Create an empty `untitled.md` (or untitled-2.md, …) in the given folder
   * and return its workspace-relative path so the tree can select and open it.
   */
  createBlankMarkdown: {
    input: z
      .object({
        rootId: z.string().min(1),
        directoryRelativePath: z.string(),
      })
      .strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), relativePath: z.string() }),
      z.object({ ok: z.literal(false), message: z.string() }),
    ]),
  },
  /** Delete one file. Directories and the tree root are refused. */
  deleteFile: {
    input: z
      .object({
        rootId: z.string().min(1),
        relativePath: z.string(),
      })
      .strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true), relativePath: z.string() }),
      z.object({ ok: z.literal(false), message: z.string() }),
    ]),
  },
});
