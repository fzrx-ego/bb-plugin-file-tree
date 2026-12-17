import { windowsAbsolute } from "@/lib/path-syntax";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useBbContext, useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import { FileTreePanel } from "@/components/FileTreePanel";
import { RailResizeHandle } from "@/components/RailResizeHandle";
import { RootPicker } from "@/components/RootPicker";
import { TitleBarFileTreeToggle } from "@/components/TitleBarFileTreeToggle";
import { REQUEST, requestDock } from "@/lib/review-dock-boundary";
import { RAIL_MOTION } from "@/lib/rail-motion";
import { acquireRailInset, syncRailInset } from "@/lib/rail-inset";
import { usePortalScopeProps } from "@/lib/portal-scope";
import { RAIL_EVENT, initializeRailOpen, writeStoredOpen } from "@/lib/rail-state";
import { useRailWidthPx } from "@/lib/rail-width";
import { cn } from "@/lib/utils";
import { useWindowFrame } from "@/lib/window-frame";
import type { RootChoice, rpcContract } from "../contract";

const FOLDER_SIZES_KEY = "bb-plugin-file-tree:folder-sizes";

function readFolderSizes(): boolean {
  try {
    return localStorage.getItem(FOLDER_SIZES_KEY) === "1";
  } catch {
    return false;
  }
}

const ROOT_STORAGE_KEY = "bb-plugin-file-tree:pinned-root";

function readPinnedRoot(): string | null {
  try {
    const value = localStorage.getItem(ROOT_STORAGE_KEY);
    return value !== null && /^(?:thread|source|personal):[\w-]{1,128}$/u.test(value)
      ? value
      : null;
  } catch {
    return null;
  }
}

function writePinnedRoot(id: string): void {
  try {
    localStorage.setItem(ROOT_STORAGE_KEY, id);
  } catch {
    // The choice still lasts for this window when storage is unavailable.
  }
}

