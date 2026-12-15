import { joinTreePath, slashPath, windowsAbsolute } from "./path-syntax";
import { requestReveal } from "./reveal-bus";
import { writeStoredOpen } from "./rail-state";
import {
  CHAT_BATCH, CHAT_CANDIDATE_LIMIT, CHAT_TTL, splitLocation, type ChatConfirmation, type ChatAnswer, type ChatCandidate, type ChatTarget,
} from "../chat-search-contract";
import { showChatSearch } from "./chat-search-dialog";

const BUTTON_ATTR = "data-file-tree-reveal";
const PATH_ATTR = "fileTreeRevealPath";
/** Marks a chat link this module answers instead of bb. */
const FIXED_ATTR = "data-file-tree-fixed";

// The app chrome uses the same inline elements as rendered Markdown. Restrict
// mutation to a message container so a workspace folder named "Settings" can
// never decorate BB's sidebar settings control.
// BB marks the rendered body of a conversation message with this CSS class.
// Keep the scanner scoped to that subtree: sidebar/footer controls can contain
// ordinary text or a `file:` link as well, but must never receive a reveal button.
const CHAT_MESSAGE_SELECTOR = ".group\\/message";

/** The closest pane containing this header's transcript owns its buttons. */
export function chatScopeFromHeader(marker: Element): Document | Element {
  for (let parent = marker.parentElement; parent !== null; parent = parent.parentElement) {
    if (parent.querySelector("[data-thread-window]") !== null) return parent;
  }
  return marker.ownerDocument;
}

/**
 * A loose shape filter — anything that could plausibly name a file. Unicode
 * classes rather than `\w`, which is ASCII-only and dropped Cyrillic paths.
 * The server decides what actually exists; this only keeps obvious prose out
 * of the batch.
 */
const CANDIDATE_RE =
  /^[~.]?\/?[\p{L}\p{N}_.\-*[\]()][\p{L}\p{N}_.\-*[\]() /]*$/u;

/**
 * A bare token like `rules` or `packs` is a folder name as often as it is a
 * word, and only the filesystem can tell. Anything without whitespace is
 * cheap enough to ask about; prose with spaces is not worth the round trip.
 */
const BARE_NAME_RE = /^[\p{L}\p{N}_.\-]{3,}$/u;

const ICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 10V7a2 2 0 0 0-2-2h-6l-2-2H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h5"/><path d="M14 15h8"/><path d="m18 11 4 4-4 4"/></svg>';

/** The element's own text, excluding any button this module added. */
function textOf(code: Element): string {
  let text = "";
  for (const node of Array.from(code.childNodes)) {
    if (node.nodeType === Node.ELEMENT_NODE) {
      if ((node as Element).hasAttribute(BUTTON_ATTR)) continue;
      text += node.textContent ?? "";
      continue;
    }
    text += node.textContent ?? "";
  }
  return text.trim();
}

function candidateOf(code: Element): string | null {
  const text = textOf(code);
  if (text.length < 3 || text.length > 512) return null;
  const file = splitLocation(text).file;
  const slash = slashPath(file, true);
  if (windowsAbsolute(file)) return /[<>:"|?\r\n]/u.test(slash.slice(2)) ? null : text;
  if (file.includes("\\")) return CANDIDATE_RE.test(slash) ? text : null;
  return (file.includes("/") ? CANDIDATE_RE : BARE_NAME_RE).test(file) ? text : null;
}

function makeButton(path: string): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.setAttribute(BUTTON_ATTR, "");
  button.dataset[PATH_ATTR] = path;
  button.setAttribute("data-clipboard-ignore", "");
  button.title = `Показать в дереве файлов: ${path}`;
  button.setAttribute("aria-label", `Показать в дереве файлов: ${path}`);
  button.innerHTML = ICON_SVG;
  button.style.cssText = [
    "display:inline-flex",
    "align-items:center",
    "justify-content:center",
    "vertical-align:text-bottom",
    "margin-left:4px",
    "padding:0",
    "border:0",
    "background:transparent",
    "color:currentColor",
    "opacity:0.55",
    "cursor:pointer",
    "line-height:1",
  ].join(";");
  return button;
}

