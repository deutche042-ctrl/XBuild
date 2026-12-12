// xbuild-host：桌面服务唯一所有者。stdout 只出就绪帧；日志一律 stderr。
import { createBroadcastHub, startWsServer } from "./ws.js";
import { createDispatcher } from "./dispatcher.mjs";
import { createSettingsStore } from "./settings-store.mjs";
import { startCoreManager } from "./core-manager.mjs";
import { registerHandlers } from "./handlers/index.mjs";
import os from "node:os";
import path from "node:path";

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 19)) {
  process.stderr.write(`XBuild host requires Node >= 22.19, found ${process.versions.node}\n`);
  process.exit(1);
}

// 日志兜底：GUI 宿主里 stderr 可能无效，写入失败绝不能拖垮 host。
const log = (message) => {
  try {
    process.stderr.write(`${message}\n`);
  } catch {}
};
process.stderr.on("error", () => {});

const defaultDataRoot =
  process.platform === "win32"
    ? path.join(process.env.APPDATA || os.homedir(), "XBuild")
    : process.platform === "darwin"
      ? path.join(os.homedir(), "Library", "Application Support", "XBuild")
      : path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "XBuild");
const dataRoot = path.resolve(process.env.XBUILD_DATA || defaultDataRoot);

const hub = createBroadcastHub();
// core 事件 → renderer 事件形状：协议通知用 kind:"notification"（与 OCD 桥一致），其余原样。
let coreLifecycleSink = null;
let latestCoreState = null;
const coreBroadcast = (event) => {
  if (event?.type === "core-state") latestCoreState = event;
  coreLifecycleSink?.(event);
  if (event?.type === "core-event") hub.broadcast({ kind: "notification", method: event.method, params: event.params });
  else hub.broadcast(event);
};

const settings = createSettingsStore(dataRoot);
let coreServerRequestSink = null;
const queuedServerRequests = [];
const coreManager = await startCoreManager({
  dataRoot,
  settings,
  broadcast: coreBroadcast,
  log,
  onServerRequest: (message) => {
    if (coreServerRequestSink) coreServerRequestSink(message);
    else queuedServerRequests.push(message);
  },
});
const { handlers, onCoreState } = await registerHandlers({
  settings,
  coreManager,
  broadcast: (event) => hub.broadcast(event),
  setCoreServerRequestSink: (fn) => {
    coreServerRequestSink = fn;
    for (const message of queuedServerRequests.splice(0)) fn(message);
  },
});
coreLifecycleSink = onCoreState;
const dispatcher = createDispatcher({ handlers, log });

// dispatcher 返回 {ok,result|error} 信封；WS 层需要的是 result 或抛错。
const invoke = async (action, params) => {
  const envelope = await dispatcher.call(action, params, {});
  if (!envelope.ok) throw Object.assign(new Error(envelope.error.message), { code: envelope.error.code });
  return envelope.result;
};

const server = await startWsServer({
  port: 0,
  token: crypto.randomUUID(),
  onCall: invoke,
  onFireAndForget: (action, params) => {
    invoke(action, params).catch((error) => log(`[host] fire-and-forget ${action} failed: ${error.message}`));
  },
  broadcastHub: hub,
  onClientReady: (send) => {
    if (latestCoreState) send(latestCoreState);
  },
});

process.stdout.write(`XBUILD_READY ${JSON.stringify({ port: server.port, token: server.token })}\n`);

let shuttingDown = false;
const shutdown = () => {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    coreManager.stop();
  } catch {}
  server.close().finally(() => process.exit(0));
};
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP", "SIGBREAK"]) process.on(signal, shutdown);
// Windows 的 TerminateProcess 不派发信号：监视父进程是否存在作为兜底。
const parentWatch = setInterval(() => {
  try {
    process.kill(process.ppid, 0);
  } catch {
    shutdown();
  }
}, 2000);
parentWatch.unref();
process.on("unhandledRejection", (reason) => log(`[host] unhandled rejection: ${reason?.stack ?? reason}`));
process.on("uncaughtException", (error) => {
  log(`[host] uncaught exception: ${error?.stack ?? error}`);
  shutdown();
});
