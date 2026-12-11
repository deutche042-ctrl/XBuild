// 真实进程 E2E：启动 host（会拉起 pi-core 子进程），WS 客户端走 init / rpc / settings。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";

const HOST = fileURLToPath(new URL("../src/main.mjs", import.meta.url));

async function startHost() {
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "xbuild-host-"));
  const child = spawn(process.execPath, [HOST], {
    env: { ...process.env, XBUILD_DATA: dataRoot },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const readyLine = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("host ready timeout")), 20000);
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      const match = buffer.match(/XBUILD_READY (.+)\n/);
      if (match) {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        resolve(JSON.parse(match[1]));
      }
    };
    child.stdout.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`host exited early (${code})`));
    });
  });
  const ws = new WebSocket(`ws://127.0.0.1:${readyLine.port}?token=${readyLine.token}`);
  await new Promise((resolve, reject) => {
    ws.on("open", resolve);
    ws.on("error", reject);
  });
  ws.send(JSON.stringify({ type: "hello", token: readyLine.token }) + "\n");
  let nextId = 1;
  const pending = new Map();
  const events = [];
  ws.on("message", (data) => {
    for (const line of data.toString().split("\n")) {
      if (line.trim() === "") continue;
      const frame = JSON.parse(line);
      if (frame.event !== undefined) {
        events.push(frame.event);
        continue;
      }
      const entry = pending.get(frame.id);
      if (!entry) continue;
      pending.delete(frame.id);
      entry(frame);
    }
  });
  const call = (action, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => reject(new Error(`timeout: ${action}`)), 60000);
      pending.set(id, (frame) => {
        clearTimeout(timer);
        frame.ok ? resolve(frame.result) : reject(Object.assign(new Error(frame.error.message), { code: frame.error.code }));
      });
      ws.send(JSON.stringify({ id, action, params }) + "\n");
    });
  const close = async () => {
    ws.close();
    // Windows: child.kill() is TerminateProcess and leaves the pi-core grandchild behind.
    if (process.platform === "win32" && child.pid) {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill();
    }
  };
  return { child, dataRoot, call, events, close };
}

test("host boots with real core; init/rpc/settings flow works over the bridge", async () => {
  const host = await startHost();
  try {
    const boot = await host.call("init", {});
    assert.equal(typeof boot.connected, "boolean");
    assert.equal(boot.host.platform, process.platform);
    assert.ok(Array.isArray(boot.models));
    // 未配置 provider：model/list 为空，但 rpc 白名单内方法可达
    const models = await host.call("rpc", { method: "model/list", params: {} });
    assert.ok(Array.isArray(models.models));
    // 白名单外方法被拒
    await assert.rejects(() => host.call("rpc", { method: "account/sendAddCreditsNudgeEmail", params: {} }), (error) => error.code === "UNSUPPORTED_METHOD");
    // 设置读写 + provider 保存触发 core 重启
    const saved = await host.call("settings", { provider: { baseUrl: "http://127.0.0.1:1", model: "m", apiKey: "k" } });
    assert.equal(saved.ok, true);
    const read = await host.call("settings", {});
    assert.equal(read.provider.hasApiKey, true);
    assert.equal(read.provider.model, "m");
  } finally {
    await host.close();
  }
});
