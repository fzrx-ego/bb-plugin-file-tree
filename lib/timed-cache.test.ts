import assert from "node:assert/strict";
import { test } from "node:test";
import { createTimedCache } from "./timed-cache.ts";

test("recall returns a value stored for the same scope", () => {
  const cache = createTimedCache<boolean>(1_000);
  cache.remember("thread-a", "README.md", true, 100);
  cache.remember("thread-b", "README.md", false, 100);
  assert.equal(cache.recall("thread-a", 500).get("README.md"), true);
  assert.equal(cache.recall("thread-b", 500).get("README.md"), false);
});

test("recall drops an entry once its own age reaches the ttl", () => {
  const cache = createTimedCache<boolean>(1_000);
  cache.remember("thread-a", "old.md", false, 0);
  cache.remember("thread-a", "new.md", true, 900);
  const fresh = cache.recall("thread-a", 1_000);
  assert.equal(fresh.has("old.md"), false);
  assert.equal(fresh.get("new.md"), true);
  assert.equal(cache.recall("thread-a", 1_900).has("new.md"), false);
});

test("a later remember does not extend an older entry", () => {
  const cache = createTimedCache<string>(1_000);
  cache.remember("thread-a", "old.md", "miss", 0);
  cache.remember("thread-a", "new.md", "hit", 900);
  const fresh = cache.recall("thread-a", 1_000);
  assert.equal(fresh.has("old.md"), false);
  assert.equal(fresh.get("new.md"), "hit");
});

test("filesystem invalidation drops misses and preserves confirmed paths and other threads", () => {
  const cache = createTimedCache<boolean>(1_000);
  cache.remember("first", "existing.md", true, 0);
  cache.remember("first", "created.md", false, 0);
  cache.remember("second", "created.md", false, 0);
  cache.invalidate("first", (exists) => !exists);
  assert.deepEqual([...cache.recall("first", 10)], [["existing.md", true]]);
  assert.deepEqual([...cache.recall("second", 10)], [["created.md", false]]);
});
