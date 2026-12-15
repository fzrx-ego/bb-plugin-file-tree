import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { homeRelative, slashPath, windowsAbsolute } from "../lib/path-syntax";
import type { WorkspaceResult } from "../contract";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { CHAT_BATCH, CHAT_TARGETS, CHAT_TTL, splitLocation, type ChatAnswer, type ChatConfirmation, type ChatCandidate, type ChatLocation, type ChatTarget, type HostChatInput, type HostChatOutput } from "../chat-search-contract";
import { canonicalRelative, configuredPath, inside, isAbsolute, relativeInput, resolveUnderRoot, rootName, rootRules } from "./paths";
import { registerRoot, resolveRoot } from "./roots";
import { workspaceForThread } from "./workspace";
import { createChatIndex, foldName, rootKey, type ChatRoot } from "./chat-index";
import { readyNameMatches, readyDirSnap, invalidateNameIndex } from "./name-index";

export const CHAT_BUDGET = {
  automatic: { calls: 20, roots: 10, pages: 5, variants: 12 },
  manual: { calls: 24, roots: 1, pages: 12, variants: 12 },
  timeoutMs: 900,
  sessions: 24,
  catalogRoots: 64,
  metadata: 24,
} as const;

type HostCall = (hostId: string, input: HostChatInput, signal: AbortSignal) => Promise<HostChatOutput>;
type Request = { threadId: string; clientId: string; requestId: string };
type Failure = "busy" | "deferred" | "unavailable" | "error" | "expired";
type ProjectPosition = { project: number; source: number; folder?: number };
type Projects = Awaited<ReturnType<BbPluginApi["sdk"]["projects"]["list"]>>;
type Inventory = { roots: ChatRoot[]; local: string | null; partial: boolean; error: boolean; projectList: Projects; configured: ChatRoot[]; next?: ProjectPosition };
type ScopeState = { expires: number; metadata: number; inventory?: Inventory; extra?: ChatRoot[]; used: BudgetLimits; autoSeen: Set<string> };
type BudgetLimits = { -readonly [K in keyof typeof CHAT_BUDGET.automatic]: number };
type Cursor = { threadId: string; candidate: string; scope: string; expires: number; scan?: object; context: string; checked: Set<string>; targets: ChatTarget[] };
type Job = {
  controller: AbortController;
  clients: Set<string>;
  threadId: string;
  candidates: ChatCandidate[];
  confirming?: ChatTarget;
  dependencies: Map<string, ChatRoot>;
  promise: Promise<ChatAnswer[]>;
};
const failureOrder: Failure[] = ["busy", "deferred", "expired", "error", "unavailable"];
function workspaceIdentity(result: WorkspaceResult, threadId: string, settingsGeneration: number) {
  return JSON.stringify(result.ok
    ? [threadId, settingsGeneration, result.workspace.environmentId, result.workspace.hostId, result.workspace.rootId]
    : [threadId, settingsGeneration, result.reason]);
}

const candidateKey = ({ text, href, hrefLocation }: ChatCandidate) => JSON.stringify([text, href, hrefLocation]);
const scopeId = (root: ChatRoot) => createHash("sha256").update(rootKey(root)).digest("base64url");
const requestKey = (r: Request) => JSON.stringify([r.threadId, r.clientId, r.requestId]);

function answer(status: ChatAnswer["status"], targets: ChatTarget[] = []): ChatAnswer {
  return { status, targets };
}


function spellings(root: ChatRoot, file: string): string[] {
  const normalized = relativeInput(root.rootPath, file);
  if (normalized === null) return [];
  const rules = rootRules(root.rootPath);
  if (normalized === "" || isAbsolute(file, rules)) return [normalized];
  const prefix = rules.basename(root.rootPath);
  if (normalized === prefix) return ["", normalized];
  return normalized.startsWith(`${prefix}/`) ? [normalized.slice(prefix.length + 1), normalized] : [normalized];
}

function target(root: ChatRoot, relativePath: string, isDirectory: boolean, location: ChatLocation): ChatTarget {
  return { ...root, rootId: registerRoot(root.hostId, root.rootPath), relativePath, isDirectory, location };
}

function samePath(root: string, a: string, b: string) {
  const rules = rootRules(root);
  return isAbsolute(a, rules) && isAbsolute(b, rules) && rules.relative(a, b) === "";
}

