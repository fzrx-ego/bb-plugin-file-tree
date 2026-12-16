import { hostChatInput, hostChatOutput } from "./chat-search-contract";
import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { directoryChangeSchema, folderSizeDemandId, folderSizePaths, folderSizesSchema, gitSnapshotSchema, treeEntrySchema } from "./contract";

export const hostSignals = { directoriesChanged: { payload: directoryChangeSchema } };

export const hostContract = defineRpcContract({
  inspectChatPath: { input: hostChatInput, output: hostChatOutput },
  folderSizes: {
    input: z.object({ rootPath: z.string().min(1), demandId: folderSizeDemandId, paths: folderSizePaths }).strict(),
    output: folderSizesSchema,
  },
  stopFolderSizes: {
    input: z.object({ demandId: folderSizeDemandId }).strict(),
    output: z.object({ ok: z.literal(true) }),
  },
  gitSnapshot: {
    input: z.object({ rootPath: z.string().min(1) }).strict(),
    output: gitSnapshotSchema,
  },
  syncDirectoryWatch: {
    input: directoryChangeSchema.extend({ rootPath: z.string().min(1) }),
    output: z.object({ ok: z.literal(true), reset: z.boolean(), blocked: z.array(z.string()).max(256) }),
  },
  desktopAction: {
    input: z.object({
      action: z.enum(["reveal", "open", "copy"]),
      rootPath: z.string().min(1),
      relativePath: z.string(),
    }).strict(),
    output: z.discriminatedUnion("ok", [
      z.object({ ok: z.literal(true) }),
      z.object({ ok: z.literal(false), message: z.string() }),
    ]),
  },
  matchLinkTarget: {
    input: z.object({ target: z.string().min(1), roots: z.array(z.string().min(1)) }).strict(),
    output: z.object({ rootPath: z.string(), relativePath: z.string(), isDirectory: z.boolean() }).strict().nullable(),
  },
  resolveLink: {
    input: z.object({ rootPath: z.string().min(1), relativePath: z.string().min(1).max(4096) }).strict(),
    output: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("local"), relativePath: z.string(), isDirectory: z.boolean() }),
      z.object({ kind: z.literal("external"), target: z.string() }),
      z.object({ kind: z.literal("unavailable"), message: z.string() }),
    ]),
  },
  statPath: {
    input: z.object({ rootPath: z.string().min(1), relativePath: z.string() }).strict(),
    output: z.object({ isDirectory: z.boolean() }).strict().nullable(),
  },
  listDirectory: {
    input: z.object({
      rootPath: z.string().min(1),
      relativePath: z.string(),
      showSkipped: z.boolean(),
    }).strict(),
    output: z.object({ entries: z.array(treeEntrySchema) }).strict(),
  },
});
