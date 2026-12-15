import { expect, mock, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chatRevealParents } from "../lib/visible-reveal";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import path from "node:path";
import os from "node:os";
import type { BbPluginApi } from "@get-bb/plugin-sdk";

const fs = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");
const counters = () => ({ sdk: 0, host: 0, stat: 0, realpath: 0, directories: 0, entries: 0, roots: 0, variants: 0 });
let count = counters();
let rootsSeen = new Set<string>();
const options = { compare: process.env.FILE_TREE_BASELINE_ONLY !== "1" };
function countedDir<T extends { read(): Promise<any> }>(dir: T): T {
  const read = dir.read.bind(dir);
  dir.read = async () => {
    const entry = await read();
    if (entry !== null) count.entries++;
    return entry;
  };
  return dir;
}
const measured = {
  ...fs,
  stat: ((...args: Parameters<typeof fs.stat>) => { count.stat++; return fs.stat(...args); }) as typeof fs.stat,
  realpath: ((...args: Parameters<typeof fs.realpath>) => { count.realpath++; return fs.realpath(...args); }) as typeof fs.realpath,
  readdir: (async (...args: Parameters<typeof fs.readdir>) => {
    count.directories++;
    const result = await fs.readdir(...args);
    count.entries += result.length;
    return result;
  }) as typeof fs.readdir,
  opendir: (async (...args: Parameters<typeof fs.opendir>) => {
    count.directories++;
    return countedDir(await fs.opendir(...args));
  }) as typeof fs.opendir,
};
mock.module("node:fs/promises", () => measured);

