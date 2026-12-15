import type { RevealResult } from "../contract";

/** Latest chat reveal stays queued until a ready tree completes it. */
export interface RevealRequest { path: string; threadId: string; resolved?: Extract<RevealResult, { ok: true }> }
export interface RevealDelivery { generation: number; acknowledge(): void }
type RevealListener = (request: RevealRequest, delivery: RevealDelivery) => void;

const listeners = new Set<RevealListener>();
const delivered = new Map<RevealListener, number>();
let generation = 0;
let pending: { request: RevealRequest; generation: number } | null = null;

export function currentRevealGeneration(): number { return generation; }

/** Every newer navigation intent cancels older asynchronous reveals. */
export function supersedeReveal(): number {
  pending = null;
  return ++generation;
}

function deliver(listener: RevealListener): void {
  const record = pending;
  if (!listeners.has(listener) || record === null || delivered.get(listener) === record.generation) return;
  delivered.set(listener, record.generation);
  listener(record.request, {
    generation: record.generation,
    acknowledge: () => {
      if (listeners.has(listener) && pending === record) pending = null;
    },
  });
}

export function requestReveal(rawPath: string, threadId: string, resolved?: RevealRequest["resolved"]): void {
  const path = rawPath.trim();
  if (path === "") return;
  pending = { request: { path, threadId, ...(resolved ? { resolved } : {}) }, generation: supersedeReveal() };
  for (const listener of Array.from(listeners)) deliver(listener);
}

export function subscribeReveal(listener: RevealListener): () => void {
  listeners.add(listener);
  // React may replace an effect before this turn ends. Replay unfinished work
  // to the surviving subscriber, including requests delivered before unmount.
  queueMicrotask(() => deliver(listener));
  return () => {
    listeners.delete(listener);
    delivered.delete(listener);
  };
}
