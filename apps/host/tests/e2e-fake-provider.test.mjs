import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const HOST = fileURLToPath(new URL("../src/main.mjs", import.meta.url));
const ENABLED = process.env.XBUILD_E2E === "1";

function startFakeProvider() {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      requests.push(JSON.parse(body));
      res.writeHead(200, { "content-type": "text/event-stream" });
      const write = (value) => res.write(`data: ${JSON.stringify(value)}\n\n`);
      const base = { id: "chatcmpl-e2e", object: "chat.completion.chunk", created: 1700000000, model: "fake-model" };
      write({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });
      if (requests.length === 1) {
        write({
          ...base,
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                index: 0,
                id: "call_bash_e2e",
                type: "function",
                function: { name: "bash", arguments: JSON.stringify({ command: "node -e \"console.log('xbuild-e2e')\"" }) },
              }],
            },
            finish_reason: null,
          }],
        });
        write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] });
      } else {
        write({ ...base, choices: [{ index: 0, delta: { content: "approval completed" }, finish_reason: null }] });
        write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 } });
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, requests }));
  });
}

async function startHost(dataRoot) {
  const child = spawn(process.execPath, [HOST], {
    env: { ...process.env, XBUILD_DATA: dataRoot },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const ready = await new Promise((resolve, reject) => {
    let output = "";
    let error = "";
    const timer = setTimeout(() => reject(new Error(`host ready timeout\n${output}\n${error}`)), 30000);
    child.stdout.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/XBUILD_READY (.+)\n/);
      if (!match) return;
      clearTimeout(timer);
      resolve(JSON.parse(match[1]));
    });
    child.stderr.on("data", (chunk) => {
      error += chunk;
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`host exited early (${code})\n${output}\n${error}`));
    });
  });

  const ws = new WebSocket(`ws://127.0.0.1:${ready.port}?token=${ready.token}`);
  await new Promise((resolve, reject) => {
    ws.on("open", resolve);
    ws.on("error", reject);
  });
  ws.send(JSON.stringify({ type: "hello", token: ready.token }) + "\n");

  const events = [];
  const waiters = [];
  const pending = new Map();
  let nextId = 1;
  ws.on("message", (data) => {
    for (const line of data.toString().split("\n")) {
      if (!line.trim()) continue;
      const frame = JSON.parse(line);
      if (frame.event !== undefined) {
        const index = waiters.findIndex((waiter) => waiter.predicate(frame.event));
        if (index >= 0) waiters.splice(index, 1)[0].resolve(frame.event);
        else events.push(frame.event);
        continue;
      }
      const settle = pending.get(frame.id);
      if (!settle) continue;
      pending.delete(frame.id);
      settle(frame);
    }
  });

  const call = (action, params = {}) => new Promise((resolve, reject) => {
    const id = nextId++;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout: ${action}`));
    }, 60000);
    pending.set(id, (frame) => {
      clearTimeout(timer);
      if (frame.ok) resolve(frame.result);
      else reject(Object.assign(new Error(frame.error.message), { code: frame.error.code }));
    });
    ws.send(JSON.stringify({ id, action, params }) + "\n");
  });

  const waitEvent = (predicate, timeoutMs = 60000) => {
    const index = events.findIndex(predicate);
    if (index >= 0) return Promise.resolve(events.splice(index, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const waiter = waiters.findIndex((entry) => entry.resolve === resolve);
        if (waiter >= 0) waiters.splice(waiter, 1);
        reject(new Error("event timeout"));
      }, timeoutMs);
      waiters.push({ predicate, resolve: (event) => {
        clearTimeout(timer);
        resolve(event);
      } });
    });
  };

  const close = async () => {
    try { ws.close(); } catch {}
    if (process.platform === "win32" && child.pid) {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
  };
  return { call, waitEvent, close };
}

test("host fake-provider approval turn end to end", { skip: !ENABLED }, async () => {
  const provider = await startFakeProvider();
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "xbuild-e2e-"));
  await fs.mkdir(path.join(dataRoot, "settings"), { recursive: true });
  await fs.writeFile(path.join(dataRoot, "settings", "settings.json"), JSON.stringify({
    provider: { baseUrl: `http://127.0.0.1:${provider.port}`, apiKey: "test-key", model: "fake-model" },
  }));
  const host = await startHost(dataRoot);
  try {
    const ready = await host.waitEvent((event) => event.type === "core-state" && event.state === "ready", 45000);
    assert.equal(ready.state, "ready");

    const boot = await host.call("init");
    assert.equal(boot.connected, true);
    assert.equal(boot.host.platform, process.platform);
    assert.ok(boot.models.some((model) => model.model === "fake-model"));

    const models = await host.call("rpc", { method: "model/list", params: {} });
    assert.ok(models.models.some((model) => model.model === "fake-model"));

    const saved = await host.call("settings", { sidebarPreferences: { groupBy: "custom" } });
    assert.deepEqual(saved.sidebarPreferences, { groupBy: "custom" });
    const read = await host.call("settings");
    assert.deepEqual(read.sidebarPreferences, { groupBy: "custom" });
    assert.equal(read.provider.apiKey, undefined);

    const started = await host.call("rpc", { method: "thread/start", params: { cwd: dataRoot } });
    const threadId = started.thread.id;
    const sidebar = await host.call("sidebar-state", { operation: "metadata", id: threadId, patch: { pinned: true } });
    assert.equal(sidebar.sessionMetadata[threadId].pinned, true);

    await host.call("rpc", {
      method: "turn/start",
      params: { threadId, input: [{ type: "text", text: "run the approved command" }] },
    });

    const approval = await host.waitEvent((event) => event.kind === "request" && event.method === "item/commandExecution/requestApproval", 60000);
    assert.equal(approval.params.command, "node -e \"console.log('xbuild-e2e')\"");
    const answered = await host.call("respond", { id: approval.id, decision: "accept" });
    assert.equal(answered.ok, true);

    const completed = await host.waitEvent((event) => event.method === "turn/completed", 60000);
    assert.equal(completed.params.turn.status, "completed");
    assert.equal(provider.requests.length, 2);
  } finally {
    await host.close();
    provider.server.close();
  }
});
