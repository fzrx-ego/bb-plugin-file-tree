import assert from "node:assert/strict";
import { test } from "node:test";
import { openFileTarget, openWorkspaceFile } from "./open-preview";
import type { Workspace } from "../contract";

type Navigate = NonNullable<Parameters<typeof openFileTarget>[0]>;
const root: Workspace = { hostId: "other-host", environmentId: null, rootPath: "/other/project", rootId: "root", rootName: "Other" };

test("a file outside the thread environment opens by its exact owning host and absolute path", () => {
  const calls: unknown[] = [];
  const navigate = { experimental_openFilePreview: (target: unknown) => { calls.push(target); return true; } } as Navigate;
  assert.equal(openWorkspaceFile(navigate, root, "Docs/report.md"), true);
  assert.deepEqual(calls, [{ target: { kind: "host", hostId: "other-host", path: "/other/project/Docs/report.md" }, location: null }]);
});

test("a declined workspace open does not send a second intent for another target kind", () => {
  const calls: unknown[] = [];
  const navigate = { experimental_openFilePreview: (target: unknown) => { calls.push(target); return false; } } as Navigate;
  assert.equal(openWorkspaceFile(navigate, { ...root, environmentId: "env" }, "report.md"), false);
  assert.deepEqual(calls, [{ target: { kind: "workspace", environmentId: "env", path: "report.md" }, location: null }]);
});

test("chat and tree opening report refusals and thrown errors through the same result", () => {
  const options = { target: { kind: "host" as const, hostId: "host", path: "/report.md" }, location: null };
  const diagnostics: string[] = [];
  assert.equal(openFileTarget(null, options, (line) => diagnostics.push(line)), false);
  assert.equal(openFileTarget({ experimental_openFilePreview: () => false } as unknown as Navigate, options, (line) => diagnostics.push(line)), false);
  assert.equal(openFileTarget({ experimental_openFilePreview: () => { throw new Error("panel unavailable"); } } as unknown as Navigate, options, (line) => diagnostics.push(line)), false);
  assert.equal(diagnostics.length, 3);
  assert.match(diagnostics[1], /false$/);
  assert.match(diagnostics[2], /panel unavailable/);
});
