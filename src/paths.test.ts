import assert from "node:assert/strict";
import { test } from "node:test";
import { inside, relativeInput, resolveUnderRoot, rootName } from "./paths";

test("Win32 lexical paths (no Windows OS): root, cross-drive, UNC, and containment", () => {
  assert.equal(relativeInput(String.raw`C:\Repo`, "c:/repo/Src/App.ts"), "Src/App.ts");
  assert.equal(relativeInput("D:/", String.raw`D:\Dir\file.md`), "Dir/file.md");
  assert.equal(relativeInput("D:/", "D:/"), "");
  assert.equal(rootName(String.raw`C:\Repo`), "Repo");
  assert.equal(resolveUnderRoot("D:/", ""), "D:\\");
  assert.equal(inside(String.raw`C:\repo`, String.raw`C:\repo-sibling\f.md`), false);
  assert.equal(relativeInput("D:/Repo", "C:/Repo/file.md"), null);
  for (const value of ["D:notes.md", "D:42", String.raw`\notes.md`, "../notes.md", String.raw`src\..\f.md`]) {
    assert.equal(relativeInput("D:/Repo", value), null);
  }
  assert.equal(relativeInput(String.raw`\\Server\Share`, "//SERVER/SHARE/Dir/report.md"), "Dir/report.md");
  assert.equal(relativeInput(String.raw`\\Server\Share`, "//SERVER/Other/Dir/report.md"), null);
});

test("POSIX relative paths preserve a literal backslash and guard path escapes", () => {
  assert.equal(relativeInput("/repo", String.raw`docs/a\b.md`), String.raw`docs/a\b.md`);
  assert.equal(resolveUnderRoot("/repo", String.raw`docs/a\b.md`), String.raw`/repo/docs/a\b.md`);
  assert.equal(relativeInput("/repo", String.raw`D:\docs\file.md`), null);
  assert.equal(relativeInput("/repo", "../escape"), null);
});