/** Mounted once per BB window. Navigation never owns or unmounts the tree. */
export function GlobalFileTreeRail() {
  const rpc = useRpc<typeof rpcContract>();
  const { threadId, projectId } = useBbContext();
  const { values, isLoading: settingsLoading } = useSettings();
  const compact = useIsCompactViewport();
  const railWidthPx = useRailWidthPx();
  const frame = useWindowFrame();
  const portalScopeProps = usePortalScopeProps();
  const insetHolderId = useRef(`file-tree:window:${Math.random().toString(36).slice(2)}`).current;
  const initialized = useRef(false);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<"files" | "artifacts">("files");
  const railId = useId();
  const [ready, setReady] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(readPinnedRoot);
  const [choices, setChoices] = useState<RootChoice[]>([]);
  const [loadingRoots, setLoadingRoots] = useState(true);
  const [rootError, setRootError] = useState<string | null>(null);
  const [refreshCount, setRefreshCount] = useState(0);
  const [showFolderSizes, setShowFolderSizes] = useState(readFolderSizes);
  // The Artifacts tab exists only while another plugin (Review Artifacts)
  // has mounted its panel into the dock anchor below.
  const [artifactsAnchor, setArtifactsAnchor] = useState<HTMLDivElement | null>(null);
  const [hasArtifactsPanel, setHasArtifactsPanel] = useState(false);
  useEffect(() => {
    if (artifactsAnchor === null) {
      setHasArtifactsPanel(false);
      return;
    }
    const update = () => setHasArtifactsPanel(artifactsAnchor.childElementCount > 0);
    update();
    const observer = new MutationObserver(update);
    observer.observe(artifactsAnchor, { childList: true });
    return () => observer.disconnect();
  }, [artifactsAnchor]);

  useEffect(() => {
    if (settingsLoading || initialized.current) return;
    initialized.current = true;
    if (compact) writeStoredOpen(false);
    setOpen(compact ? false : initializeRailOpen(values?.openByDefault !== false));
    setReady(true);
  }, [compact, settingsLoading, values?.openByDefault]);

  useEffect(() => {
    const onRailEvent = (event: Event) => {
      const next = (event as CustomEvent<boolean>).detail;
      if (typeof next !== "boolean") return;
      setOpen(next);
      if (next) setView("files");
    };
    const onDockRequest = (event: Event) => {
      const target = (event as CustomEvent<{ target?: string }>).detail?.target;
      if (target !== "files" && (target !== "artifacts" || !threadId)) return;
      event.preventDefault();
      writeStoredOpen(true);
      setView(target);
    };
    window.addEventListener(RAIL_EVENT, onRailEvent);
    window.addEventListener(REQUEST, onDockRequest);
    return () => {
      window.removeEventListener(RAIL_EVENT, onRailEvent);
      window.removeEventListener(REQUEST, onDockRequest);
    };
  }, [threadId]);

  const pinnedThreadId = selectedId?.startsWith("thread:") ? selectedId.slice(7) : null;
  useEffect(() => {
    let cancelled = false;
    setLoadingRoots(true);
    void rpc.call("listRootChoices", { currentThreadId: threadId, pinnedThreadId })
      .then(({ choices: next }) => {
        if (cancelled) return;
        setChoices(next);
        setRootError(null);
        if (selectedId === null) {
          const preferred = next.find((choice) => choice.id === `personal:${projectId}`)
            ?? next.find((choice) => choice.id === `thread:${threadId}`)
            ?? next.find((choice) => choice.projectId !== null && choice.projectId === projectId)
            ?? next[0];
          if (preferred !== undefined) {
            setSelectedId(preferred.id);
            writePinnedRoot(preferred.id);
          }
        }
      })
      .catch((cause) => {
        if (!cancelled) setRootError(cause instanceof Error ? cause.message : String(cause));
      })
      .finally(() => {
        if (!cancelled) setLoadingRoots(false);
      });
    return () => { cancelled = true; };
  }, [rpc, threadId, projectId, pinnedThreadId, selectedId, refreshCount, values?.treeRoot]);

  const chosen = choices.find((choice) => choice.id === selectedId);
  const sizesUnavailable = chosen !== undefined && windowsAbsolute(chosen.workspace.rootPath);
  const railOpen = ready && open;
  const showArtifacts = threadId !== null && hasArtifactsPanel && view === "artifacts";
  useLayoutEffect(() => {
    if (!railOpen || compact) {
      syncRailInset();
      return;
    }
    return acquireRailInset(insetHolderId);
  }, [compact, insetHolderId, railOpen]);

  const toggleFolderSizes = () => {
    const next = !showFolderSizes;
    setShowFolderSizes(next);
    try {
      localStorage.setItem(FOLDER_SIZES_KEY, next ? "1" : "0");
    } catch {
      // The choice still lasts for this window when storage is unavailable.
    }
  };

  const artifactsTitle = (
    <span className="min-w-0 truncate pl-2 text-sm font-medium text-sidebar-foreground">
      Артефакты
    </span>
  );

  const rootControls = <>
    <div className="flex min-w-0 flex-1">
      <RootPicker
        choices={choices}
        selectedId={selectedId}
        onSelect={(id) => {
          setSelectedId(id);
          writePinnedRoot(id);
        }}
      />
    </div>
    <Button type="button" variant="ghost" size="icon" className="size-7 shrink-0 p-0 text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
      aria-label="Refresh folder list"
      onClick={() => setRefreshCount((count) => count + 1)}>
      <Icon name="RotateCcw" className="size-3.5" />
    </Button>
    <Button asChild variant="ghost" size="icon" className="size-7 shrink-0 p-0 text-muted-foreground [&_svg]:size-3.5">
      <button
        type="button"
        aria-label="Размеры папок"
        aria-pressed={showFolderSizes && !sizesUnavailable}
        disabled={sizesUnavailable}
        title={sizesUnavailable ? "На Windows размеры папок недоступны" : showFolderSizes ? "Размеры папок включены" : "Размеры папок выключены"}
        onClick={toggleFolderSizes}
      >
        <Icon name="Ruler" aria-hidden="true" />
      </button>
    </Button>
  </>;

  if (!ready) return null;
  // In BB's framed window the rail is a card on the window backdrop, like the
  // content card beside it, and its toggle joins BB's title-bar buttons.
  const framed = frame !== null && !compact;
  return <>
    <style>{RAIL_MOTION}</style>
    {framed ? (
      <TitleBarFileTreeToggle
        open={railOpen}
        showingArtifacts={railOpen && showArtifacts}
        railWidthPx={railWidthPx}
        frameLip={frame.lip}
      >
        {showArtifacts ? artifactsTitle : rootControls}
      </TitleBarFileTreeToggle>
    ) : null}
    {createPortal(
    <aside
      {...portalScopeProps}
      className="fixed bottom-0 right-0 top-0 z-40 flex-col text-sidebar-foreground"
      style={{
        display: railOpen ? "flex" : "none",
        width: compact ? "100vw" : framed ? `calc(${railWidthPx}px + ${frame.lip})` : `${railWidthPx}px`,
        ...(framed
          ? {
            paddingTop: frame.top,
            paddingRight: frame.lip,
            paddingBottom: frame.lip,
            backgroundColor: "var(--sidebar)",
            backgroundImage: "linear-gradient(var(--surface-recessed), var(--surface-recessed))",
          }
          : {}),
      }}
      aria-label="File tree"
      data-bb-right-rail=""
    >
      {compact ? null : <RailResizeHandle />}
      <div
        className={cn(
          "relative flex min-h-0 flex-1 flex-col bg-sidebar",
          framed ? "overflow-clip rounded-xl border" : "border-l border-sidebar-border",
        )}
        style={framed ? { borderColor: "var(--border-seam)" } : undefined}
      >
        {framed ? null : <div className="flex h-12 shrink-0 items-center gap-0.5 border-b border-sidebar-border pl-1.5 pr-1.5">
          {showArtifacts ? artifactsTitle : rootControls}
          <Button type="button" variant="ghost" size="icon" className="ml-auto size-7 shrink-0 p-0 text-muted-foreground hover:text-foreground [&_svg]:size-3.5"
            aria-label={showArtifacts ? "Скрыть артефакты" : "Hide file tree"} onClick={() => writeStoredOpen(false)}>
            <Icon name="X" className="size-3.5" />
          </Button>
        </div>}
        <div hidden={showArtifacts} className={cn("min-h-0 flex-1 flex-col", !showArtifacts && "flex")}>
          {rootError !== null ? <p className="px-2 py-2 text-[11px] text-destructive">{rootError}</p> : null}
          {loadingRoots && choices.length === 0 ? <p className="px-2 py-2 text-[11px] text-muted-foreground">Loading folders…</p> : null}
          <FileTreePanel
            root={chosen?.workspace ?? null}
            enabled={railOpen && !showArtifacts}
            refreshCount={refreshCount}
            showFolderSizes={showFolderSizes}
          />
        </div>
        <div
          ref={setArtifactsAnchor}
          hidden={!showArtifacts}
          className="min-h-0 flex-1 overflow-hidden"
          data-bb-review-anchor="artifacts"
          data-bb-dock-active={railOpen && showArtifacts ? "1" : "0"}
          data-bb-dock-thread={threadId ?? ""}
          data-bb-dock-project={projectId ?? ""}
          data-bb-dock-epoch={JSON.stringify([railId, threadId, projectId])}
        />
        {threadId && hasArtifactsPanel && <nav aria-label="Правая панель" className="flex shrink-0 gap-1 border-t border-sidebar-border p-1">
          <Button type="button" variant={showArtifacts ? "ghost" : "secondary"} size="sm"
            className="flex-1" aria-pressed={!showArtifacts} onClick={() => requestDock("files")}>Файлы</Button>
          <Button type="button" variant={showArtifacts ? "secondary" : "ghost"} size="sm"
            className="flex-1" aria-pressed={showArtifacts} onClick={() => requestDock("artifacts")}>Артефакты</Button>
        </nav>}
      </div>
    </aside>,
    document.body,
    )}
  </>;
}
