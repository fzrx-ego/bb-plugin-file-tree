import { mock, test } from "bun:test";
import assert from "node:assert/strict";

const root = "/synthetic/index";
const child = root + "/child";
const directory = (name: string) => ({ name, isDirectory: () => true, isFile: () => false });
const file = (name: string) => ({ name, isDirectory: () => false, isFile: () => true });
let broad = false;
mock.module("node:fs/promises", () => ({
  realpath: async (target: string) => target,
  stat: async (target: string) => ({ mtimeMs: broad && target === root ? 2 : 1 }),
  readdir: async (target: string) => target === root
    ? broad ? Array.from({ length: 10_000 }, (_, n) => directory(`sibling-${n}`)) : [directory("child")]
    : target === child ? [file("old.md")] : [],
}));

test("carrying a DirSnap across a budget-limited rebuild does not refresh its time", async () => {
  const { readyDirSnap, searchByQuery } = await import("./name-index");
  const roots = [{ hostId: "host", rootId: "root", rootPath: root, rootName: "Synthetic" }];
  await searchByQuery(roots, "old", 5);
  assert.deepEqual(readyDirSnap(child)?.allNames, ["old.md"]);
  const now = Date.now;
  Date.now = () => now() + 11 * 60_000;
  try {
    broad = true;
    await searchByQuery(roots, "other", 5);
    assert.equal(readyDirSnap(child), undefined);
  } finally { Date.now = now; }
});
