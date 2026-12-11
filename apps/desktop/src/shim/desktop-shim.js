// window.desktop 的 Tauri 实现：一条到 host 的本地 WebSocket 承载全部 call / event / terminal。
// 与 OCD electron/preload.cjs 的 API 形状逐一对应；差异点在各处注释标注。
// 协议见 docs/protocols/desktop-actions.md。
import { convertFileSrc } from "@tauri-apps/api/core";
import { createPendingMap, decodeFrames, encodeFrame } from "./frame-protocol.js";

const eventListeners = new Set();
const terminalListeners = new Set();

const HOST_INFO_RETRY = { attempts: 60, baseMs: 200, maxMs: 2000 };

function broadcastLocal(event) {
  for (const listener of [...eventListeners]) {
    try {
      listener(event);
    } catch (error) {
      console.error("[xbuild] event listener failed:", error);
    }
  }
}

// host_info 在 host 打印 ready 帧之前会返回 "host is not ready"：退避重试而不是永久缓存失败。
async function hostInfo(tauri) {
  let lastError = null;
  for (let attempt = 0; attempt < HOST_INFO_RETRY.attempts; attempt += 1) {
    try {
      return await tauri.core.invoke("host_info");
    } catch (error) {
      lastError = error;
      const delay = Math.min(HOST_INFO_RETRY.maxMs, HOST_INFO_RETRY.baseMs * 2 ** Math.min(attempt, 4));
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError ?? new Error("XBuild desktop bridge: host is not ready");
}

async function connect() {
  const tauri = globalThis.__TAURI__;
  if (!tauri?.core?.invoke) throw new Error("XBuild desktop bridge: Tauri runtime is not available");
  const { port, token } = await hostInfo(tauri);
  // URL 不带 token：host 以首帧 hello 为准（ws.js 允许缺省 URL token，错误 token 仍拒绝）。
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  const pending = createPendingMap();
  let nextId = 1;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        socket.close();
      } catch {}
      reject(new Error("XBuild desktop bridge: websocket open timed out"));
    }, 10_000);
    socket.onopen = () => {
      clearTimeout(timer);
      socket.send(encodeFrame({ type: "hello", token }));
      resolve();
    };
    socket.onerror = () => {
      clearTimeout(timer);
      try {
        socket.close();
      } catch {}
      reject(new Error("XBuild desktop bridge: websocket connection failed"));
    };
  });
  socket.onmessage = (event) => {
    let frames;
    try {
      frames = decodeFrames(event.data);
    } catch (error) {
      console.error("[xbuild] bad frame from host:", error);
      return;
    }
    for (const frame of frames) {
      if (frame.event !== undefined) {
        broadcastLocal(frame.event);
      } else if (frame.terminalEvent !== undefined) {
        for (const listener of [...terminalListeners]) {
          try {
            listener(frame.terminalEvent);
          } catch (error) {
            console.error("[xbuild] terminal listener failed:", error);
          }
        }
      } else {
        pending.settle(frame);
      }
    }
  };
  socket.onclose = () => {
    pending.rejectAll(Object.assign(new Error("XBuild desktop bridge: host disconnected"), { code: "HOST_DISCONNECTED" }));
    if (everConnected) broadcastLocal({ kind: "connection", connected: false });
    resetConnection();
    scheduleReconnect();
  };
  everConnected = true;
  return {
    call(action, params) {
      // send on CLOSING/CLOSED is silently discarded; never leave the caller pending forever.
      if (socket.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error("XBuild desktop bridge: host disconnected"));
      }
      const id = nextId++;
      const result = pending.add(id);
      try {
        socket.send(encodeFrame({ id, action, params }));
      } catch (error) {
        pending.settle({ id, ok: false, error: { code: "SOCKET", message: String(error?.message ?? error) } });
      }
      return result;
    },
    fireAndForget(action, params) {
      if (socket.readyState !== WebSocket.OPEN) return;
      socket.send(encodeFrame({ id: 0, action, params }));
    },
  };
}

// 连接在模块加载时立即建立一次。失败不产生未处理拒绝：记录错误，由 call() 在使用时抛出。
let connectionPromise = null;
let connectionError = null;
let everConnected = false;
let reconnectTimer = null;
let reconnectDelayMs = 500;

function resetConnection() {
  connectionPromise = null;
  connectionError = null;
}

function scheduleReconnect() {
  if (reconnectTimer !== null) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectOnce().then((connection) => {
      if (connection) {
        reconnectDelayMs = 500;
        if (everConnected) broadcastLocal({ kind: "connection", connected: true });
      } else {
        reconnectDelayMs = Math.min(reconnectDelayMs * 2, 15000);
        scheduleReconnect();
      }
    });
  }, reconnectDelayMs);
}

function connectOnce() {
  connectionPromise ??= connect().catch((error) => {
    console.error("[xbuild] desktop bridge unavailable:", error.message);
    connectionError = error;
    connectionPromise = null; // 失败不缓存：后续调用可以重试
    return null;
  });
  return connectionPromise;
}

async function getConnection() {
  const connection = await connectOnce();
  if (connection) return connection;
  throw connectionError ?? new Error("XBuild desktop bridge: not connected");
}

const call = (action, params) => getConnection().then((c) => c.call(action, params));
const fireAndForget = (action, params) => {
  getConnection()
    .then((c) => c.fireAndForget(action, params))
    .catch((error) => console.warn(`[xbuild] dropped ${action}:`, error?.message ?? error));
};

window.desktop = {
  call,
  getDefaultBrowserName: () => call("default-browser-name").catch(() => null),
  // 差异 1：无同步首帧桥（OCD 用 ipcRenderer.sendSync）。null 让渲染层走 media-query 兜底，
  // 与 OCD preload 注释里的失败约定一致。
  appearance: null,
  setFileEditDirty: (paths) => fireAndForget("file-edit-dirty", { paths }),
  onFileAutosaveFlush: (handler) => {
    const listener = (event) => {
      if (event?.type !== "file-autosave-flush") return;
      Promise.resolve()
        .then(() => handler(event.token))
        .finally(() => fireAndForget("file-autosave-flushed", { token: event.token }))
        .catch(() => {});
    };
    eventListeners.add(listener);
    return () => eventListeners.delete(listener);
  },
  // 差异 3：Tauri 拖放事件的路径由 Rust 侧接线后提供；当前返回空串（拖放附件受限，M1 已知限制）。
  pathForFile: (file) => file?.path ?? "",
  // 差异 2：本地媒体走 Tauri asset 协议（同步构造 URL），对应 OCD 的 claude-media://。
  mediaUrl: (filePath) => (typeof filePath === "string" && filePath !== "" ? convertFileSrc(filePath) : null),
  onEvent: (handler) => {
    eventListeners.add(handler);
    return () => eventListeners.delete(handler);
  },
  terminal: {
    call: (op, params) => call(`terminal:${String(op)}`, params ?? {}),
    write: (id, data) => {
      if (typeof id === "string" && typeof data === "string") fireAndForget("terminal:write", { id, data });
    },
    onEvent: (handler) => {
      terminalListeners.add(handler);
      return () => terminalListeners.delete(handler);
    },
  },
};
window.desktopBootFeatures = { chatIn3p: { status: "supported" } };

// 启动即连接（host_info 在 host 就绪前会失败，hostInfo() 内部退避重试）。
connectOnce();