function addTarget(targets: ChatTarget[], found: ChatTarget) {
  const absolute = resolveUnderRoot(found.rootPath, found.relativePath);
  const duplicate = targets.findIndex((other) => other.hostId === found.hostId && samePath(other.rootPath, resolveUnderRoot(other.rootPath, other.relativePath), absolute));
  if (duplicate !== -1) {
    if (found.rootPath.length > targets[duplicate]!.rootPath.length) targets[duplicate] = found;
    return;
  }
  if (targets.length < CHAT_TARGETS) targets.push(found);
}

function unavailable(error: unknown): boolean {
  return error instanceof Error && /host.*(?:offline|disconnect|unavailable|not connected|not reachable|not found)|ECONN(?:RESET|REFUSED)|ENOTCONN/iu.test(error.message);
}

export function createChatSearch(bb: BbPluginApi, readRoots: () => Promise<string>, call: HostCall, notifyContext?: (threadId: string, context: string) => void) {
  const index = createChatIndex();
  const sessions = new Map<string, ScopeState>();
  const cursors = new Map<string, Cursor>();
  const projectCursors = new Map<string, { threadId: string; context: string; expires: number; next: ProjectPosition }>();
  const jobs = new Map<string, Job>();
  const releases = new Map<string, number>();
  const identities = new Map<string, string>();
  let tail: Promise<unknown> = Promise.resolve();
  let enqueued = 0;
  let settingsGeneration = 0;
  function observed(threadId: string, identity: string) {
    if (identities.get(threadId) === identity) return;
    if (identities.size >= CHAT_BUDGET.sessions * 2) identities.delete(identities.keys().next().value!);
    identities.set(threadId, identity);
    notifyContext?.(threadId, identity);
  }

  function session(threadId: string): ScopeState {
    const prior = sessions.get(threadId);
    if (prior && prior.expires > Date.now()) return prior;
    const next: ScopeState = { expires: Date.now() + CHAT_TTL, metadata: CHAT_BUDGET.metadata, used: { ...CHAT_BUDGET.automatic }, autoSeen: new Set() };
    sessions.delete(threadId);
    if (sessions.size >= CHAT_BUDGET.sessions) sessions.delete(sessions.keys().next().value!);
    sessions.set(threadId, next);
    return next;
  }

  function release(request: Request) {
    const key = requestKey(request);
    releases.set(key, Date.now() + CHAT_TTL);
    if (releases.size > 256) releases.delete(releases.keys().next().value!);
    for (const job of jobs.values()) {
      if (job.clients.delete(key) && job.clients.size === 0) job.controller.abort();
    }
    return { ok: true as const };
  }

  async function run(request: Request, candidates: ChatCandidate[], selection?: { scope: string; cursor?: string }, confirm?: ChatTarget) {
    const member = requestKey(request);
    const key = JSON.stringify([request.threadId, settingsGeneration, candidates, selection, confirm]);
    const fallback = (status: Failure) => candidates.map(() => answer(status));
    if ((releases.get(member) ?? 0) > Date.now()) return fallback("expired");
    const shared = jobs.get(key);
    if (shared && !shared.controller.signal.aborted) {
      shared.clients.add(member);
      const result = await shared.promise;
      return shared.clients.has(member) ? result : fallback("expired");
    }
    // FIFO keeps different panels moving while permitting one host operation
    // at a time. Queued jobs may be shared and cancelled before admission.
    if (enqueued >= 8) return fallback("busy");
    const controller = new AbortController();
    let signal: AbortSignal;
    let timeout: AbortSignal;
    let current: ScopeState;
    let limits: BudgetLimits;
    let metadata = CHAT_BUDGET.metadata as number;
    const indexed = new Set<string>();
    const checks = new Map<string, Promise<HostChatOutput | Failure>>();
    const before = tail;
    enqueued++;
    const job: Job = {
      controller, clients: new Set([member]), threadId: request.threadId, candidates,
      confirming: confirm, dependencies: new Map(),
      promise: before.then(() => {
        controller.signal.throwIfAborted();
        timeout = AbortSignal.timeout(CHAT_BUDGET.timeoutMs);
        signal = AbortSignal.any([controller.signal, timeout]);
        return execute();
      }).catch(() => fallback(controller.signal.aborted ? "expired" : timeout?.aborted ? "deferred" : "error"))
        .finally(() => { enqueued--; if (jobs.get(key) === job) jobs.delete(key); }),
    };
    jobs.set(key, job);
    tail = job.promise;
    return job.promise.then((result) => job.clients.has(member) ? result : fallback("expired"));

    function reserveMetadata(amount = 1) {
      if (metadata < amount) return false;
      metadata -= amount;
      if (current && !selection && !confirm) current.metadata = metadata;
      return true;
    }

    function take(kind: keyof BudgetLimits) {
      signal.throwIfAborted();
      if (limits[kind] <= 0) return false;
      limits[kind]--;
      return true;
    }

    async function host(root: ChatRoot, input: HostChatInput): Promise<HostChatOutput | Failure> {
      signal.throwIfAborted();
      const hash = JSON.stringify([root.hostId, input]);
      const existing = input.kind === "directory" && input.cursor ? undefined : checks.get(hash);
      if (existing) return existing;
      if (limits.calls <= 0 || (input.kind === "stat" && !take("variants")) ||
          (input.kind === "directory" && !take("pages")) || !take("calls")) return "deferred";
      job.dependencies.set(rootKey(root), root);
      const pending = call(root.hostId, input, signal).catch((error: unknown): Failure => {
        controller.signal.throwIfAborted();
        if (timeout.aborted) return "deferred";
        return unavailable(error) ? "unavailable" : "error";
      });
      if (input.kind !== "directory" || !input.cursor) checks.set(hash, pending);
      const result = await pending;
      controller.signal.throwIfAborted();
      return timeout.aborted ? "deferred" : result;
    }

    async function verify(root: ChatRoot, relative: string, location: ChatLocation): Promise<ChatTarget | null | Failure> {
      try { relative = canonicalRelative(relative, rootRules(root.rootPath)); }
      catch { return null; }
      const response = await host(root, { kind: "stat", rootPath: root.rootPath, relativePath: relative });
      if (typeof response === "string") return response;
      if (response.kind !== "stat") return response.kind === "expired" ? "expired" : "error";
      return response.isDirectory === null ? null : target(root, relative, response.isDirectory, location);
    }

    async function execute(): Promise<ChatAnswer[]> {
      if (confirm) {
        limits = { ...CHAT_BUDGET.manual };
        const resolved = await workspaceForThread(bb, request.threadId, undefined, signal);
        signal.throwIfAborted();
        const identity = workspaceIdentity(resolved, request.threadId, settingsGeneration);
        observed(request.threadId, identity);
        if (confirm.context !== identity) return [answer("expired")];
        const record = resolveRoot(confirm.rootId);
        if (!record || record.hostId !== confirm.hostId || record.rootPath !== confirm.rootPath) return [answer("expired")];
        const found = await verify({ ...record, label: confirm.label }, confirm.relativePath, confirm.location);
        const latest = await workspaceForThread(bb, request.threadId, undefined, signal);
        const latestIdentity = workspaceIdentity(latest, request.threadId, settingsGeneration);
        observed(request.threadId, latestIdentity);
        if (latestIdentity !== identity) return [answer("expired")];
        if (found && typeof found === "object") return [answer(found.isDirectory === confirm.isDirectory ? "found" : "missing")];
        return [answer(found ?? "missing")];
      }

      // Resolve the workspace for this batch, including after an environment
      // has been assigned to a thread that already had a mounted panel.
      const workspace = await workspaceForThread(bb, request.threadId, undefined, signal);
      signal.throwIfAborted();
      const identity = workspaceIdentity(workspace, request.threadId, settingsGeneration);
      observed(request.threadId, identity);
      current = session(identity);
      limits = selection ? { ...CHAT_BUDGET.manual } : current.used;
      metadata = selection ? CHAT_BUDGET.metadata : current.metadata;
      // Charge the preflight and reserve final context validation before file IO.
      if (!reserveMetadata(4)) return fallback("deferred");
      const here: ChatRoot | null = workspace.ok ? {
        ...workspace.workspace, label: workspace.workspace.rootName,
      } : null;
      let inventory: Inventory | undefined;
      const storage = new Map<string, ChatRoot | null>();

      function projectsPage(projects: Projects, start: ProjectPosition, roots: Map<string, ChatRoot>): ProjectPosition | undefined {
        let examined = 0;
        for (let project = start.project; project < projects.length; project++) {
          if (++examined > 256) return { project, source: 0 };
          const candidate = projects[project]!;
          for (let source = project === start.project ? start.source : 0; source < candidate.sources.length; source++) {
            if (++examined > 256 || roots.size >= CHAT_BUDGET.catalogRoots - 1) return { project, source };
            const { hostId, path: rootPath } = candidate.sources[source]!;
            if (!isAbsolute(rootPath) || rootPath.length > 4096) continue;
            const root = { hostId, rootPath, label: candidate.name };
            roots.set(rootKey(root), root);
          }
        }
        return undefined;
      }

      function saveProjectCursor(next: ProjectPosition | undefined): string | undefined {
        if (!next) return undefined;
        if (projectCursors.size >= 64) projectCursors.delete(projectCursors.keys().next().value!);
        const id = randomUUID();
        projectCursors.set(id, { threadId: request.threadId, context: identity, expires: Date.now() + CHAT_TTL, next });
        return id;
      }

      async function getInventory(): Promise<Inventory> {
        if (inventory) return inventory;
        const known = current.inventory;
        if (known) return inventory = {
          ...known, roots: here ? [here, ...known.roots.filter((root) => rootKey(root) !== rootKey(here))] : known.roots,
        };
        const roots = new Map<string, ChatRoot>();
        let error = false;
        const configured: ChatRoot[] = [];
        let projectList: Projects = [];
        let partial = false;
        let local: string | null = null;
        const add = (root: ChatRoot) => {
          if (isAbsolute(root.rootPath) && root.rootPath.length <= 4096) roots.set(rootKey(root), root);
        };
        try {
          if (!reserveMetadata()) throw new Error("Metadata budget");
          local = (await bb.sdk.system.config({ signal })).primaryHostId;
        } catch { error = true; }
        signal.throwIfAborted();
        const configHost = here?.hostId ?? local;
        if (configHost) {
          try {
            if (!reserveMetadata()) throw new Error("Metadata budget");
            const raw = await readRoots();
            signal.throwIfAborted();
            const lines = raw.split(/\r?\n/u);
            partial ||= lines.length > 8;
            for (const line of lines) {
              const value = line.trim();
              const owner = here?.rootPath;
              let home: string | undefined;
              if (homeRelative(value, owner === undefined || rootRules(owner) === path.win32) !== null) {
                const response = await host({ hostId: configHost, rootPath: owner ?? "/", label: "" }, { kind: "home" });
                if (typeof response === "string" || response.kind !== "home") {
                  error = true;
                  continue;
                }
                home = response.path;
              }
              const folder = configuredPath(value, owner, home);
              if (!folder || folder.length > 4096) continue;
              const root = { hostId: configHost, rootPath: folder, label: rootName(folder) };
              if (configured.length < 8) add(root);
              configured.push(root);
            }
          } catch { signal.throwIfAborted(); error = true; }
        }
        let next: ProjectPosition | undefined;
        try {
          if (!reserveMetadata()) throw new Error("Metadata budget");
          projectList = await bb.sdk.projects.list({ includePersonal: true, signal });
          next = projectsPage(projectList, { project: 0, source: 0 }, roots);
          if (configured.length > 8) next = { ...(next ?? { project: projectList.length, source: 0 }), folder: 8 };
          partial ||= next !== undefined;
        } catch { signal.throwIfAborted(); error = true; }
        signal.throwIfAborted();
        const external = [...roots.values()];
        const result = { roots: external, local, error, partial, next, configured, projectList };
        if (!error) current.inventory = result;
        return inventory = here
          ? { ...result, roots: [here, ...external.filter((root) => rootKey(root) !== rootKey(here))] }
          : result;
      }

      function scopePage(next: ProjectPosition | undefined) {
        const scopeCursor = saveProjectCursor(next);
        return scopeCursor ? { scopeCursor } : {};
      }

      function scopes(roots: ChatRoot[]) {
        return roots.map((root) => ({ ...root, id: scopeId(root) }));
      }

      if (selection?.scope === "projects") {
        const catalog = await getInventory();
        const marker = selection.cursor ? projectCursors.get(selection.cursor) : undefined;
        if (!marker || marker.threadId !== request.threadId || marker.context !== identity ||
            marker.expires < Date.now()) return [answer("expired")];
        projectCursors.delete(selection.cursor!);
        const roots = new Map<string, ChatRoot>();
        const folder = marker.next.folder;
        if (folder !== undefined) for (const root of catalog.configured.slice(folder, folder + 32)) roots.set(rootKey(root), root);
        const nextFolder = folder === undefined ? 0 : folder + 32;
        const next = nextFolder < catalog.configured.length && folder !== undefined
          ? { project: 0, source: 0, folder: nextFolder }
          : projectsPage(catalog.projectList, marker.next, roots);
        current.extra = [...roots.values()];
        const scopeCursor = saveProjectCursor(next);
        return [{ ...answer("deferred"), context: identity, scopes: scopes(current.extra), ...(scopeCursor ? { scopeCursor } : {}) }];
      }

      async function storageRoot(threadId: string): Promise<ChatRoot | null> {
        if (storage.has(threadId)) return storage.get(threadId)!;
        // Only a bounded number of distinct thread addresses can be in one batch.
        try {
          if (!reserveMetadata()) return null;
          const found = await bb.sdk.threads.storageLocation({ threadId, signal });
          signal.throwIfAborted();
          const root = found ? { rootPath: found.storageRootPath, hostId: found.hostId, label: "Файлы треда" } : null;
          storage.set(threadId, root);
          return root;
        } catch {
          signal.throwIfAborted();
          storage.set(threadId, null);
          return null;
        }
      }

      async function one(candidate: ChatCandidate): Promise<ChatAnswer> {
        const { file: written, location } = splitLocation(candidate.text);
        const supplied = candidate.href === undefined ? null : candidate.hrefLocation === undefined
          ? splitLocation(candidate.href) : { file: candidate.href, location: candidate.hrefLocation };
        const locationHint = supplied?.location ?? location;
        const targets: ChatTarget[] = [];
        const manualAll = selection?.scope === "all";
        const scoped = selection && !manualAll;
        const position = selection?.cursor ? cursors.get(selection.cursor) : undefined;
        if (selection?.cursor && (!position || position.expires <= Date.now() || position.context !== identity ||
          position.candidate !== candidateKey(candidate) || position.scope !== selection.scope)) return answer("expired");
        const checked = position?.checked ?? new Set<string>();
        if (position) for (const found of position.targets) addTarget(targets, found);
        let pendingVariant = false;
        let failure: Failure | undefined;
        let incomplete = false;
        const note = (problem: Failure) => {
          if (!failure || failureOrder.indexOf(failure) < failureOrder.indexOf(problem)) failure = problem;
        };
        let file = written;
        if (file.split(/[\\/]/u).includes("..") || file.includes("\0")) return answer("missing");
        if (here && homeRelative(file, rootRules(here.rootPath) === path.win32) !== null) {
          const home = await host(here, { kind: "home" });
          if (typeof home === "string") return answer(home);
          if (home.kind !== "home") return answer("error");
          file = configuredPath(file, here.rootPath, home.path) ?? file;
        }

        const check = async (root: ChatRoot, relative: string) => {
          const key = JSON.stringify([rootKey(root), relative]);
          if (checked.has(key)) return;
          if (signal.aborted) { pendingVariant = true; return; }
          const found = await verify(root, relative, locationHint);
          if (typeof found === "string") {
            note(found);
            if (found === "deferred") pendingVariant = true;
          } else {
            if (checked.size < 384) checked.add(key);
            if (found !== null) addTarget(targets, found);
          }
        };

        const linked = (found: ChatTarget) => supplied && !found.isDirectory
          ? windowsAbsolute(supplied.file) ? { ...answer("found", [found]), repair: true } : answer("native", [found])
          : answer("found", [found]);
        let repairable = false;
        if (!scoped && supplied) {
          const relative = here && spellings(here, supplied.file)[0];
          if (here && typeof relative === "string") {
            const direct = await verify(here, relative, locationHint);
            if (typeof direct === "string") return answer(direct);
            if (direct) return linked(direct);
            repairable = !isAbsolute(written) && (slashPath(written, here !== null && rootRules(here.rootPath) === path.win32).includes("/") || /\.[\p{L}\p{N}]{1,12}$/u.test(written));
            if (!repairable) return answer("missing");
          } else file = supplied.file;
        }
        if (!scoped && here && !isAbsolute(file)) {
          const scan = index.get(here);
          for (const relative of spellings(here, file)) {
            const first = relative.split("/")[0];
            if (first && scan?.firstReady && !index.first(first)?.has(rootKey(here))) continue;
            await check(here, relative);
          }
          if (targets.length) return { ...answer("found", targets), repair: repairable && targets.length === 1 };
        }
        if (!scoped && isAbsolute(file)) {
          if (here) for (const relative of spellings(here, file)) await check(here, relative);
          if (targets.length) return linked(targets[0]!);
          const hinted = slashPath(file, windowsAbsolute(file)).split("/").find((part) => /^thr_[a-z0-9]+$/u.test(part));
          const storage = await storageRoot(hinted ?? request.threadId);
          const relative = storage && spellings(storage, file)[0];
          if (storage && typeof relative === "string") await check(storage, relative);
          if (targets.length) return linked(targets[0]!);
          if (hinted) return answer(failure ?? (storage ? "missing" : "unavailable"));
        }
        if (file.split(/[\\/]/u).includes("..") || file.includes("\0")) return answer("missing");

        if (repairable && here && /[*\[]/u.test(file)) {
          const segments = spellings(here, file)[0]?.split("/") ?? [];
          for (let n = segments.length - 1; n > 0 && n >= segments.length - 3; n--) {
            const parent = await verify(here, segments.slice(0, n).join("/"), null);
            if (parent !== null && typeof parent !== "string" && parent.isDirectory) {
              return { ...answer("found", [parent]), repair: true };
            }
          }
        }
        const catalog = await getInventory();
        let roots = catalog.roots;
        if (scoped) {
          // A chosen root still receives the original address if that
          // address actually names a file in it.
          if (supplied && roots.some((root) => scopeId(root) === selection.scope && spellings(root, supplied.file).length !== 0)) file = supplied.file;
          roots = selection.scope === "workspace" ? (here ? [here] : [])
            : [...roots, ...(current.extra ?? [])].filter((entry) => scopeId(entry) === selection.scope).slice(0, 1);
          if (roots.length !== 1) return answer("expired");
        }
        const possible = roots.filter((root) => spellings(root, file).length !== 0);
        const ranked = new Set<string>();
        if (!isAbsolute(file)) {
          for (const root of possible) {
            const parts = spellings(root, file).at(-1)?.split("/") ?? [];
            const first = parts[0];
            const last = parts.at(-1);
            if (first && index.first(first)?.has(rootKey(root))) ranked.add(rootKey(root));
            const scan = index.get(root);
            if (!selection && scan && last && scan.names.has(foldName(last))) ranked.add(rootKey(root));
          }
        }

        if (position?.scan && position.scan !== index.get(possible[0] ?? roots[0]!)) return answer("expired");
        if (selection?.cursor) cursors.delete(selection.cursor);
        let scanned: object | undefined;
        let more = false;
        const candidates = possible.sort((a, b) => Number(ranked.has(rootKey(b))) - Number(ranked.has(rootKey(a))));
        async function process(root: ChatRoot) {
          const key = rootKey(root);
          job.dependencies.set(key, root);
          const variants = spellings(root, file);
          const rootRelative = isAbsolute(file, rootRules(root.rootPath));
          const parts = (rootRelative ? "" : variants.at(-1) ?? "").split("/").filter(Boolean);
          const last = parts.at(-1);
          const suffixSearch = last !== undefined;
          let scan = index.get(root);

          if (!rootRelative && suffixSearch && !selection && catalog.local === root.hostId && rootRules(root.rootPath) === path) {
            for (const match of readyNameMatches(root.rootPath, last!)) {
              const segments = match.split("/");
              const tail = segments.slice(-parts.length);
              if (tail.length !== parts.length || tail.some((part, n) => foldName(part) !== foldName(parts[n]!))) continue;
              await check(root, [...segments.slice(0, -parts.length), ...parts].join("/"));
            }
          }
          if (!rootRelative && (!scan || !scan.firstReady || scoped)) {
            if (!selection && !take("roots")) { incomplete = true; return; }
            scan ??= index.get(root, true);
          }
          if (!rootRelative && scan && !scan.firstReady && catalog.local === root.hostId && rootRules(root.rootPath) === path) {
            const ready = readyDirSnap(root.rootPath);
            if (ready?.allNames && ready.allNames.length <= 32) index.seedFirst(scan, ready.allNames, ready.checkedAt);
          }
          const configuredRoot = catalog.configured.some((entry) => rootKey(entry) === key);
          if (!rootRelative && scan && (selection || suffixSearch || !scan.firstReady)) {
            const browse = scoped ? CHAT_BUDGET.manual.pages : configuredRoot ? 2 : 1;
            for (let n = 0; n < browse && scan.queue.length; n++) {
              const dir = scan.queue[0]!;
              const response = await host(root, { kind: "directory", rootPath: root.rootPath, relativePath: dir.relative, ...(dir.cursor ? { cursor: dir.cursor } : {}) });
              if (typeof response === "string") { note(response); break; }
              if (response.kind !== "directory") {
                note(response.kind === "expired" ? "expired" : "error");
                index.drop(key);
                return;
              }
              if (index.get(root) !== scan) { note("expired"); return; }
              index.record(scan, dir, response.entries, response.cursor);
              indexed.add(key);
              if (!scoped && configuredRoot && scan.firstReady) break;
            }
            if (!scan.firstReady || (suffixSearch && (scan.queue.length !== 0 || scan.limited))) incomplete = true;
            if (selection && scan.queue.length) { more = true; scanned = scan; }
          }

          for (const variant of variants) {
            if (!selection && rootRelative && !take("roots")) { incomplete = true; break; }
            const first = variant.split("/")[0];
            if (!rootRelative && first && scan?.firstReady && !index.first(first)?.has(key)) continue;
            if (!rootRelative && first && scan && !scan.firstReady && !index.first(first)?.has(key)) { incomplete = true; continue; }
            if (!supplied || !here || rootKey(here) !== key || !samePath(root.rootPath, resolveUnderRoot(root.rootPath, variant), supplied.file)) {
              await check(root, variant);
            }
          }
          if (!rootRelative && configuredRoot && scan) {
            // The configured root also stands for its immediate subfolders.
            // Keep verification under the configured boundary on its host.
            const children = [...scan.firstDirectories].sort((a, b) =>
              Number(foldName(b) === foldName(parts[0] ?? "")) - Number(foldName(a) === foldName(parts[0] ?? "")));
            for (const child of children) {
              if (signal.aborted || limits.variants <= 0) { pendingVariant = true; break; }
              const nested = { ...root, rootPath: resolveUnderRoot(root.rootPath, child) };
              const known = scan.directChildren.get(child);
              for (const relative of spellings(nested, file)) {
                const first = relative.split("/")[0];
                if (first && known?.complete && !known.names.has(foldName(first))) continue;
                await check(root, relative ? `${child}/${relative}` : child);
              }
            }
          }
          if (!rootRelative && suffixSearch && scan && last) {
            for (const match of scan.names.get(foldName(last)) ?? []) {
              if (targets.length >= CHAT_TARGETS) { incomplete = true; break; }
              const segments = match.split("/");
              const tail = segments.slice(-parts.length);
              if (tail.length !== parts.length || tail.some((part, n) => foldName(part) !== foldName(parts[n]!))) continue;
              const realSpelling = [...segments.slice(0, -parts.length), ...parts].join("/");
              if (!variants.includes(realSpelling)) await check(root, realSpelling);
            }
          }
        }

        for (const root of candidates) {
          if (signal.aborted) { note("deferred"); break; }
          await process(root);
          if (targets.length >= CHAT_TARGETS) { incomplete = true; break; }
        }
        if (!scoped) incomplete ||= catalog.partial || catalog.error;
        if (manualAll && !targets.length) incomplete = true;
        if (failure || incomplete || pendingVariant || targets.length > 1) {
          const result: ChatAnswer = {
            status: failure === "unavailable" || failure === "error" || failure === "expired"
              ? failure : targets.length > 1 || targets.length > 0 || incomplete || pendingVariant ? "partial" : "deferred",
            targets, scopes: scopes(scoped ? roots : catalog.roots),
            ...scopePage(scoped ? undefined : catalog.next),
          };
          if (scoped && (more || pendingVariant) && checked.size < 384) {
            const cursor = randomUUID();
            if (cursors.size >= 64) cursors.delete(cursors.keys().next().value!);
            cursors.set(cursor, {
              threadId: request.threadId, candidate: candidateKey(candidate), scope: selection.scope,
              expires: Date.now() + CHAT_TTL, scan: scanned, context: identity, checked, targets,
            });
            result.cursor = cursor;
          }
          return result;
        }
        if (!targets.length) return { ...answer("missing"), scopes: scopes(scoped ? roots : catalog.roots) };
        const first = targets[0]!;
        if (supplied && samePath(first.rootPath, supplied.file, resolveUnderRoot(first.rootPath, first.relativePath))) return linked(first);
        return { ...answer("found", targets), repair: repairable };
      }

      const answers: ChatAnswer[] = [];
      for (const candidate of candidates) {
        if (!selection) {
          const key = candidateKey(candidate);
          if (!current.autoSeen.has(key) && current.autoSeen.size >= CHAT_BATCH * 3) {
            answers.push(answer("deferred"));
            continue;
          }
          current.autoSeen.add(key);
        }
        try { answers.push(await one(candidate)); }
        catch { answers.push(answer(controller.signal.aborted ? "expired" : timeout.aborted ? "deferred" : "error")); }
        if (signal.aborted) break;
      }
      controller.signal.throwIfAborted();
      while (answers.length < candidates.length) answers.push(answer("deferred"));
      // Preserve completed candidates at the IO deadline, under a separate
      // small metadata allowance for validation of the active environment.
      const validation = AbortSignal.any([controller.signal, AbortSignal.timeout(300)]);
      const latest = await workspaceForThread(bb, request.threadId, undefined, validation);
      validation.throwIfAborted();
      observed(request.threadId, workspaceIdentity(latest, request.threadId, settingsGeneration));
      if (workspaceIdentity(latest, request.threadId, settingsGeneration) !== identity) {
        current.inventory = undefined;
        for (const key of indexed) index.drop(key);
        return fallback("expired");
      }
      return answers.map((result) => ({
        ...result, context: identity, targets: result.targets.map((found) => ({ ...found, context: identity })),
      }));
    }
  }

  return {
    async check(request: Request & { candidates: ChatCandidate[] }) { return { answers: await run(request, request.candidates) }; },
    async continue(request: Request & { candidate: ChatCandidate; scope: string; cursor?: string }) {
      return (await run(request, [request.candidate], { scope: request.scope, cursor: request.cursor }))[0]!;
    },
    async context(threadId: string) {
      try {
        const generation = settingsGeneration;
        const signal = AbortSignal.timeout(300);
        const workspace = await workspaceForThread(bb, threadId, undefined, signal);
        if (generation !== settingsGeneration) return null;
        const identity = workspaceIdentity(workspace, threadId, generation);
        observed(threadId, identity);
        return identity;
      } catch { return null; }
    },
    async confirm(request: Request & { target: ChatTarget }): Promise<ChatConfirmation> {
      const result = (await run(request, [{ text: request.target.relativePath }], undefined, request.target))[0]?.status;
      if (result === "found" || result === "missing" || result === "expired" || result === "busy" || result === "unavailable") return result;
      return "error";
    },
    release,
    changed(root: { hostId: string; rootPath: string }, paths: readonly string[], exact = true) {
      const rules = rootRules(root.rootPath);
      const absolute = paths.length === 0 ? [root.rootPath] : paths.flatMap((relative) => {
        try { return [resolveUnderRoot(root.rootPath, relative, rules)]; }
        catch { return []; }
      });
      for (const changed of absolute) {
        index.invalidate(root.hostId, changed);
        if (rules === path) invalidateNameIndex(changed);
        const changedName = foldName(rules.basename(changed));
        for (const job of jobs.values()) {
          const dependent = [...job.dependencies.values()].some((candidate) => candidate.hostId === root.hostId &&
            (inside(candidate.rootPath, changed) || inside(changed, candidate.rootPath)));
          if (!dependent) continue;
          if (job.confirming) {
            const target = resolveUnderRoot(job.confirming.rootPath, job.confirming.relativePath);
            if (inside(changed, target) || target === changed) job.controller.abort();
          } else if (!exact || paths.length === 0 || paths.includes("") || job.candidates.some((candidate) =>
            [splitLocation(candidate.text).file, candidate.hrefLocation === undefined
              ? splitLocation(candidate.href ?? "").file : candidate.href ?? ""].some((file) =>
              slashPath(file, rules === path.win32).split("/").some((part) => foldName(part) === changedName)))) job.controller.abort();
        }
      }
    },
    settingsChanged() {
      ++settingsGeneration;
      for (const job of jobs.values()) job.controller.abort();
      sessions.clear();
      identities.clear();
      cursors.clear();
      projectCursors.clear();
      index.clear();
    },
  };
}