test("operations on synthetic chat inputs", async () => {
  const fixture = await fs.mkdtemp(path.join(os.tmpdir(), "file-tree-bench-"));
  const baseline = path.join(fixture, "baseline");
  try {
    await fs.mkdir(baseline);
    execFileSync("tar", ["-xf", "-", "-C", baseline], {
      input: execFileSync("git", ["archive", "b3c2105672f4aa5d516ab55784d76cbcae0ce7b0"]),
    });
    await fs.symlink(path.resolve("node_modules"), path.join(baseline, "node_modules"));
    const { resolvePaths, resolveFileAnchors, resolveInWorkspace } = await import(path.join(baseline, "src/reveal.ts"));
    const { statHostPath, listHostDirectory } = await import(path.join(baseline, "src/host-listing.ts"));
    const changed = options.compare ? {
      ...await import("../src/chat-search"),
      ...await import("../src/chat-host"),
    } : null;
    const run = async (label: string, rootCount: number, width: number, inputs: string[], anchor = false) => {
      const outer = path.join(fixture, label);
      const workspace = path.join(outer, "workspace");
      const configured = path.join(outer, "configured");
      await fs.mkdir(workspace, { recursive: true });
      await fs.mkdir(configured, { recursive: true });
      const sources = Array.from({ length: rootCount }, (_, index) => {
        return { path: path.join(configured, `project-${index}`), hostId: "host" };
      });
      for (const source of sources) await fs.mkdir(label === "fresh-covered" ? source.path : path.join(source.path, "src"), { recursive: true });
      for (let i = 0; i < width; i++) await fs.writeFile(path.join(sources[0]!.path, `entry-${i}.md`), "");
      const href = path.join(workspace, "readme.md");
      if (anchor) await fs.writeFile(href, "");
      await fs.writeFile(path.join(sources[0]!.path, label === "fresh-covered" ? "known.md" : "src/known.md"), "");
      const sdk = {
        threads: {
          get: async () => { count.sdk++; return { environmentId: label }; },
          storageLocation: async () => { count.sdk++; return null; },
        },
        environments: {
          get: async () => { count.sdk++; return { id: label, path: workspace, hostId: "host" }; },
          paths: async () => {
            count.sdk++;
            await measured.stat(workspace);
            await measured.readdir(workspace, { withFileTypes: true });
            return { paths: [] };
          },
        },
        projects: { list: async () => { count.sdk++; return [{ name: "Projects", sources }]; } },
        hosts: {
          pathsExist: async ({ paths }: { paths: string[] }) => {
            count.sdk++;
            const existence = await Promise.all(paths.map(async (file) => [file, await measured.stat(file).then(() => true, () => false)]));
            return { existence: Object.fromEntries(existence) };
          },
          directory: async ({ path }: {path: string}) => {
            count.sdk++;
            return { entries: (await measured.readdir(path, { withFileTypes: true })).map(
              (entry) => ({ name: entry.name, kind: entry.isDirectory() ? "directory" : "file" }),
            ) };
          },
        },
        system: { config: async () => { count.sdk++; return { primaryHostId: "host" }; } },
      };
      const bb = { sdk, log: { warn() {} } } as unknown as BbPluginApi;
      const rootConfig = async () => { count.sdk++; return [configured]; };
      const probe = async (_host: string, root: string, relative: string) => {
        count.host++;
        count.variants++;
        rootsSeen.add(root);
        return statHostPath(root, relative);
      };
      const query = async () => anchor
        ? (await resolveFileAnchors(bb, { threadId: label, anchors: inputs.map((text) => ({ text, href })) }, rootConfig, probe)).fixes.length
        : (await resolvePaths(bb, { threadId: label, paths: inputs }, rootConfig, probe)).known.length;
      const host = changed?.createChatHost();
      const service = host && changed.createChatSearch(bb, async () => { count.sdk++; return configured; },
        (hostId, input, signal) => {
          count.host++;
          if (input.kind !== "home") rootsSeen.add(input.rootPath);
          if (input.kind === "stat") count.variants++;
          return host.inspect(input, signal);
        });
      for (const version of options.compare ? ["baseline", "bounded"] : ["baseline"]) {
        for (const temperature of label === "fresh-covered" ? ["cold", "fill", "warm"] : ["cold", "warm"]) {
          count = counters();
          rootsSeen = new Set();
          if (version === "baseline") {
            const result = await query();
            if (temperature !== "fill") console.log(JSON.stringify({ version, label, temperature, ...count, roots: rootsSeen.size, known: result }));
            expect(count.realpath).toBeGreaterThan(0);
            if (process.env.FILE_TREE_ASSERT_BASELINE === "1") expect(count.host).toBeLessThanOrEqual(20);
          } else {
            const result = await service!.check({
              threadId: label, clientId: randomUUID(), requestId: randomUUID(),
              candidates: inputs.map((text) => ({ text, ...(anchor ? { href } : {}) })),
            });
            const statuses = result.answers.map(({ status }) => status);
            if (temperature !== "fill") console.log(JSON.stringify({ version, label, temperature, ...count, roots: rootsSeen.size, statuses }));
            expect(count.host).toBeLessThanOrEqual(changed!.CHAT_BUDGET.automatic.calls);
            expect(count.stat).toBeLessThanOrEqual(changed!.CHAT_BUDGET.automatic.variants + changed!.CHAT_BUDGET.automatic.pages);
            expect(count.realpath).toBeLessThanOrEqual(count.host * 2);
            expect(count.entries).toBeLessThanOrEqual(changed!.CHAT_BUDGET.automatic.pages * 32);
            if (label === "fresh-covered" && temperature === "warm") {
              expect(statuses).toEqual(["missing"]);
              expect(count.host + count.stat + count.realpath + count.directories + count.entries).toBe(0);
            }
          }
        }
      }

      if (label === "wide-directory") {
        const text = path.join(sources[0]!.path, "src/known.md");
        const labelRequest = () => ({ threadId: label, clientId: randomUUID(), requestId: randomUUID() });
        const phase = async <T,>(version: string, step: string, run: () => Promise<T>) => {
          count = counters();
          rootsSeen = new Set();
          const result = await run();
          console.log(JSON.stringify({ version, label: "full-wide-reveal", step, ...count, roots: rootsSeen.size }));
          return result;
        };
        const listAncestors = async (rootPath: string, relativePath: string, fromChat = false) => {
          const parts = relativePath.split("/").slice(0, -1);
          const previews = new Set(chatRevealParents({ rootId: "fixture", relativePath, isDirectory: false, fromChat }));
          for (let n = 0; n <= parts.length; n++) {
            const parent = parts.slice(0, n).join("/");
            if (previews.has(parent)) continue;
            count.host++;
            rootsSeen.add(rootPath);
            await listHostDirectory(rootPath, parent, false);
          }
        };
        await phase("baseline", "check", () => resolvePaths(bb, { threadId: label, paths: [text] }, rootConfig, probe));
        const resolved = await phase("baseline", "resolve", () => resolveInWorkspace(bb, { threadId: label, path: text }, rootConfig, probe));
        if (resolved.ok) await phase("baseline", "ancestors", () => listAncestors(resolved.root?.rootPath ?? workspace, resolved.relativePath));
        if (service) {
          const result = await phase("bounded", "check", () => service.check({ ...labelRequest(), candidates: [{ text }] }));
          const chosen = result.answers[0]?.targets[0];
          expect(chosen).toBeDefined();
          if (chosen) {
            expect(await phase("bounded", "confirm", () => service.confirm({ ...labelRequest(), target: chosen }))).toBe("found");
            await phase("bounded", "ancestors", () => listAncestors(chosen.rootPath, chosen.relativePath, true));
            expect(count.directories).toBe(0);
            await phase("bounded", "explicit-folder-contents", async () => {
              count.host++;
              rootsSeen.add(sources[0]!.path);
              await listHostDirectory(sources[0]!.path, "", false);
            });
            expect(count.entries).toBeGreaterThanOrEqual(1600);
          }
          const candidate = { text: "known.md" };
          const scoped = await phase("bounded", "manual-scope", () => service.continue({ ...labelRequest(), candidate, scope: "all" }));
          const project = scoped.scopes?.find((entry) => entry.rootPath === sources[0]!.path);
          expect(project).toBeDefined();
          if (project) {
            const page = await phase("bounded", "manual-pages", async () => {
              let result = await service.continue({ ...labelRequest(), candidate, scope: project.id });
              for (let n = 0; n < 8 && result.cursor && result.targets.length === 0; n++) {
                result = await service.continue({ ...labelRequest(), candidate, scope: project.id, cursor: result.cursor });
              }
              return result;
            });
            const selected = page.targets[0];
            expect(selected).toBeDefined();
            if (selected) {
              expect(await phase("bounded", "manual-choice-confirm", () => service.confirm({ ...labelRequest(), target: selected }))).toBe("found");
              await phase("bounded", "manual-choice-ancestors", () => listAncestors(selected.rootPath, selected.relativePath, true));
            }
          }
        }
      }
      host?.dispose();
    };
    await run("many-roots", 420, 0, ["missing/name.md"]);
    await run("common-prefix", 120, 0, ["src/unknown.md", "src/missing.md"]);
    await run("wide-directory", 1, 1600, ["unknown.md"]);
    await run("native-link", 1, 0, ["Read the report"], true);
    // Finish the index for the small control before the paired warm query.
    await run("fresh-covered", 1, 0, ["missing/name.md"]);
  } finally {
    await fs.rm(fixture, { recursive: true, force: true });
  }
});
