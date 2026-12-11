import type { useBbNavigate } from "@get-bb/plugin-sdk/app";

type Navigate = ReturnType<typeof useBbNavigate>;

/** BB's window overlay has no file preview panel; its route slot owns that intent. */
const navigators = new Map<string, { navigate: Navigate }[]>();

function key(threadId: string | null): string {
  return threadId ?? "new-thread";
}

export function registerSurfaceNavigation(threadId: string | null, navigate: Navigate): () => void {
  const scope = key(threadId);
  const entries = navigators.get(scope) ?? [];
  const entry = { navigate };
  entries.push(entry);
  navigators.set(scope, entries);
  return () => {
    if (navigators.get(scope) !== entries) return;
    const index = entries.indexOf(entry);
    if (index !== -1) entries.splice(index, 1);
    if (entries.length === 0) navigators.delete(scope);
  };
}

export function surfaceNavigation(threadId: string | null): Navigate | null {
  return navigators.get(key(threadId))?.at(-1)?.navigate ?? null;
}
