// core 生命周期唯一所有者（spec §6）：拉起 pi-core、健康检查、崩溃退避重启。
import { fileURLToPath } from "node:url";
import path from "node:path";
import { startCoreClient } from "./core-client.mjs";

const MAX_BACKOFF_MS = 30000;

const PI_CORE_ENTRY = fileURLToPath(new URL("../../pi-core/src/server.mjs", import.meta.url));

export function startCoreManager({ dataRoot, settings, broadcast, log = () => {}, onServerRequest }) {
  let client = null;
  let generation = 0;
  let stopped = false;
  let restartTimer = null;
  const readyWaiters = [];
  let pollExit = null;
  let currentState = "starting";

  const clearRestartTimer = () => {
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
  };
  const clearPoll = () => {
    if (pollExit) {
      clearInterval(pollExit);
      pollExit = null;
    }
  };

  const spawnCore = (attempt) => {
    if (stopped) return;
    clearRestartTimer();
    clearPoll();
    generation += 1;
    broadcast({ type: "core-state", state: "starting", generation, attempt });
    currentState = "starting";
    const next = startCoreClient({
      command: process.execPath,
      args: [PI_CORE_ENTRY],
      env: {
        XBUILD_DATA: dataRoot,
        // 只注入 pi-core 需要的 provider 段：避免 Windows 环境块 32K 上限，也少暴露无关设置。
        XBUILD_SETTINGS: JSON.stringify({ provider: settings.readSync()?.provider ?? {} }),
        // 让 SDK 的全局辅助路径（工具二进制、日志）落在应用数据目录而不是 ~/.pi。
        PI_CODING_AGENT_DIR: path.join(dataRoot, "pi-agent"),
      },
      broadcast,
      log,
      onServerRequest,
    });
    client = next;
    // ready = 握手（initialize/initialized）完成；随后的健康检查失败会触发重启，
    // 所以状态序列可能是 starting → ready → crashed → starting → ready（如实反映现实）。
    next
      .start()
      .then(() => {
        if (stopped || client !== next) return;
        broadcast({ type: "core-state", state: "ready", generation });
        currentState = "ready";
        for (const resolve of readyWaiters.splice(0)) resolve();
        return next.request("health", {}, 15000);
      })
      .catch((error) => {
        if (stopped || client !== next) return;
        log(`[core-manager] core failed to become ready: ${error.message}`);
        next.stop();
        scheduleRestart(attempt + 1, error);
      });
    // 进程退出（含崩溃）：由 exit 事件驱动重启
    pollExit = setInterval(() => {
      if (stopped || client !== next) {
        clearPoll();
        return;
      }
      if (!next.alive) {
        clearPoll();
        // exit 事件已广播 core-state exited；这里只负责重启
        scheduleRestart(attempt + 1, null);
      }
    }, 500);
  };

  const scheduleRestart = (attempt, error) => {
    if (stopped || restartTimer) return;
    const delay = Math.min(1000 * 2 ** Math.min(attempt, 5), MAX_BACKOFF_MS);
    broadcast({ type: "core-state", state: "crashed", restartInMs: delay, error: error?.message ?? null });
    currentState = "crashed";
    restartTimer = setTimeout(() => {
      restartTimer = null;
      spawnCore(attempt);
    }, delay);
  };

  spawnCore(0);

  return {
    request(method, params, timeoutMs) {
      if (stopped || !client?.alive) {
        return Promise.reject(Object.assign(new Error("core is not running"), { code: "CORE_UNAVAILABLE" }));
      }
      return client.request(method, params, timeoutMs);
    },
    waitUntilReady(timeoutMs = 30000) {
      if (stopped) return Promise.reject(Object.assign(new Error("core manager stopped"), { code: "CORE_STOPPED" }));
      if (currentState === "ready" && client?.alive) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = readyWaiters.indexOf(onReady);
          if (index >= 0) readyWaiters.splice(index, 1);
          reject(Object.assign(new Error("core ready timeout"), { code: "CORE_READY_TIMEOUT" }));
        }, timeoutMs);
        const onReady = () => {
          clearTimeout(timer);
          resolve();
        };
        readyWaiters.push(onReady);
      });
    },
    notify(method, params) {
      client?.notify(method, params);
    },
    /** 服务端→客户端请求（审批）的应答帧 */
    respondToServerRequest(id, result) {
      if (stopped || !client?.alive) return false;
      return client.respondToServerRequest(id, result) === true;
    },
    /** 重启 core（provider 配置变更后用）；不影响其他桌面服务。 */
    restart() {
      if (stopped) return Promise.resolve();
      clearRestartTimer();
      client?.stop();
      spawnCore(0);
      return new Promise((resolve) => readyWaiters.push(resolve));
    },
    stop() {
      stopped = true;
      currentState = "stopped";
      clearRestartTimer();
      clearPoll();
      client?.stop();
      for (const resolve of readyWaiters.splice(0)) resolve();
    },
  };
}
