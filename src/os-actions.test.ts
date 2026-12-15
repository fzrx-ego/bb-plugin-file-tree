import assert from "node:assert/strict";
import { test } from "node:test";
import { windowsAction } from "./os-actions";

test("Windows desktop process inputs preserve literal path data (argv/env only)", () => {
  const name = "D:\\Моя папка\\it's & ; [doc].txt";
  for (const action of ["open", "copy"] as const) {
    const command = windowsAction(action, name);
    assert.equal(command.file, "powershell.exe");
    assert.equal(command.env?.BB_FILE_TREE_ACTION_PATH, name);
    assert.equal(command.args.at(-2), "-Command");
    assert.match(command.args.at(-1)!, /-LiteralPath \$env:BB_FILE_TREE_ACTION_PATH -ErrorAction Stop$/u);
    assert.ok(!command.args.join(" ").includes(name));
  }
  assert.deepEqual(windowsAction("reveal", name), { file: "explorer.exe", args: [`/select,${name}`] });
});
