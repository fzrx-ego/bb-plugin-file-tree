import { joinTreePath } from "@/lib/path-syntax";
import { useEffect, useRef, useState } from "react";
import { useBbContext, useBbNavigate, useRealtime, useRpc, useSettings } from "@get-bb/plugin-sdk/app";
import { z } from "zod";
import { chatScopeFromHeader, mountChatPathButtons } from "@/lib/chat-path-buttons";
import { registerSurfaceNavigation } from "@/lib/surface-navigation";
import type { chatContract } from "../chat-search-contract";
import { openFileTarget, previewFailureMessage } from "@/lib/open-preview";
import { toast } from "sonner";

const chatChange = z.object({ hostId: z.string(), rootPath: z.string(), relativePaths: z.array(z.string()).max(256), exact: z.boolean().optional() });

export function ChatPathBridge({ threadId }: { threadId: string }) {
  const mountPoint = useRef<HTMLSpanElement>(null);
  const rpc = useRpc<typeof chatContract>();
  const navigate = useBbNavigate();
  const { projectId } = useBbContext();
  const { values } = useSettings();
  const settingsKey = JSON.stringify([threadId, projectId, values?.searchRoots, values?.treeRoot, values?.showSkipped]);
  const [identity, setIdentity] = useState<{ key: string; value: string } | null>(null);
  const context = identity?.key === settingsKey ? identity.value : null;

  const runtime = useRef({ rpc, navigate });
  runtime.current = { rpc, navigate };
  const bridge = useRef<ReturnType<typeof mountChatPathButtons> | null>(null);
  useRealtime("chatPathsChanged", (payload) => {
    const parsed = chatChange.safeParse(payload);
    if (parsed.success) bridge.current?.refresh(parsed.data);
  });
  useRealtime("chatPathSettingsChanged", () => {
    bridge.current?.refresh();
    setIdentity(null);
    void runtime.current.rpc.call("chatPathContext", { threadId }).then((value) => {
      if (value) setIdentity({ key: settingsKey, value });
    }).catch(() => undefined);
  });
  useRealtime("chatPathContextChanged", (payload) => {
    const event = z.object({ threadId: z.string(), context: z.string() }).safeParse(payload);
    if (event.success && event.data.threadId === threadId && event.data.context !== context) {
      bridge.current?.refresh();
      setIdentity({ key: settingsKey, value: event.data.context });
    }
  });

  useEffect(() => {
    let active = true;
    let pending = false;
    let last = -Infinity;
    const refresh = () => {
      if (!active || pending || Date.now() - last < 5000) return;
      last = Date.now();
      pending = true;
      void runtime.current.rpc.call("chatPathContext", { threadId }).then((value) => {
        if (active && value) setIdentity({ key: settingsKey, value });
      }).catch(() => undefined).finally(() => { pending = false; });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => { active = false; window.removeEventListener("focus", refresh); };
  }, [threadId, settingsKey]);

  useEffect(() => registerSurfaceNavigation(threadId, navigate), [navigate, threadId]);

  useEffect(() => {
    const marker = mountPoint.current;
    if (marker === null || !context) return;
    const controller = new AbortController();
    const clientId = crypto.randomUUID();
    const request = (requestId: string) => ({ threadId, clientId, requestId });
    bridge.current = mountChatPathButtons(
      controller.signal,
      context,
      {
        check: async (id, candidates) => {
          const { answers } = await runtime.current.rpc.call("checkChatPaths", { ...request(id), candidates });
          const activeIdentity = answers.find((answer) => answer.context)?.context;
          if (activeIdentity && activeIdentity !== context) {
            if (!controller.signal.aborted) setIdentity({ key: settingsKey, value: activeIdentity });
            return [];
          }
          return answers;
        },
        more: (id, candidate, scope, cursor) => runtime.current.rpc.call("continueChatPath", { ...request(id), candidate, scope, ...(cursor ? { cursor } : {}) }),
        confirm: (id, target) => runtime.current.rpc.call("confirmChatTarget", { ...request(id), target }),
        release: (id) => { void runtime.current.rpc.call("releaseChatPaths", request(id)).catch(() => undefined); },
      },
      (file) => {
        const navigation = runtime.current.navigate;
        const opened = openFileTarget(navigation, {
          target: { kind: "host", hostId: file.hostId, path: joinTreePath(file.rootPath, file.relativePath) },
          location: file.location,
        });
        if (!opened) toast.error(previewFailureMessage(navigation, threadId));
      },
      (status) => {
        if (status === "busy") toast.info("Сейчас идёт другой поиск. Нажмите ещё раз чуть позже.");
        else toast.error(status === "expired" ? "Цель устарела. Выберите файл заново." : "Файл недоступен.");
      },
      chatScopeFromHeader(marker),
      threadId,
    );
    return () => {
      bridge.current = null;
      controller.abort();
    };
  }, [threadId, context, settingsKey]);

  return <span ref={mountPoint} hidden data-file-tree-chat-bridge={threadId} />;
}
