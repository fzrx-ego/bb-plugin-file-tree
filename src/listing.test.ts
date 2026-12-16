import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { listHostDirectory, statHostPath } from "./host-listing";
import { invalidateListings, listDir } from "./listing";
import { registerRoot } from "./roots";

test("host listing shows immediate hidden children, symlinks, and .git when enabled", async () => {
  const rootPath = await mkdtemp(path.join(os.tmpdir(), "bb-file-tree-list-test-"));
  try {
    await mkdir(path.join(rootPath, "Docs"));
    await mkdir(path.join(rootPath, ".claude", "handoffs"), { recursive: true });
    await mkdir(path.join(rootPath, ".git"));
    await symlink(".claude", path.join(rootPath, ".agents"));
    await writeFile(path.join(rootPath, ".claude", "handoffs", "target.md"), "test");

    const plain = await listHostDirectory(rootPath, "", false);
    assert.deepEqual(plain.entries.map((entry) => entry.name), ["Docs"]);

    const shown = await listHostDirectory(rootPath, "", true);
    assert.deepEqual(shown.entries.map((entry) => entry.name), [".agents", ".claude", ".git", "Docs"]);
    assert.equal(shown.entries.find((entry) => entry.name === ".agents")?.kind, "symlink");
    assert.equal(shown.entries.some((entry) => entry.name === "handoffs"), false);

    const handoffs = await listHostDirectory(rootPath, ".claude/handoffs", true);
    assert.deepEqual(handoffs.entries.map((entry) => entry.name), ["target.md"]);

    const rootId = registerRoot("test-host", rootPath);
    const seen: string[] = [];
    const callHost = async (input: { hostId: string; rootPath: string; relativePath: string; showSkipped: boolean }) => {
      seen.push(input.hostId);
      return listHostDirectory(input.rootPath, input.relativePath, input.showSkipped);
    };
    const throughServer = await listDir({ rootId, relativePath: "", showSkipped: true }, callHost);
    assert.deepEqual(throughServer.entries, shown.entries);
    await listDir({ rootId, relativePath: "", showSkipped: true }, callHost);
    assert.deepEqual(seen, ["test-host"]);
    invalidateListings(rootId);
    await listDir({ rootId, relativePath: "", showSkipped: true }, callHost);
    assert.deepEqual(seen, ["test-host", "test-host"]);
  } finally {
    await rm(rootPath, { recursive: true, force: true });
  }
});

test("host listing rejects a symlink that leaves the workspace", async () => {
  const rootPath = await mkdtemp(path.join(os.tmpdir(), "bb-file-tree-symlink-test-"));
  try {
    await symlink(os.tmpdir(), path.join(rootPath, "outside"));
    await assert.rejects(() => listHostDirectory(rootPath, "outside", true), /path escapes the workspace/);
  } finally {
    await rm(rootPath, { recursive: true, force: true });
  }
});

test("an invalidated in-flight listing cannot refill the cache", async () => {
  const rootId = registerRoot("stale-host", "/stale/project");
  let release!: (value: { entries: { name: string; relativePath: string; kind: "file" }[] }) => void;
  const pending = new Promise<{ entries: { name: string; relativePath: string; kind: "file" }[] }>((resolve) => {
    release = resolve;
  });
  const input = { rootId, relativePath: "", showSkipped: true };
  let reads = 0;
  const read = async () => ++reads === 1 ? pending : ({ entries: [
    { name: "new.md", relativePath: "new.md", kind: "file" as const },
  ] });
  const old = listDir(input, read);
  await Promise.resolve();
  for (let n = 0; n < 20; n++) invalidateListings(rootId);
  const contenders = Array.from({ length: 20 }, () => listDir({ ...input, fresh: true }, read));
  assert.equal(reads, 1);
  release({ entries: [{ name: "old.md", relativePath: "old.md", kind: "file" }] });
  assert.equal((await old).entries[0]?.name, "old.md");
  const results = await Promise.all(contenders);
  for (const result of results) assert.deepEqual(result.entries.map((entry) => entry.name), ["new.md"]);
  assert.equal(reads, 2);
  assert.equal((await listDir(input, read)).entries[0]?.name, "new.md");
  assert.equal(reads, 2);
});


test("explicit fresh listing sees a newly generated document inside the cache TTL", async () => {
  const rootId = registerRoot("fresh-host", "/fresh/project");
  const input = { rootId, relativePath: "", showSkipped: false };
  await listDir(input, async () => ({ entries: [] }));
  const fresh = await listDir({ ...input, fresh: true }, async () => ({ entries: [
    { name: "generated.md", relativePath: "generated.md", kind: "file" },
  ] }));
  assert.deepEqual(fresh.entries.map((e) => e.name), ["generated.md"]);
});

test("a revealed link that becomes cyclic disappears from revalidation without throwing", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "file-tree-cycle-"));
  try {
    await mkdir(path.join(root, "docs"));
    await symlink("docs", path.join(root, "link"));
    assert.deepEqual(await statHostPath(root, "link"), { isDirectory: true });
    await rm(path.join(root, "link"));
    await symlink("link", path.join(root, "link"));
    assert.equal(await statHostPath(root, "link"), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});
