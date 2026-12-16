import { runOsAction } from "./src/os-actions";
import { createChatHost } from "./src/chat-host";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract, hostSignals } from "./host-contract";
import { listHostDirectory, matchLinkTarget, resolveHostLink, statHostPath } from "./src/host-listing";

import { createDirectoryWatchManager } from "./src/directory-watch";
import { gitSnapshot } from "./src/git-status";
import { createFolderSizes } from "./src/folder-sizes";

let chatHost: ReturnType<typeof createChatHost> | undefined;
let folderSizes: ReturnType<typeof createFolderSizes> | undefined;
let manager: ReturnType<typeof createDirectoryWatchManager> | undefined;
export default experimental_defineHostEntry({
  experimental_signals: hostSignals,
  dispose: () => {
    chatHost?.dispose();
    chatHost = undefined;
    manager?.dispose();
    manager = undefined;
    folderSizes?.dispose();
    folderSizes = undefined;
  },
  contract: hostContract,
  handlers: {
    inspectChatPath: (input, context) => (chatHost ??= createChatHost()).inspect(input, context.signal),
    folderSizes: ({ rootPath, demandId, paths }, context) => {
      folderSizes ??= createFolderSizes();
      return folderSizes.request(demandId, rootPath, paths, () => context.experimental_retainWorker());
    },
    stopFolderSizes: ({ demandId }) => {
      folderSizes?.stop(demandId);
      return { ok: true as const };
    },
    gitSnapshot: ({ rootPath }) => gitSnapshot(rootPath),
    syncDirectoryWatch: async (input, context) => {
      manager ??= createDirectoryWatchManager(
        (change) => context.experimental_emitSignal("directoriesChanged", change),
        (cause) => console.error("File tree watch:", cause),
      );
      const result = await manager.update(input, () => context.experimental_retainWorker());
      return { ok: true as const, ...result };
    },
    desktopAction: ({ action, rootPath, relativePath }, context) => runOsAction(action, rootPath, relativePath, context.signal),
    matchLinkTarget: ({ target, roots }) => matchLinkTarget(target, roots),
    resolveLink: ({ rootPath, relativePath }) => resolveHostLink(rootPath, relativePath),
    statPath: ({ rootPath, relativePath }) => statHostPath(rootPath, relativePath),
    listDirectory: ({ rootPath, relativePath, showSkipped }) =>
      listHostDirectory(rootPath, relativePath, showSkipped),
  },
});
