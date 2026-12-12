// window.desktop 的 Tauri 实现：一条到 host 的本地 WebSocket 承载全部 call / event / terminal。
// 与 OCD electron/preload.cjs 的 API 形状逐一对应；差异点在各处注释标注。
// 协议见 docs/protocols/desktop-actions.md。
import { convertFileSrc } from "@tauri-apps/api/core";
import { createPendingMap, decodeFrames, encodeFrame } from "./frame-protocol.js";

const eventListeners = new Set();
const terminalListeners = new Set();

async function connect() {
  const tauri = globalThis.__TAURI__;
  if (!tauri?.core?.invoke) throw new Error("XBuild desktop bridge: Tauri runtime is not available");
  let info;
  for (let attempt = 0; !info; attempt += 1) {
    try { info = await tauri.core.invoke("host_info"); }
    catch (error) {
      if (attempt >= 59) throw error;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  const { port, token } = info;
  const url = new URL(`ws://127.0.0.1:${port}`);
  url.searchParams.set("token", token);
  const socket = new WebSocket(url);
  const pending = createPendingMap();
  let nextId = 1;
  await new Promise((resolve, reject) => {
    socket.onopen = () => {
      socket.send(encodeFrame({ type: "hello", token }));
      resolve();
    };
    socket.onerror = () => reject(new Error("XBuild desktop bridge: websocket connection failed"));
  });
  socket.onmessage = (event) => {
    for (const frame of decodeFrames(event.data)) {
      if (frame.event !== undefined) {
        for (const listener of eventListeners) listener(frame.event);
      } else if (frame.terminalEvent !== undefined) {
        for (const listener of terminalListeners) listener(frame.terminalEvent);
      } else {
        pending.settle(frame);
      }
    }
  };
  socket.onclose = () => {
    pending.rejectAll(new Error("XBuild desktop bridge: host disconnected"));
    resetConnection();
  };
  return {
    call(action, params) {
      const id = nextId++;
      socket.send(encodeFrame({ id, action, params }));
      return pending.add(id);
    },
    fireAndForget(action, params) {
      socket.send(encodeFrame({ id: 0, action, params }));
    },
  };
}

// 连接在模块加载时立即建立一次。失败不产生未处理拒绝：记录错误，由 call() 在使用时抛出。
let connectionPromise = null;
let connectionError = null;

function resetConnection() {
  connectionPromise = null;
  connectionError = null;
}

function connectOnce() {
  connectionPromise ??= connect().catch((error) => {
    console.error("[xbuild] desktop bridge unavailable:", error.message);
    connectionError = error;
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
    .catch(() => {});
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

// 启动即连接（Tauri 壳把 host_info 准备好之前，invoke 会等壳就绪）。
connectOnce();
