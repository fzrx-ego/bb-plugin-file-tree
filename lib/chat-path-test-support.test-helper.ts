import type { ChatAnswer, ChatCandidate, ChatTarget } from "../chat-search-contract";
import type { ChatPathTransport } from "./chat-path-buttons";

export function chatTestTarget(absolute: string, isDirectory = false): ChatTarget {
  const slash = absolute.lastIndexOf("/");
  return {
    rootId: "root", hostId: "host", label: "Test",
    rootPath: slash <= 0 ? "/" : absolute.slice(0, slash), relativePath: absolute.slice(slash + 1),
    isDirectory, location: null,
  };
}

export function found(candidate: ChatCandidate, destination = candidate.href ?? candidate.text): ChatAnswer {
  return { status: candidate.href ? "native" : "found", targets: [chatTestTarget(destination)] };
}

export function chatTransport(
  check: (candidates: ChatCandidate[]) => Promise<ChatAnswer[]>,
  rest: Partial<ChatPathTransport> = {},
): ChatPathTransport {
  return {
    check: (_request, candidates) => check(candidates),
    confirm: async () => "found",
    more: async () => ({ status: "missing", targets: [] }),
    release: () => undefined,
    ...rest,
  };
}