/** BB preview links expose their file target as an absolute or file: href. */
export function filePathFromHref(href: string): string | null {
  // Protocol-relative web links belong to BB/the browser. UNC file links use file://.
  if (!/^file:/iu.test(href) && (!href.startsWith("/") || href.startsWith("//"))) return null;
  try {
    // A literal backslash in a POSIX link is data; WHATWG treats it as a slash.
    const url = new URL(/^file:/iu.test(href) ? href : href.replaceAll("\\", "%5C"), "file:///");
    if (url.protocol !== "file:" || /%2f/iu.test(url.pathname)) return null;
    const pathname = decodeURIComponent(url.pathname);
    if (pathname.includes("\0")) return null;
    const drive = /^file:/iu.test(href) && /^\/[a-z]:\//iu.test(pathname);
    if (url.host || drive) {
      if (/%5c/iu.test(url.pathname)) return null;
      const host = /^file:\/\/([^/\\?#]+)/iu.exec(href)?.[1] ?? url.host;
      const target = url.host ? `\\\\${host}${pathname.replaceAll("/", "\\")}` : pathname.slice(1);
      return windowsAbsolute(target) ? target : null;
    }
    return pathname;
  } catch {
    return null;
  }
}

function anchorTargetPath(anchor: HTMLAnchorElement): string | null {
  return filePathFromHref(anchor.getAttribute("href") ?? "");
}


export interface ChatPathTransport {
  check(requestId: string, candidates: ChatCandidate[]): Promise<ChatAnswer[]>;
  more(requestId: string, candidate: ChatCandidate, scope: string, cursor?: string): Promise<ChatAnswer>;
  confirm(requestId: string, target: ChatTarget): Promise<ChatConfirmation>;
  release(requestId: string): void;
}
export interface ChatPathChange { rootPath: string; hostId: string; relativePaths: string[]; exact?: boolean }
const keyOf = ({ text, href, hrefLocation }: ChatCandidate) => JSON.stringify([text, href, hrefLocation]);
type Entry = { candidate: ChatCandidate; answer: ChatAnswer; expires: number };
const panels = new Map<string, Map<string, Entry>>();
const MAX_PANELS = 12;
const BATCHES = 3;

function directCandidate(element: Element): ChatCandidate | null {
  if (element instanceof HTMLAnchorElement) {
    const href = anchorTargetPath(element);
    const text = textOf(element);
    if (href === null || text.length > 512 || href.length > 4096) return null;
    // BB semantic targets use their own scheme. Let the host retain their
    // workspace / thread-storage base, host and location.
    let location = "";
    try {
      const hash = new URL(element.getAttribute("href")!, "file:///").hash;
      if (/^#L[1-9]\d*(?:-L?[1-9]\d*)?$/u.test(hash)) location = hash;
    } catch { /* an invalid URL was already rejected by anchorTargetPath */ }
    return { text: text || href, href, hrefLocation: splitLocation(location).location };
  }
  if (element.closest("a")) return null;
  const text = candidateOf(element);
  return text === null ? null : { text };
}

function candidatesIn(scope: Document | Element, limit: number) {
  const result: [Element, ChatCandidate][] = [];
  const messages = scope.querySelectorAll(CHAT_MESSAGE_SELECTOR);
  const maxVisited = limit * 12;
  let visited = 0;
  for (let n = messages.length - 1; n >= 0 && visited < maxVisited && result.length < limit; n--) {
    const walker = document.createTreeWalker(messages[n]!, 1 /* NodeFilter.SHOW_ELEMENT */);
    for (let element = walker.nextNode() as Element | null;
      element && ++visited <= maxVisited && result.length < limit;
      element = walker.nextNode() as Element | null) {
      if (element.tagName !== "CODE" && element.tagName !== "A") continue;
      const candidate = directCandidate(element);
      if (candidate) result.push([element, candidate]);
    }
  }
  return result;
}

function relevant(candidate: ChatCandidate, record: ChatAnswer | undefined, change: ChatPathChange): boolean {
  const windows = windowsAbsolute(change.rootPath);
  const comparison = (value: string) => windows ? slashPath(value, true).toLowerCase() : value;
  const names = (value: string) => slashPath(value, windows).normalize("NFD").toLowerCase().split("/").filter(Boolean);
  const within = (parent: string, child: string) => {
    const base = comparison(parent).replace(/\/+$/u, "");
    const target = comparison(child).replace(/\/+$/u, "");
    return target === base || target.startsWith(base + "/");
  };
  const href = candidate.hrefLocation === undefined ? splitLocation(candidate.href ?? "").file : candidate.href ?? "";
  const candidateNames = [...names(splitLocation(candidate.text).file), ...names(href)];
  const roots = [...(record?.scopes ?? []), ...(record?.targets ?? [])];
  const applies = roots.some((root) => root.hostId === change.hostId &&
    (within(change.rootPath, root.rootPath) || within(root.rootPath, change.rootPath)));
  if (change.exact === false || change.relativePaths.length === 0 || change.relativePaths.includes("")) return applies || roots.length === 0;
  for (const changed of change.relativePaths) {
    const absolute = joinTreePath(change.rootPath, changed);
    if (record?.targets.some((t) => t.hostId === change.hostId && within(absolute, joinTreePath(t.rootPath, t.relativePath)))) return true;
    const filename = names(changed).at(-1);
    if (filename && candidateNames.includes(filename) &&
        (roots.length === 0 || applies || within(change.rootPath, href))) return true;
  }
  return false;
}

export function mountChatPathButtons(
  signal: AbortSignal,
  context: string,
  transport: ChatPathTransport,
  open: (target: ChatTarget) => void,
  failed: (status: Exclude<ChatConfirmation, "found">) => void,
  scope: Document | Element = document,
  threadId = context,
) {
  let cache = panels.get(context);
  if (!cache) {
    if (panels.size >= MAX_PANELS) panels.delete(panels.keys().next().value!);
    panels.set(context, cache = new Map());
  }
  const stored = cache;
  const displayed = new Map<Element, { button: HTMLButtonElement; key: string; repair: boolean }>();
  const local = new Map<string, Entry>();
  const requested = new Map<string, ChatCandidate>();
  const active = new Set<string>();
  let batches = 0;
  let windowEnd = 0;
  let busyRetries = 0;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let checking = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let navigation = 0;
  let dialog: { candidate: ChatCandidate; close: () => void } | undefined;
  let confirming: { candidate: ChatCandidate; controller: AbortController } | undefined;

  async function call<T>(send: (requestId: string) => Promise<T>, lifetime?: AbortSignal): Promise<T | undefined> {
    if (signal.aborted || lifetime?.aborted) return undefined;
    const request = crypto.randomUUID();
    const cancel = () => { if (active.delete(request)) transport.release(request); };
    active.add(request);
    lifetime?.addEventListener("abort", cancel, { once: true });
    try {
      const result = await send(request);
      return !signal.aborted && !lifetime?.aborted ? result : undefined;
    } finally {
      lifetime?.removeEventListener("abort", cancel);
      active.delete(request);
    }
  }

  function clear(element: Element) {
    const decoration = displayed.get(element);
    if (!decoration) return;
    decoration.button.remove();
    if (decoration.repair) element.removeAttribute(FIXED_ATTR);
    displayed.delete(element);
  }

  function entry(key: string) {
    return stored.get(key) ?? local.get(key);
  }

  function decorate(element: Element, candidate: ChatCandidate, current: ChatAnswer) {
    const key = keyOf(candidate);
    const label = current.targets.length === 1 && ["found", "native"].includes(current.status)
      ? undefined : `Найти в дереве файлов: ${candidate.text}`;
    const repair = candidate.href !== undefined && current.status === "found" && current.targets.length === 1 &&
      (current.repair === true || current.targets[0]!.isDirectory);
    const before = displayed.get(element);
    if (before?.key === key && before.repair === repair && before.button.isConnected &&
        (label === undefined ? before.button.getAttribute("data-search") === null : before.button.title === label)) return;
    clear(element);
    const button = makeButton(current.targets.length === 1
      ? joinTreePath(current.targets[0].rootPath, current.targets[0].relativePath)
      : candidate.text);
    if (label !== undefined) {
      button.title = label;
      button.setAttribute("aria-label", label);
      button.setAttribute("data-search", "");
    }
    if (repair) element.setAttribute(FIXED_ATTR, "");
    displayed.set(element, { button, key, repair });
    element.appendChild(button);
  }

  function queue() {
    if (signal.aborted || timer !== undefined) return;
    timer = setTimeout(sweep, 160);
  }

  // Unresolved identifiers in code are usually prose. Exact known files
  // (including Dockerfile and README) always get their normal action.
  function describable(candidate: ChatCandidate) {
    return Boolean(candidate.href || /[.\\/-]/u.test(candidate.text) || /^[A-Z][A-Z0-9_]*(?:file)?$/u.test(candidate.text));
  }

  function scheduleWindow(at: number) {
    if (retryTimer !== undefined || signal.aborted) return;
    retryTimer = setTimeout(() => { retryTimer = undefined; queue(); }, Math.max(0, at - Date.now()));
  }

  function sweep() {
    timer = undefined;
    if (signal.aborted || checking) return;
    const visible = candidatesIn(scope, CHAT_CANDIDATE_LIMIT);
    const retained = new Set<Element>();
    const unasked = new Map<string, ChatCandidate>();
    const now = Date.now();
    if (now >= windowEnd) { batches = 0; busyRetries = 0; }
    for (const [element, candidate] of visible) {
      const key = keyOf(candidate);
      let record = entry(key);
      if (record && record.expires <= now && record.answer.targets.length === 0) {
        stored.delete(key);
        local.delete(key);
        record = undefined;
      }
      if (record) {
        if (record.answer.status !== "missing" && (record.answer.targets.length > 0 || describable(candidate))) {
          decorate(element, candidate, record.answer);
          retained.add(element);
        }
        continue;
      }
      if (requested.has(key)) continue;
      if (batches < BATCHES && busyRetries < 3) unasked.set(key, candidate);
      else {
        if (describable(candidate)) {
          decorate(element, candidate, { status: "deferred", targets: [] });
          retained.add(element);
        }
        if (batches >= BATCHES) scheduleWindow(windowEnd);
      }
    }
    for (const element of displayed.keys()) if (!retained.has(element)) clear(element);
    if (checking || unasked.size === 0 || batches >= BATCHES) return;
    const batch = [...unasked].slice(0, CHAT_BATCH);
    for (const [key, candidate] of batch) requested.set(key, candidate);
    checking = true;
    if (now >= windowEnd) windowEnd = now + CHAT_TTL + 350;
    batches++;
    void call((id) => transport.check(id, batch.map(([, candidate]) => candidate))).then((results) => {
      if (!results) return;
      if (results.every((result) => result.status === "busy")) {
        batches--;
        if (++busyRetries < 3) scheduleWindow(Date.now() + busyRetries * 300);
        return;
      }
      batch.forEach(([key, candidate], n) => {
        if (!requested.has(key)) return;
        const result = results[n] ?? { status: "error", targets: [] };
        const record = { candidate, answer: result, expires: Date.now() + CHAT_TTL };
        const out = ["found", "native", "missing"].includes(result.status) ? stored : local;
        if (out.size >= CHAT_CANDIDATE_LIMIT) out.delete(out.keys().next().value!);
        out.set(key, record);
      });
    }).catch(() => {
      if (signal.aborted) return;
      for (const [key, candidate] of batch) if (requested.has(key)) {
        local.set(key, { candidate, answer: { status: "error", targets: [] }, expires: Date.now() + CHAT_TTL });
      }
    }).finally(() => {
      for (const [key] of batch) requested.delete(key);
      checking = false;
      if (retryTimer === undefined) queue();
    });
  }

  function refresh(change?: ChatPathChange) {
    if (signal.aborted) return;
    if (dialog && (!change || relevant(dialog.candidate, entry(keyOf(dialog.candidate))?.answer, change))) dialog.close();
    if (confirming && (!change || relevant(confirming.candidate, entry(keyOf(confirming.candidate))?.answer, change))) {
      confirming.controller.abort();
    }
    for (const records of [stored, local]) for (const [key, record] of records) {
      if (!change || relevant(record.candidate, record.answer, change)) records.delete(key);
    }
    for (const [key, candidate] of requested) {
      if (!change || relevant(candidate, undefined, change)) requested.delete(key);
    }
    for (const [element, decoration] of displayed) if (!entry(decoration.key)) clear(element);
    queue();
  }

  async function chooseTarget(element: Element, candidate: ChatCandidate, target: ChatTarget, preview: boolean) {
    const intent = ++navigation;
    confirming?.controller.abort();
    const controller = new AbortController();
    confirming = { candidate, controller };
    try {
      const allowed = await call((id) => transport.confirm(id, target), controller.signal);
      const current = directCandidate(element);
      if (intent !== navigation || allowed === undefined || !element.isConnected || !current || keyOf(current) !== keyOf(candidate)) return;
      if (allowed !== "found") {
        if (allowed === "missing" || allowed === "expired") {
          const key = keyOf(candidate);
          stored.delete(key);
          local.set(key, { candidate, answer: { status: "missing", targets: [] }, expires: Date.now() + CHAT_TTL });
          clear(element);
        }
        failed(allowed);
        return;
      }
      if (preview && !target.isDirectory) { open(target); return; }
      writeStoredOpen(true);
      requestReveal(joinTreePath(target.rootPath, target.relativePath), threadId, {
        ok: true,
        relativePath: target.relativePath,
        isDirectory: target.isDirectory,
        root: { rootId: target.rootId, hostId: target.hostId, rootPath: target.rootPath, rootName: target.label },
      });
    } catch { if (!signal.aborted && !controller.signal.aborted) failed("error"); }
    finally { if (confirming?.controller === controller) confirming = undefined; }
  }

  function onEarly(event: Event) {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest(`button[${BUTTON_ATTR}]`);
    const element = button?.parentElement ?? event.target.closest(`a[${FIXED_ATTR}]`);
    if (!element) return;
    const decoration = displayed.get(element);
    const candidate = directCandidate(element);
    if (!decoration || !candidate || keyOf(candidate) !== decoration.key ||
        (button ? button !== decoration.button : !decoration.repair)) return;
    const record = entry(decoration.key);
    const current: ChatAnswer = record?.answer ?? { status: "deferred", targets: [] };
    if (!button && !decoration.repair) return;
    event.stopImmediatePropagation();
    if (event.type !== "click" && event.type !== "auxclick") return;
    event.preventDefault();
    if (current.targets.length === 1 && ["found", "native"].includes(current.status)) {
      void chooseTarget(element, candidate, current.targets[0]!, !button);
      return;
    }
    dialog?.close();
    const lifetime = new AbortController();
    const close = showChatSearch(decoration.button, candidate, current,
      (root, cursor) => call((id) => transport.more(id, candidate, root, cursor), lifetime.signal),
      (chosen) => { void chooseTarget(element, candidate, chosen, candidate.href !== undefined || chosen.location !== null); },
      () => { lifetime.abort(); if (dialog?.close === close) dialog = undefined; });
    dialog = { candidate, close };
  }

  for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click", "auxclick"]) {
    window.addEventListener(type, onEarly, { capture: true, signal });
  }

  const observer = new MutationObserver((records) => {
    const relevant = records.some((record) => {
      const element = record.target instanceof Element ? record.target : record.target.parentElement;
      if (element?.closest(CHAT_MESSAGE_SELECTOR) && !element.closest(`button[${BUTTON_ATTR}]`)) {
        return record.type !== "childList" ||
          [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)].some((node) =>
            !(node instanceof Element && node.hasAttribute(BUTTON_ATTR)));
      }
      return Array.from(record.addedNodes).some((node) => node instanceof Element &&
        (node.matches(CHAT_MESSAGE_SELECTOR) || node.querySelector(CHAT_MESSAGE_SELECTOR)));
    });
    if (relevant) queue();
  });
  observer.observe(scope.nodeType === Node.DOCUMENT_NODE ? (scope as Document).body : scope, {
    childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["href"],
  });
  signal.addEventListener("abort", () => {
    observer.disconnect();
    if (timer !== undefined) clearTimeout(timer);
    if (retryTimer !== undefined) clearTimeout(retryTimer);
    dialog?.close();
    for (const id of active) transport.release(id);
    for (const element of displayed.keys()) clear(element);
    active.clear();
  }, { once: true });

  queue();
  return { refresh };
}
