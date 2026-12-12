// fake provider 端到端：不经 UI，通过协议驱动 pi-core 走完 thread/start → turn/start → 流式回复 → turn/completed。
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVER = fileURLToPath(new URL("../src/server.mjs", import.meta.url));

function startFakeProvider({ chunks, toolCall = null }) {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      received.push(JSON.parse(body));
      res.writeHead(200, { "content-type": "text/event-stream" });
      const write = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      const base = { id: "chatcmpl-1", object: "chat.completion.chunk", created: 1700000000, model: "fake-model" };
      write({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] });
      if (toolCall) {
        write({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: toolCall.id, type: "function", function: { name: toolCall.name, arguments: toolCall.arguments } }] }, finish_reason: null }] });
      }
      for (const text of chunks) {
        write({ ...base, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
      }
      write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: toolCall ? "tool_calls" : "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
      res.write("data: [DONE]\n\n");
      res.end();
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, received }));
  });
}

function startPiCore({ dataRoot, settings }) {
  const child = spawn(process.execPath, [SERVER], {
    env: { ...process.env, XBUILD_DATA: dataRoot, XBUILD_SETTINGS: JSON.stringify(settings) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr.on("data", (chunk) => process.stderr.write(`[pi-core-test] ${chunk.toString("utf8")}`));
  let buffer = "";
  const frames = [];
  const waiters = [];
  child.stdout.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      if (line.trim() === "") continue;
      const frame = JSON.parse(line);
      const waiter = waiters.shift();
      if (waiter) waiter(frame);
      else frames.push(frame);
    }
  });
  const send = (frame) => child.stdin.write(JSON.stringify(frame) + "\n");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const next = () => (frames.length ? Promise.resolve(frames.shift()) : new Promise((resolve) => waiters.push(resolve)));
  // 轮询缓冲区直到谓词命中；不做 Promise.race，避免孤儿 waiter 吞帧。
  const until = async (predicate, timeoutMs = 30000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = frames.findIndex(predicate);
      if (found !== -1) return frames.splice(found, 1)[0];
      if (Date.now() > deadline) throw new Error(`timed out waiting for frame; collected ${JSON.stringify(frames.slice(0, 6))}`);
      await sleep(30);
    }
  };
  return { child, send, next, until };
}

const HANDSHAKE = { id: 1, method: "initialize", params: { clientInfo: { name: "test", title: "Test", version: "0" }, capabilities: {} } };

test("chat loop end to end over the fake provider", async () => {
  const { server, port, received } = await startFakeProvider({ chunks: ["你好", "，", "世界"] });
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "xbuild-flow-"));
  const core = startPiCore({ dataRoot, settings: { provider: { baseUrl: `http://127.0.0.1:${port}`, apiKey: "test-key", model: "fake-model" } } });
  try {
    core.send(HANDSHAKE);
    const info = await core.until((f) => f.id === 1);
    assert.equal(info.result.version, "4.0.0");
    core.send({ method: "initialized", params: {} });

    core.send({ id: 2, method: "thread/start", params: {} });
    const started = await core.until((f) => f.id === 2 || f.method === "thread/started");
    assert.ok(started.result?.thread?.id ?? started.params?.thread?.id, "thread id present");

    core.send({ id: 3, method: "turn/start", params: { threadId: (started.result?.thread ?? started.params?.thread).id, input: [{ type: "text", text: "打个招呼" }] } });
    const accepted = await core.until((f) => f.id === 3);
    assert.ok(accepted.result?.turn, "turn accepted");

    const deltas = [];
    let completed = null;
    const deadline = Date.now() + 30000;
    for (;;) {
      const frame = await core.next();
      if (frame.method === "item/agentMessage/delta") deltas.push(frame.params.delta);
      if (frame.method === "item/started" && frame.params.item.type === "agentMessage") assert.ok(frame.params.itemId ?? frame.params.item.id);
      if (frame.method === "turn/completed") {
        completed = frame;
        break;
      }
      if (Date.now() > deadline) throw new Error("no turn/completed in time");
    }
    assert.equal(completed.params.turn.status, "completed");
    assert.ok(deltas.join("").length > 0, "streaming deltas received");
    assert.ok(received.length >= 1, "provider called");
  } finally {
    core.child.kill();
    server.close();
  }
});

test("resumed history serves paginated turns from the live session", async () => {
  const { server, port } = await startFakeProvider({ chunks: ["history"] });
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "xbuild-history-"));
  const core = startPiCore({ dataRoot, settings: { provider: { baseUrl: `http://127.0.0.1:${port}`, apiKey: "test-key", model: "fake-model" } } });
  try {
    core.send(HANDSHAKE);
    await core.until((f) => f.id === 1);
    core.send({ method: "initialized", params: {} });

    core.send({ id: 10, method: "thread/start", params: { cwd: dataRoot } });
    const started = await core.until((f) => f.id === 10);
    const threadId = started.result.thread.id;

    core.send({ id: 11, method: "turn/start", params: { threadId, input: [{ type: "text", text: "remember this" }] } });
    await core.until((f) => f.id === 11);
    await core.until((f) => f.method === "turn/completed", 30000);

    core.send({ id: 12, method: "thread/resume", params: { threadId } });
    const resumed = await core.until((f) => f.id === 12);
    assert.equal(resumed.result.thread.id, threadId);

    core.send({ id: 13, method: "thread/turns/list", params: { threadId, limit: 25, sortDirection: "desc", itemsView: "full" } });
    const page = await core.until((f) => f.id === 13);
    assert.equal(page.error, undefined, JSON.stringify(page.error));
    assert.ok(Array.isArray(page.result.data), "turn page data");
    assert.ok(page.result.data.length >= 1, "completed turn is returned");
    assert.equal(page.result.data[0].itemsView, "full");
    assert.ok(page.result.data[0].items.some((item) => item.type === "agentMessage" && item.text === "history"));
  } finally {
    core.child.kill();
    server.close();
  }
});

test("provider missing yields explicit PROVIDER_NOT_CONFIGURED", async () => {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "xbuild-noprov-"));
  const core = startPiCore({ dataRoot, settings: {} });
  try {
    core.send(HANDSHAKE);
    await core.until((f) => f.id === 1);
    core.send({ method: "initialized", params: {} });
    core.send({ id: 4, method: "thread/start", params: {} });
    const reply = await core.until((f) => f.id === 4);
    assert.equal(reply.error.code, "PROVIDER_NOT_CONFIGURED");
  } finally {
    core.child.kill();
  }
});
