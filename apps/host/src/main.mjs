// xbuild-host：桌面服务唯一所有者。stdout 只出就绪帧；日志一律 stderr。
import os from "node:os";
import path from "node:path";
import { createBroadcastHub, startWsServer } from "./ws.js";
import { createDispatcher } from "./dispatcher.mjs";
import { createSettingsStore } from "./settings-store.mjs";
import { startCoreManager } from "./core-manager.mjs";
import { registerHandlers } from "./handlers/index.mjs";

const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 19)) {
  process.stderr.write(`XBuild host requires Node >= 22.19, found ${process.versions.node}\n`);
  process.exit(1);
}

const defaultDataRoot = process.platform === "win32"
  ? path.join(process.env.APPDATA ?? os.homedir(), "XBuild")
  : `${process.env.HOME}/Library/Application Support/XBuild`;
const dataRoot = process.env.XBUILD_DATA ?? defaultDataRoot;
const log = (message) => process.stderr.write(`${message}\n`);

const hub = createBroadcastHub();
// core 事件 → renderer 事件形状：协议通知用 kind:"notification"（与 OCD 桥一致），其余原样。
const coreBroadcast = (event) => {
  if (event?.type === "core-event") hub.broadcast({ kind: "notification", method: event.method, params: event.params });
  else hub.broadcast(event);
};

const settings = createSettingsStore(dataRoot);
let coreServerRequestSink = null;
const coreManager = await startCoreManager({
  dataRoot,
  settings,
  broadcast: coreBroadcast,
  log,
  onServerRequest: (message) => coreServerRequestSink?.(message),
});
const handlers = await registerHandlers({ settings, coreManager, broadcast: (event) => hub.broadcast(event), setCoreServerRequestSink: (fn) => (coreServerRequestSink = fn) });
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
});

process.stdout.write(`XBUILD_READY ${JSON.stringify({ port: server.port, token: server.token })}\n`);

const shutdown = () => {
  coreManager.stop();
  server.close().finally(() => process.exit(0));
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
