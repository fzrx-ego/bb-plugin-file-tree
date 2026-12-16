import { shouldSkip, sortEntries } from "./src/ignore";
import { chatContract } from "./chat-search-contract";
import { createChatSearch } from "./src/chat-search";
import { z } from "zod";
import { parseFolderColors } from "./lib/folder-colors";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { changesContract, folderSizesContract, rpcContract } from "./contract";
import { createChatChangesReader } from "./src/chat-changes";
import { hostContract, hostSignals } from "./host-contract";
import type { PathProbe } from "./src/reveal";
import { createBlankMarkdown } from "./src/blank-markdown";
import { deleteFile } from "./src/delete-file";
import { invalidateListings, listDir } from "./src/listing";
import type { OsAction } from "./src/os-actions";
import { canonicalRelative, rootName, rootRules } from "./src/paths";
import { registerRoot, resolveRoot } from "./src/roots";
import {
  makeSearchRootsGetter,
  resolveInRoot,
  resolveInWorkspace,
  searchFiles,
  searchFilesInRoot,
} from "./src/reveal";
import { listRootChoices, workspaceForProject, workspaceForThread } from "./src/workspace";

export { rpcContract } from "./contract";

export default async function plugin(bb: BbPluginApi): Promise<void> {
  bb.log.info("loaded");
  const host = bb.hosts.experimental_client({ contract: hostContract, experimental_signals: hostSignals });
  const probe: PathProbe = (hostId, rootPath, relativePath) =>
    host.call("statPath", { rootPath, relativePath }, { hostId });
  const readHome = async (hostId: string, signal?: AbortSignal) => {
    const result = await host.call("inspectChatPath", { kind: "home" }, { hostId, signal, timeoutMs: 650 });
    return result.kind === "home" ? result.path : undefined;
  };
  const desktopAction = async (action: OsAction, { rootId, relativePath }: { rootId: string; relativePath: string }) => {
    const root = resolveRoot(rootId);
    if (root === undefined) throw new Error("File tree root expired. Choose the folder again.");
    const config = await bb.sdk.system.config();
    if (root.hostId !== config.primaryHostId) return { ok: false as const, message: "This file is on another computer." };
    return host.call("desktopAction", { action, rootPath: root.rootPath, relativePath }, { hostId: root.hostId });
  };

  const settings = bb.settings.define({
    openByDefault: {
      type: "boolean",
      label: "Show the pinned file tree when BB opens",
      default: true,
    },
    showChangesPanel: {
      type: "boolean",
      label: "Показывать блок «Изменения чата · Git»",
      default: false,
    },
    showSkipped: {
      type: "boolean",
      label: "Show hidden and ignored folders (.claude, node_modules, .git, …)",
      default: false,
    },
    folderColors: {
      type: "string",
      label: "Folder colors",
      description: "One rule per line: Strategy = purple or Product = blue. Colors: red, orange, yellow, green, teal, blue, purple, pink or #RRGGBB. Names match at any depth, ignoring case; use a root-relative path for a specific folder. Clear to remove colors.",
      experimental_multiline: true,
      experimental_schema: z.string().superRefine((value, ctx) => {
        try { parseFolderColors(value); }
        catch (error) { ctx.addIssue({ code: "custom", message: error instanceof Error ? error.message : String(error) }); }
      }),
      default: "",
    },
    treeRoot: {
      type: "string",
      label: "Root folder for personal threads",
      description:
        "Absolute path or ~/ path used only for BB personal threads. Project threads always show their project workspace.",
      default: "",
    },
    searchRoots: {
      type: "string",
      label: "Folders to search for paths mentioned in chat (one per line)",
      description:
        "Each folder and its immediate subfolders can host a revealed path, so an unregistered folder like ~/Documents/Agent-Harness still resolves.",
      default: "~/Documents",
    },
  });

  const chat = createChatSearch(bb, async () => (await settings.get()).searchRoots,
    (hostId, input, signal) => host.call("inspectChatPath", input, { hostId, signal }),
    (threadId, context) => bb.realtime.publish("chatPathContextChanged", { threadId, context }));
  const offWatch = host.experimental_onSignal("directoriesChanged", ({ hostId, payload }) => {
    const root = resolveRoot(payload.rootId);
    if (!root || root.hostId !== hostId) return;
    const rules = rootRules(root.rootPath);
    const canonical = (paths: string[]) => paths.flatMap((value) => {
      try { return [canonicalRelative(value, rules)]; }
      catch { return []; }
    });
    const relativePaths = canonical(payload.relativePaths);
    const changedPaths = payload.changedPaths && canonical(payload.changedPaths);
    const exact = changedPaths !== undefined && changedPaths.length > 0 && changedPaths.length === payload.changedPaths?.length;
    const changed = exact ? changedPaths : relativePaths;
    chat.changed(root, changed, exact);
    invalidateListings(payload.rootId, relativePaths);
    bb.realtime.publish("directoriesChanged", { watchId: payload.watchId, rootId: payload.rootId, relativePaths });
    bb.realtime.publish("chatPathsChanged", { ...root, relativePaths: changed, exact });
  });
  bb.onDispose(offWatch);
  settings.onChange((next, previous) => {
    if (next.searchRoots === previous.searchRoots && next.treeRoot === previous.treeRoot && next.showSkipped === previous.showSkipped) return;
    chat.settingsChanged();
    bb.realtime.publish("chatPathSettingsChanged", {});
  });
  bb.onDispose(() => chat.settingsChanged());
  bb.rpc.register(chatContract, {
    chatPathContext: ({ threadId }) => chat.context(threadId),
    checkChatPaths: chat.check,
    continueChatPath: chat.continue,
    confirmChatTarget: chat.confirm,
    releaseChatPaths: chat.release,
  });
  function edited(rootId: string, relativePath: string) {
    invalidateListings(rootId);
    const root = resolveRoot(rootId);
    if (!root) return;
    chat.changed(root, [relativePath]);
    bb.realtime.publish("chatPathsChanged", { ...root, relativePaths: [relativePath], exact: true });
  }

  const getSearchRoots = makeSearchRootsGetter(async () => {
    const values = await settings.get();
    return typeof values.searchRoots === "string" ? values.searchRoots : undefined;
  }, readHome);

  const getTreeRoot = async (): Promise<string | undefined> => {
    const values = await settings.get();
    const root = typeof values.treeRoot === "string" ? values.treeRoot.trim() : "";
    return root === "" ? undefined : root;
  };

  const readChatChanges = createChatChangesReader(bb);
  bb.rpc.register(folderSizesContract, {
    folderSizes: async ({ rootId, demandId, paths }) => {
      const root = resolveRoot(rootId);
      if (!root) throw new Error("File tree root expired. Choose the folder again.");
      return host.call("folderSizes", { rootPath: root.rootPath, demandId, paths }, { hostId: root.hostId });
    },
    stopFolderSizes: async ({ rootId, demandId }) => {
      const root = resolveRoot(rootId);
      if (!root) return { ok: true as const };
      return host.call("stopFolderSizes", { demandId }, { hostId: root.hostId });
    },
  });
  bb.rpc.register(changesContract, {
    gitSnapshot: async ({ rootId }) => {
      const root = resolveRoot(rootId);
      if (!root) throw new Error("Выберите папку заново.");
      return host.call("gitSnapshot", { rootPath: root.rootPath }, { hostId: root.hostId });
    },
    chatChanges: ({ threadId }) => readChatChanges(threadId),
  });

  bb.rpc.register(rpcContract, {
    resolveLink: async ({ rootId, relativePath: raw }) => {
      const source = resolveRoot(rootId);
      if (!source) throw new Error("File tree root expired. Choose the folder again.");
      const { hostId, rootPath } = source;
      const relativePath = canonicalRelative(raw, rootRules(rootPath));
      const link = await host.call("resolveLink", { rootPath, relativePath }, { hostId, timeoutMs: 3000 });
      if (link.kind === "unavailable") return { ok: false as const, message: link.message };
      if (link.kind === "local") return { ok: true as const, relativePath: link.relativePath, isDirectory: link.isDirectory, root: null };

      // Match only configured roots and project sources. No fuzzy search, directory
      // enumeration, or registration of an arbitrary link target as a root.
      const roots = new Set(await getSearchRoots(hostId, rootPath));
      for (const project of await bb.sdk.projects.list({ includePersonal: true })) {
        for (const item of project.sources) if (item.hostId === hostId) roots.add(item.path);
      }
      const hit = await host.call("matchLinkTarget", { target: link.target, roots: [...roots] }, { hostId, timeoutMs: 3000 });
      if (hit && roots.has(hit.rootPath)) {
        const { rootPath, relativePath, isDirectory } = hit;
        return { ok: true as const, relativePath, isDirectory,
          root: { hostId, rootPath, rootName: rootName(rootPath), rootId: registerRoot(hostId, rootPath) } };
      }
      return { ok: false as const, message: "Target outside project and search folders." };
    },
    statPath: async ({ rootId, relativePath }) => {
      const root = resolveRoot(rootId);
      if (!root) throw new Error("File tree root expired. Choose the folder again.");
      return probe(root.hostId, root.rootPath, canonicalRelative(relativePath, rootRules(root.rootPath)));
    },
    syncDirectoryWatch: async (input) => {
      const root = resolveRoot(input.rootId);
      if (!root) throw new Error("File tree root expired. Choose the folder again.");
      const relativePaths = input.relativePaths.map((path) => canonicalRelative(path, rootRules(root.rootPath)));
      return host.call("syncDirectoryWatch", { ...input, relativePaths, rootPath: root.rootPath }, { hostId: root.hostId });
    },
    listRootChoices: async (input) => ({
      choices: await listRootChoices(bb, input, await getTreeRoot(), readHome),
    }),
    resolveInRoot: (input) => resolveInRoot(bb, input, getSearchRoots, probe, readHome),
    searchFilesInRoot: (input) => searchFilesInRoot(bb, input, getSearchRoots),
    workspaceForThread: async ({ threadId }) =>
      workspaceForThread(bb, threadId, await getTreeRoot(), undefined, readHome),
    workspaceForProject: async ({ projectId }) =>
      workspaceForProject(bb, projectId, await getTreeRoot(), readHome),
    resolveInWorkspace: async (input) => {
      const result = await resolveInWorkspace(bb, input, getSearchRoots, probe, readHome);
      bb.log.info(
        `reveal ${JSON.stringify(input.path)} -> ${
          result.ok ? `${result.relativePath} (root ${result.root?.rootName ?? "thread"})` : result.message
        }`,
      );
      return result;
    },
    clientLog: ({ message }) => {
      bb.log.info(`client: ${message}`);
      return { ok: true };
    },
    searchFiles: async (input) => {
      const result = await searchFiles(bb, input, getSearchRoots);
      bb.log.info(
        `searchFiles ${JSON.stringify(input.query)} -> ${result.hits.length} hits`,
      );
      return result;
    },
    listChatFolderPreview: async ({ rootId, relativePath: raw, showSkipped }) => {
      const root = resolveRoot(rootId);
      if (!root) return { entries: [] };
      const relativePath = canonicalRelative(raw, rootRules(root.rootPath));
      const page = await host.call("inspectChatPath", {
        kind: "directory", rootPath: root.rootPath, relativePath, oneShot: true,
      }, { hostId: root.hostId, timeoutMs: 650 });
      if (page.kind !== "directory") return { entries: [] };
      const entries = page.entries.flatMap(({ name, kind }) => kind === "other" || (!showSkipped && name.startsWith("."))
        ? [] : [{ name, kind, relativePath: relativePath ? `${relativePath}/${name}` : name }]);
      return { entries: sortEntries(entries.filter((entry) => !shouldSkip(entry, showSkipped))) };
    },
    listDir: (input) => listDir(input, ({ hostId, ...request }) =>
      host.call("listDirectory", request, { hostId })),
    revealInFinder: (input) => desktopAction("reveal", input),
    openWithDefaultApp: (input) => desktopAction("open", input),
    copyFileToClipboard: (input) => desktopAction("copy", input),
    createBlankMarkdown: async (input) => {
      const result = await createBlankMarkdown(bb, input);
      if (result.ok) edited(input.rootId, result.relativePath);
      return result;
    },
    deleteFile: async (input) => {
      const result = await deleteFile(bb, input);
      if (result.ok) edited(input.rootId, result.relativePath);
      return result;
    },
  });

  bb.onDispose(() => {
    bb.log.info("disposed");
  });
}
