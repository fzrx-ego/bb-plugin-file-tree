import assert from "node:assert/strict";
import { test } from "node:test";
import { filePathFromHref } from "./chat-path-buttons";

test("native preview link target works when its visible label is prose", () => {
  assert.equal(
    filePathFromHref("/example/project/Docs/Единый%20вход/Единый-вход-Разбор-экранов.md"),
    "/example/project/Docs/Единый вход/Единый-вход-Разбор-экранов.md",
  );
  assert.equal(filePathFromHref("file:///tmp/example%20file.md"), "/tmp/example file.md");
  assert.equal(filePathFromHref("https://example.com/file.md"), null);
  assert.equal(filePathFromHref("../../outside.md"), null);
});

test("decodes drive and UNC file URLs while leaving BB, web and relative links to their owner", () => {
  assert.equal(filePathFromHref("file:///C:/"), "C:/");
  assert.equal(filePathFromHref("file:///D:/Моя%20папка/a%23L3.md#L5"), "D:/Моя папка/a#L3.md");
  assert.equal(filePathFromHref("file://Server/Share/Мой%20файл.md"), "\\\\Server\\Share\\Мой файл.md");
  assert.equal(filePathFromHref("file://Server/"), null);
  assert.equal(filePathFromHref("file:///C:/a%5Cb.md"), null);
  assert.equal(filePathFromHref("file:///tmp/a%5Cb.md"), String.raw`/tmp/a\b.md`);
  assert.equal(filePathFromHref("//server/share/file.md"), null);
  assert.equal(filePathFromHref("bb-file://workspace/src/app.ts"), null);
});
