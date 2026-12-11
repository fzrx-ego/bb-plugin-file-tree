import assert from "node:assert/strict";
import { test } from "node:test";
import { requestReveal, subscribeReveal, type RevealRequest } from "./reveal-bus";

test("only a surviving subscriber consumes a click queued while the tree was loading", async () => {
  requestReveal("/queued.md", "thread");
  const delivered: RevealRequest[] = [];
  const stopFirst = subscribeReveal(() => assert.fail("an unmounted tree consumed the request"));
  stopFirst();
  const stopSecond = subscribeReveal((request) => delivered.push(request));
  try {
    await Promise.resolve();
    assert.deepEqual(delivered, [{ path: "/queued.md", threadId: "thread" }]);
    await Promise.resolve();
    assert.equal(delivered.length, 1);
  } finally { stopSecond(); }
});

test("unfinished delivery replays to a replacement and only its completion consumes it", async () => {
  const { supersedeReveal } = await import("./reveal-bus");
  supersedeReveal();
  let completeOld!: () => void;
  const stopOld = subscribeReveal((_request, delivery) => { completeOld = delivery.acknowledge; });
  requestReveal("/in-flight.md", "thread");
  stopOld();
  completeOld();
  const received: string[] = [];
  const stopNew = subscribeReveal((request, delivery) => { received.push(request.path); delivery.acknowledge(); });
  await Promise.resolve();
  stopNew();
  const stopLast = subscribeReveal(() => assert.fail("a completed reveal replayed"));
  try { await Promise.resolve(); assert.deepEqual(received, ["/in-flight.md"]); }
  finally { stopLast(); supersedeReveal(); }
});

test("an older acknowledgement cannot discard a newer request", async () => {
  const { supersedeReveal } = await import("./reveal-bus");
  supersedeReveal();
  let completeOld!: () => void;
  const stop = subscribeReveal((request, delivery) => { if (request.path === "/old.md") completeOld = delivery.acknowledge; });
  requestReveal("/old.md", "thread");
  requestReveal("/new.md", "thread");
  completeOld();
  stop();
  const received: string[] = [];
  const replacement = subscribeReveal((request, delivery) => { received.push(request.path); delivery.acknowledge(); });
  try { await Promise.resolve(); assert.deepEqual(received, ["/new.md"]); }
  finally { replacement(); supersedeReveal(); }
});
