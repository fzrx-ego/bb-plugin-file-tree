import { parseFolderColors } from "@/lib/folder-colors";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import { type RevealRequest, currentRevealGeneration, supersedeReveal, subscribeReveal } from "@/lib/reveal-bus";
import { chatRevealParents, includeRevealedChild, type VisibleReveal } from "@/lib/visible-reveal";
import { useLiveDirectories } from "./useLiveDirectories";
import { visibleDirectories } from "@/lib/visible-directories";
import type { rpcContract, TreeEntry, Workspace } from "../contract";

function ancestorChain(relativePath: string): string[] {
  const chain = [""];
  let accumulated = "";
  for (const part of relativePath.split("/").filter(Boolean)) {
    accumulated = accumulated === "" ? part : `${accumulated}/${part}`;
    chain.push(accumulated);
  }
  return chain;
}

export interface Revealed {
  workspace: Workspace;
  relativePath: string;
  isDirectory: boolean;
}

type LoadReason = "load" | "changed" | "refresh";

type DirState =
  | { status: "loading" }
  | { status: "ready"; entries: TreeEntry[]; preview?: boolean }
  | { status: "error"; message: string; blocked?: boolean };

/** Tree state belongs to the pinned navigator root, not the current route. */
export function useWorkspaceTree(root: Workspace | null, enabled = true) {
  const rpc = useRpc<typeof rpcContract>();
  const { values, isLoading: settingsLoading } = useSettings();
  const showSkipped = values?.showSkipped === true;
  const folderColors = useMemo(() => parseFolderColors(typeof values?.folderColors === "string" ? values.folderColors : ""), [values?.folderColors]);
  const [rerooted, setRerooted] = useState<Workspace | null>(null);
  const [dirs, setDirs] = useState<Record<string, DirState>>({});
  const dirsRef = useRef(dirs);
  dirsRef.current = dirs;
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set([""]));
  const [selected, setSelected] = useState<string | null>(null);
  const [visibleReveal, setVisibleReveal] = useState<VisibleReveal | null>(null);

  const beforeLink = useRef<{ expanded: ReadonlySet<string>; selected: string } | null>(null);
  const pinnedKey = root === null ? "" : `${root.hostId}\n${root.rootPath}`;
  const revealSequence = useRef(0);
  const revealContext = useRef({ root, rpc, pinnedKey, expanded });
  revealContext.current = { root, rpc, pinnedKey, expanded };
  const previousRevealRoot = useRef(pinnedKey);
  useEffect(() => {
    if (previousRevealRoot.current !== "" && previousRevealRoot.current !== pinnedKey) supersedeReveal();
    previousRevealRoot.current = pinnedKey;
    if (!enabled) supersedeReveal();
    return () => { revealSequence.current += 1; };
  }, [pinnedKey, enabled]);
  useEffect(() => {
    beforeLink.current = null;
    setRerooted(null);
    setExpanded(new Set([""]));
    setSelected(null);
    setVisibleReveal(null);
  }, [pinnedKey]);

  const active = rerooted ?? root;
  const activeRef = useRef(active);
  activeRef.current = active;
  const activeRootId = active?.rootId ?? "";
  const stateKey = `${activeRootId}\n${showSkipped}`;
  const stateKeyRef = useRef(stateKey);
  const stateEpoch = useRef(0);
  if (stateKeyRef.current !== stateKey) stateEpoch.current += 1;
  stateKeyRef.current = stateKey;
  const inFlight = useRef(new Map<string, { epoch: number; reason: LoadReason; queued?: LoadReason; promise: Promise<void> }>());
  const revealRef = useRef(visibleReveal);
  revealRef.current = visibleReveal;
  const revealValidation = useRef<{
    target: VisibleReveal; epoch: number; dirty: boolean; promise: Promise<void>;
  } | null>(null);
  useEffect(() => () => { stateEpoch.current += 1; }, []);
  const [folderPreview, setFolderPreview] = useState<{ target: VisibleReveal; entries: TreeEntry[] } | null>(null);
  const activePreview = useRef(false);
  useEffect(() => {
    if (!enabled || !visibleReveal?.fromChat || !visibleReveal.isDirectory ||
        visibleReveal.rootId !== activeRootId || activePreview.current || folderPreview?.target === visibleReveal) return;
    const target = visibleReveal;
    activePreview.current = true;
    void rpc.call("listChatFolderPreview", {
      rootId: target.rootId, relativePath: target.relativePath, showSkipped,
    }).then(({ entries }) => ({ target, entries }), () => ({ target, entries: [] })).then((page) => {
      activePreview.current = false;
      setFolderPreview(page);
    });
  }, [activeRootId, enabled, folderPreview, rpc, showSkipped, visibleReveal]);

  const visibleDirs = useMemo(() => {
    if (visibleReveal === null || visibleReveal.rootId !== activeRootId) return dirs;
    const next: Record<string, DirState> = { ...dirs };
    for (const parent of chatRevealParents(visibleReveal)) {
      next[parent] ??= { status: "ready", entries: folderPreview?.target === visibleReveal && parent === visibleReveal.relativePath ? folderPreview.entries : [], preview: true };
    }
    for (const [parentPath, state] of Object.entries(next)) {
      if (state.status === "ready") next[parentPath] = {
        ...state, entries: includeRevealedChild(state.entries, parentPath, visibleReveal),
      };
    }
    return next;
  }, [activeRootId, dirs, folderPreview, visibleReveal]);

  const loadDir = useCallback(
    (workspace: Workspace, relativePath: string, reason: LoadReason = "load", background = false): Promise<void> => {
      const scope = `${workspace.rootId}\n${showSkipped}`;
      if (stateKeyRef.current !== scope) return Promise.resolve();
      if (background && revealRef.current?.rootId === workspace.rootId &&
          chatRevealParents(revealRef.current).includes(relativePath) && dirsRef.current[relativePath]?.status !== "ready") return Promise.resolve();
      const epoch = stateEpoch.current;
      const loadKey = `${scope}\n${relativePath}`;
      const pending = inFlight.current.get(loadKey);
      if (pending?.epoch === epoch) {
        if (reason === "changed") pending.queued ??= reason;
        if (reason === "refresh" && pending.reason !== "refresh") pending.queued = reason;
        return pending.promise;
      }
      const request: { epoch: number; reason: LoadReason; queued?: LoadReason; promise: Promise<void> } = { epoch, reason, promise: Promise.resolve() };
      const isCurrent = () => stateKeyRef.current === scope && stateEpoch.current === epoch;
      inFlight.current.set(loadKey, request);
      request.promise = (async () => {
        let keepEntries = background;
        do {
          request.queued = undefined;
          setDirs((prev) => keepEntries && prev[relativePath]?.status === "ready"
            ? prev : { ...prev, [relativePath]: { status: "loading" } });
          keepEntries = true;
          try {
            const { entries } = await rpc.call("listDir", {
              rootId: workspace.rootId, relativePath, showSkipped, fresh: request.reason === "refresh",
            });
            if (!isCurrent()) return;
            // Publish progress even if another filesystem event arrived during the call.
            setDirs((prev) => ({ ...prev, [relativePath]: { status: "ready", entries } }));
          } catch (cause) {
            if (!isCurrent()) return;
            setDirs((prev) => ({
              ...prev,
              [relativePath]: { status: "error", message: cause instanceof Error ? cause.message : String(cause) },
            }));
          }
          if (request.queued) request.reason = request.queued;
        } while (request.queued && isCurrent());
      })().finally(() => {
        if (inFlight.current.get(loadKey) === request) inFlight.current.delete(loadKey);
      });
      return request.promise;
    },
    [rpc, showSkipped],
  );

  useEffect(() => {
    dirsRef.current = {};
    setDirs({});
  }, [activeRootId, showSkipped]);

  useEffect(() => {
    if (active === null) return;
    const chatParents = visibleReveal?.rootId === active.rootId ? chatRevealParents(visibleReveal) : [];
    for (const path of visibleDirectories(expanded)) {
      if (chatParents.includes(path)) continue;
      const current = dirsRef.current[path];
      if (current?.status === "ready" || current?.status === "loading") continue;
      void loadDir(active, path);
    }
  }, [activeRootId, expanded, loadDir, showSkipped, visibleReveal]);

  const reveal = useCallback(
    async (
      rawPath: string,
      options?: { linkError?: (message: string) => void; threadId?: string; generation?: number; resolved?: RevealRequest["resolved"] },
    ): Promise<Revealed | null> => {
      const current = activeRef.current;
      if (current === null) return null;
      const navigation = options?.generation ?? supersedeReveal();
      const request = ++revealSequence.current;
      const { rpc, pinnedKey: startingKey } = revealContext.current;
      const isCurrent = () => navigation === currentRevealGeneration() && request === revealSequence.current &&
        startingKey === revealContext.current.pinnedKey && current.rootId === activeRef.current?.rootId;
      let resolved;
      try {
        resolved = options?.linkError
          ? await rpc.call("resolveLink", { rootId: current.rootId, relativePath: rawPath })
          : options?.resolved ?? (options?.threadId === undefined
          ? await rpc.call("resolveInRoot", { rootId: current.rootId, path: rawPath })
          : await rpc.call("resolveInWorkspace", { threadId: options.threadId, path: rawPath }));
      } catch (cause) {
        if (!isCurrent()) return null;
        if (options?.linkError) options.linkError("Cannot open this link.");
        else toast.error(cause instanceof Error ? cause.message : String(cause));
        return null;
      }
      if (!isCurrent()) return null;
      if (!resolved.ok) {
        if (options?.linkError) options.linkError(resolved.message);
        else toast.error(resolved.message);
        return null;
      }

      let landedIn: Workspace;
      if (resolved.root !== null) {
        landedIn = { ...resolved.root, environmentId: null };
      } else if (options?.threadId !== undefined) {
        try {
          const threadRoot = await rpc.call("workspaceForThread", { threadId: options.threadId });
          if (!isCurrent()) return null;
          if (!threadRoot.ok) {
            toast.error("The thread workspace is unavailable.");
            return null;
          }
          landedIn = threadRoot.workspace;
        } catch (cause) {
          if (!isCurrent()) return null;
          toast.error(cause instanceof Error ? cause.message : String(cause));
          return null;
        }
      } else {
        landedIn = current;
      }

      // Preview a verified file in its owning workspace without navigating away.
      if (options?.linkError && !resolved.isDirectory) {
        return { workspace: landedIn, relativePath: resolved.relativePath, isDirectory: false };
      }
      const pinned = revealContext.current.root;
      const isPinned = pinned !== null && landedIn.hostId === pinned.hostId && landedIn.rootPath === pinned.rootPath;
      if (options?.linkError && !isPinned && current.rootId === pinned?.rootId) {
        beforeLink.current = { expanded: revealContext.current.expanded, selected: rawPath };
      }
      if (isPinned) beforeLink.current = null;
      setRerooted(isPinned ? null : landedIn);
      setVisibleReveal(options?.linkError && !resolved.root ? null : {
        rootId: landedIn.rootId,
        relativePath: resolved.relativePath,
        isDirectory: resolved.isDirectory,
        fromChat: options?.resolved !== undefined,
      });
      const chain = ancestorChain(resolved.relativePath);
      const toExpand = resolved.isDirectory ? chain : chain.slice(0, -1);
      setExpanded((prev) =>
        !options?.resolved && landedIn.rootId === current.rootId ? new Set([...prev, ...toExpand]) : new Set(toExpand),
      );
      setSelected(resolved.relativePath);
      return { workspace: landedIn, relativePath: resolved.relativePath, isDirectory: resolved.isDirectory };
    },
    [],
  );

  useEffect(() => {
    // A mounted panel may still be loading its root, or be hidden. Keep the
    // click queued until the tree can actually accept it.
    if (!enabled || activeRootId === "") return;
    return subscribeReveal(({ path, threadId, resolved }, delivery) => {
      void reveal(path, { threadId, generation: delivery.generation, resolved }).then(delivery.acknowledge);
    });
  }, [activeRootId, enabled, reveal]);

  const toggleDir = useCallback((relativePath: string) => {
    const current = activeRef.current;
    if (!expanded.has(relativePath) && current !== null) void loadDir(current, relativePath);
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(relativePath)) next.delete(relativePath);
      else next.add(relativePath);
      return next;
    });
  }, [expanded, loadDir]);

  const revalidateReveal = useCallback((paths: string[]): Promise<void> => {
    const target = revealRef.current;
    if (!target || target.rootId !== activeRef.current?.rootId || !paths.some((parent) =>
      parent === "" || target.relativePath === parent || target.relativePath.startsWith(`${parent}/`))) return Promise.resolve();
    const epoch = stateEpoch.current;
    const pending = revealValidation.current;
    if (pending?.target === target && pending.epoch === epoch) {
      pending.dirty = true;
      return pending.promise;
    }
    const request = { target, epoch, dirty: false, promise: Promise.resolve() };
    const isCurrent = () => revealRef.current === target && stateEpoch.current === epoch;
    revealValidation.current = request;
    request.promise = (async () => {
      do {
        request.dirty = false;
        try {
          const result = await rpc.call("statPath", { rootId: target.rootId, relativePath: target.relativePath });
          if (!isCurrent()) return;
          if (result === null) {
            revealRef.current = null;
            setVisibleReveal((current) => current === target ? null : current);
            setSelected((current) => current === target.relativePath ? null : current);
            return;
          }
        } catch (cause) {
          if (!isCurrent()) return;
          toast.error(`File tree reveal: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      } while (request.dirty && isCurrent());
    })().finally(() => {
      if (revealValidation.current === request) revealValidation.current = null;
    });
    return request.promise;
  }, [rpc]);

  useLiveDirectories(activeRootId, visibleDirectories(expanded), enabled, (blocked) => {
    // A visible directory may turn into a link between listing and renewal.
    // Forget its descendants too, so no renewal follows the obsolete branch.
    setExpanded(prev => new Set([...prev].filter(path =>
      !blocked.some(parent => parent === "" || path === parent || path.startsWith(parent + "/")))));
    setDirs(prev => {
      const next = { ...prev };
      for (const path of blocked) next[path] = { status: "error", blocked: true, message: "Folder unavailable. Click to retry." };
      return next;
    });
  }, (paths, reconcile) => {
    void revalidateReveal(paths);
    const current = activeRef.current;
    if (current === null) return;
    const visible = new Set(visibleDirectories(expanded));
    for (const path of paths) {
      if (visible.has(path)) void loadDir(current, path, reconcile ? "refresh" : "changed", true);
    }
  });

  const showCreated = useCallback(async (relativePath: string) => {
    const workspace = activeRef.current;
    if (workspace === null) return;
    const chain = ancestorChain(relativePath);
    const folders = chain.slice(0, -1);
    setExpanded((prev) => new Set([...prev, ...folders]));
    await loadDir(workspace, folders[folders.length - 1] ?? "", "changed");
    setSelected(relativePath);
  }, [loadDir]);

  const forgetPath = useCallback(async (relativePath: string) => {
    const workspace = activeRef.current;
    if (workspace === null) return;
    setVisibleReveal((current) =>
      current?.rootId === workspace.rootId && current.relativePath === relativePath ? null : current,
    );
    const slash = relativePath.lastIndexOf("/");
    await loadDir(workspace, slash === -1 ? "" : relativePath.slice(0, slash), "changed");
    setSelected((current) => current === relativePath ? null : current);
  }, [loadDir]);

  const reload = useCallback(() => {
    supersedeReveal();
    revealSequence.current += 1;
    setVisibleReveal(null);
    if (rerooted !== null) {
      setRerooted(null);
      setExpanded(beforeLink.current?.expanded ?? new Set([""]));
      setSelected(beforeLink.current?.selected ?? null);
      beforeLink.current = null;
      return;
    }
    const current = activeRef.current;
    if (current === null) return;
    if (!expanded.has("")) setExpanded(new Set([""]));
    for (const path of visibleDirectories(expanded)) void loadDir(current, path, "refresh");
  }, [expanded, loadDir, rerooted]);

  const selectPath = useCallback((path: string | null) => {
    supersedeReveal();
    revealSequence.current += 1;
    setSelected(path);
  }, []);

  const showFolderContents = useCallback((path: string) => {
    const workspace = activeRef.current;
    if (workspace) void loadDir(workspace, path);
  }, [loadDir]);

  return {
    folderColors,
    settingsLoading,
    showChangesPanel: values?.showChangesPanel === true,
    active,
    isRerooted: rerooted !== null,
    dirs: visibleDirs,
    expanded,
    selected,
    setSelected: selectPath,
    reveal,
    toggleDir,
    showFolderContents,
    showCreated,
    forgetPath,
    reload,
  };
}
