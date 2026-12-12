import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { classifyRendererAction } from "../src/action-compat.mjs";

const RENDERER_SRC = fileURLToPath(new URL("../../desktop/src/", import.meta.url));

function rendererFiles(dir = RENDERER_SRC) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === "generated" || entry.name === "shim") continue;
      files.push(...rendererFiles(path.join(dir, entry.name)));
      continue;
    }
    if (/\.(mjs|js|jsx|ts|tsx)$/.test(entry.name)) files.push(path.join(dir, entry.name));
  }
  return files;
}

// Static renderer calls: call("action", ...). Generated/vendor chunks are
// excluded because they are not maintained call sites.
export function rendererCallActions() {
  const actions = new Set();
  for (const file of rendererFiles()) {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
      for (const match of line.matchAll(/(?<![\w.$])call\s*\(\s*(["'`])([^"'`$]+)\1/g)) actions.add(match[2]);
    }
  }
  return [...actions].sort();
}

test("every static renderer call action is implemented or explicitly degradable", () => {
  const actions = rendererCallActions();
  assert.ok(actions.length > 100, `expected a broad renderer surface, found ${actions.length} actions`);
  for (const required of ["init", "rpc", "settings", "sidebar-state", "respond", "session-action"]) {
    assert.ok(actions.includes(required), `renderer call audit missed ${required}`);
  }
  const missing = actions.filter((action) => !classifyRendererAction(action));
  assert.deepEqual(missing, [], `unclassified renderer actions: ${missing.join(", ")}`);
});

test("dynamic startup and fire-and-forget actions are explicitly degradable", () => {
  const dynamic = [
    "default-browser-name", "dictation", "file-edit-dirty", "render-error",
    "split-menu-state", "task-proposals", "window-layout",
    "terminal:hello", "terminal:create", "terminal:attach", "terminal:wait", "terminal:run",
    "terminal:adopt", "terminal:close", "terminal:rename", "terminal:restart", "terminal:resize",
    "terminal:detach", "terminal:clear", "terminal:paths", "terminal:probe", "terminal:ready",
  ];
  const missing = dynamic.filter((action) => !classifyRendererAction(action));
  assert.deepEqual(missing, [], `unclassified dynamic actions: ${missing.join(", ")}`);
});
