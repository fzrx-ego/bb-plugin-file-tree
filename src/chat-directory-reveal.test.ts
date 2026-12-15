import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { statHostPath } from "./host-listing";
import { resolveInWorkspace } from "./reveal";
import { registerRoot, resolveRoot } from "./roots";

test("explicit tree reveal resolves folder shorthands and shared storage links", async () => {
  const base = await mkdtemp(path.join(os.tmpdir(), "file-tree-chat-dirs-"));
  const workspace = path.join(base, "Agent-Harness");
  const project = path.join(base, "Aurency Project");
  const storage = path.join(base, "thread-storage");
  const talks = path.join(project, "Docs/Operations/AI-Adoption/External-Talks");
  const file = path.join(storage, "varco-api-review/Varco-Aurency-TMS-API-Reply.md");
  try {
    await mkdir(workspace);
    await mkdir(talks, { recursive: true });
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "draft");
    const bb = {
      sdk: {
        system: { config: async () => ({ primaryHostId: "host-local" }) },
        threads: {
          get: async () => ({ environmentId: "env", projectId: "harness" }),
          storageLocation: async () => ({ hostId: "host-local", storageRootPath: path.join(storage, "thread-current") }),
        },
        environments: { get: async () => ({ id: "env", hostId: "host-local", path: workspace }) },
        projects: { list: async () => [{ id: "aurency", sources: [{ hostId: "host-local", path: project }], name: "Aurency" }] },
        hosts: {
          directory: async () => ({ entries: [] }),
          pathsExist: async ({ paths }: { paths: string[] }) => ({ existence: Object.fromEntries(paths.map((p) => [p, p === talks || p === file])) }),
        },
      },
      log: { warn: () => {} },
    } as unknown as BbPluginApi;
    const roots = async () => [base, storage];
    const probe = (hostId: string, root: string, relative: string) => {
      assert.equal(hostId, "host-local");
      return statHostPath(root, relative);
    };
    for (const [raw, target, directory] of [
      ["AI-Adoption/External-Talks", talks, true],
      ["AI-Adoption", path.dirname(talks), true],
      [file, file, false],
    ] as const) {
      const reveal = await resolveInWorkspace(bb, { threadId: "thread-current", path: raw }, roots, probe);
      assert.equal(reveal.ok, true);
      if (reveal.ok) {
        assert.equal(path.join(reveal.root?.rootPath ?? workspace, reveal.relativePath), target);
        assert.equal(reveal.isDirectory, directory);
      }
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("searching a large storage folder keeps the pinned tree root valid", async () => {
  const pinned = registerRoot("host-large", "/pinned-tree");
  const bb = {
    sdk: {
      system: { config: async () => ({ primaryHostId: "host-large" }) },
      threads: { get: async () => ({ environmentId: "env", projectId: "project" }) },
      environments: { get: async () => ({ id: "env", hostId: "host-large", path: "/workspace" }) },
      projects: { list: async () => [] },
      hosts: { directory: async () => ({ entries: Array.from({ length: 600 }, (_, n) => ({ name: `thread-${n}`, kind: "directory" })) }) },
    },
    log: { warn: () => {} },
  } as unknown as BbPluginApi;
  await resolveInWorkspace(bb, { threadId: "thread-large", path: "missing" }, async () => ["/storage"], async () => null);
  assert.deepEqual(resolveRoot(pinned), { hostId: "host-large", rootPath: "/pinned-tree" });
});
