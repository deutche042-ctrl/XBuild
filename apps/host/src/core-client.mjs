// host → pi-core 的 stdio JSONL 客户端：握手、请求关联、超时、事件转发。
// 帧格式见 docs/protocols/core-protocol.md。
import { spawn } from "node:child_process";
import { createFrameReader } from "./records.mjs";

export function startCoreClient({ command, args, env = {}, onServerRequest, broadcast, log = () => {} }) {
  let nextId = 1;
  let disposed = false;
  let spawnFailed = false;
  /** @type {Map<string, {resolve, reject, timer}>} */
  const pending = new Map();

  const child = spawn(command, args, {
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  const rejectPending = (error) => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    pending.clear();
  };

  child.on("error", (error) => {
    spawnFailed = true;
    log(`[pi-core] spawn failed: ${error.message}`);
    rejectPending(Object.assign(error, { code: error.code ?? "CORE_SPAWN_FAILED" }));
    broadcast?.({ type: "core-state", state: "exited", code: null, error: error.message });
  });
  child.stdin.on("error", (error) => {
    log(`[pi-core] stdin error: ${error.message}`);
    rejectPending(Object.assign(error, { code: "CORE_STDIN_ERROR" }));
  });
  child.stderr.on("data", (chunk) => log(`[pi-core] ${chunk.toString("utf8")}`.trimEnd()));

  const reader = createFrameReader(child.stdout, (frame, error) => {
    if (error) {
      log(`[pi-core] bad protocol frame: ${error.message}`);
      return;
    }
    if (!frame || typeof frame !== "object") return;

    // 服务端→客户端请求（审批等）：交给上层处理，由上层负责回帧。
    if (frame.method !== undefined && frame.id !== undefined) {
      onServerRequest?.(frame);
      return;
    }
    // 响应：按 id 关联
    if (frame.id !== undefined) {
      const entry = pending.get(String(frame.id));
      if (!entry) return;
      pending.delete(String(frame.id));
      clearTimeout(entry.timer);
      if (frame.error) {
        const err = new Error(frame.error.message || JSON.stringify(frame.error));
        err.code = frame.error.code;
        err.data = frame.error.data;
        entry.reject(err);
      } else {
        entry.resolve(frame.result);
      }
      return;
    }
    // 通知 → 广播给 renderer
    if (frame.method !== undefined) {
      broadcast?.({ type: "core-event", method: frame.method, params: frame.params });
    }
  });

  child.on("close", (code) => {
    reader.end();
    if (disposed) return;
    rejectPending(Object.assign(new Error(`core exited (${code ?? "signal"})`), { code: "CORE_EXITED" }));
    broadcast?.({ type: "core-state", state: "exited", code });
  });

  const writeFrame = (frame) => {
    if (disposed || spawnFailed || !child.stdin.writable) {
      throw Object.assign(new Error("core is not running"), { code: "CORE_UNAVAILABLE" });
    }
    child.stdin.write(JSON.stringify(frame) + "\n");
  };

  const request = (method, params, timeoutMs = 120000) => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      if (disposed || spawnFailed || !child.stdin.writable) {
        reject(Object.assign(new Error("core is not running"), { code: "CORE_UNAVAILABLE" }));
        return;
      }
      const timer = setTimeout(() => {
        pending.delete(String(id));
        reject(Object.assign(new Error(`core timeout: ${method}`), { code: "CORE_TIMEOUT" }));
      }, timeoutMs);
      pending.set(String(id), { resolve, reject, timer });
      try {
        child.stdin.write(JSON.stringify({ id, method, params: params ?? {} }) + "\n");
      } catch (error) {
        clearTimeout(timer);
        pending.delete(String(id));
        reject(error);
      }
    });
  };

  const start = async ({ initializeTimeoutMs = 30000 } = {}) => {
    const serverInfo = await request(
      "initialize",
      { clientInfo: { name: "xbuild_host", title: "XBuild", version: "4.0.0" }, capabilities: { experimentalApi: true } },
      initializeTimeoutMs,
    );
    writeFrame({ method: "initialized", params: {} });
    return serverInfo;
  };

  return {
    request,
    notify(method, params) {
      if (disposed) return;
      try {
        writeFrame({ method, params: params ?? {} });
      } catch {}
    },
    start,
    // 服务端→客户端请求（审批）的应答帧：{id, result}
    respondToServerRequest(id, result) {
      if (disposed) return false;
      try {
        writeFrame({ id, result });
        return true;
      } catch {
        return false;
      }
    },
    stop() {
      if (disposed) return;
      disposed = true;
      rejectPending(Object.assign(new Error("core stopped"), { code: "CORE_STOPPED" }));
      try {
        child.stdin.end();
      } catch {}
      // Windows 上 child.kill() 只杀单个进程；pi-core 的工具子进程需要整棵进程树。
      if (process.platform === "win32" && child.pid) {
        try {
          spawn("taskkill", ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true })
            .on("error", () => {
              try {
                child.kill();
              } catch {}
            });
          return;
        } catch {}
      }
      try {
        child.kill();
      } catch {}
    },
    get alive() {
      return !disposed && !spawnFailed && child.exitCode === null && child.signalCode === null;
    },
  };
}
