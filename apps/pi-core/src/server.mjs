// pi-core：对外说 Codex app-server 协议子集（docs/protocols/core-protocol.md），对内驱动 Pi SDK。
// stdout 只出协议帧；日志一律 stderr。
import { createFrameReader } from "./records.mjs";
import { createPiRuntime } from "./pi-adapter.mjs";
import { readInjectedSettings } from "./settings.mjs";
import os from "node:os";
import path from "node:path";

// Keep stdout protocol-pure even if a dependency logs through console.
console.log = console.info = console.debug = (...args) => console.error(...args);

const VERSION = "4.0.0";
const SERVER_INFO = { model: null, models: [], approvalPolicy: "on-request", version: VERSION };
const log = (message) => process.stderr.write(`[pi-core] ${message}\n`);

const defaultDataRoot = process.platform === "win32"
  ? path.join(process.env.APPDATA ?? os.homedir(), "XBuild")
  : `${process.env.HOME}/Library/Application Support/XBuild`;
const dataRoot = process.env.XBUILD_DATA ?? defaultDataRoot;
const settings = readInjectedSettings();

let runtime = null;
try {
  runtime = await createPiRuntime({ dataRoot, settings, notify: (frame) => send(frame), log });
  // 审批请求必须以服务端→客户端请求帧发往 host（此前 sink 从未接上，审批永远超时拒绝）。
  runtime.setServerRequestSink(send);
  SERVER_INFO.model = runtime.providerModel;
  log(`runtime ready (provider configured: ${runtime.providerConfigured})`);
} catch (error) {
  log(`runtime init failed: ${error.message}`);
  // 保持进程可用：协议仍能应答 health / initialize，业务方法返回 CORE 初始化错误。
}

function send(frame) {
  if (!process.stdout.write(JSON.stringify(frame) + "\n")) {
    // 慢速 host：等 pipe drain 再继续读帧，避免无限堆积。
    process.stdin.pause();
    process.stdout.once("drain", () => process.stdin.resume());
  }
}
process.stdout.on("error", (error) => {
  if (error.code === "EPIPE") process.exit(0);
  log(`stdout error: ${error.message}`);
});
const respond = (id, result) => send({ id, result });
const respondError = (id, code, message) => send({ id, error: { code, message } });

let initialized = false;

const reader = createFrameReader(process.stdin, (frame, error) => {
  if (error) {
    log(`bad frame: ${error.message}`);
    return;
  }
  if (!frame || typeof frame !== "object") return;

  // 服务端→客户端请求（审批应答）先于普通请求处理
  if (frame.id !== undefined && frame.method === undefined && runtime?.resolveApproval(frame)) return;

  // 客户端→服务端请求
  if (frame.method !== undefined && frame.id !== undefined) {
    if (!initialized && frame.method !== "initialize") {
      return respondError(frame.id, "NOT_INITIALIZED", "call initialize first");
    }
    switch (frame.method) {
      case "initialize":
        initialized = true;
        log("initialized by host");
        return respond(frame.id, SERVER_INFO);
      case "health":
        return respond(frame.id, { ok: true, version: VERSION });
      default: {
        if (!runtime) {
          return respondError(frame.id, "CORE_INIT_FAILED", "pi runtime failed to initialize; see host logs");
        }
        const handler = Object.hasOwn(runtime, frame.method) ? runtime[frame.method] : undefined;
        if (typeof handler !== "function") {
          return respondError(frame.id, "NOT_IMPLEMENTED", frame.method);
        }
        return Promise.resolve()
          .then(() => handler.call(runtime, frame.params ?? {}))
          .then((result) => respond(frame.id, result))
          .catch((err) => respondError(frame.id, typeof err?.code === "string" ? err.code : "INTERNAL", String(err?.message ?? err)));
      }
    }
  }

  // 通知
  if (frame.method === "initialized") {
    initialized = true;
    return;
  }
  if (frame.method === "settings-updated") {
    // host 在 provider 保存后重启 core；这里只记录。
    log("settings-updated notification (host will restart core)");
    return;
  }
  log(`unknown notification: ${String(frame.method)}`);
});

// host 死亡或关闭 stdin 时优雅退出，避免成为孤儿进程。
process.stdin.on("end", () => {
  reader.end();
  try {
    runtime?.dispose?.();
  } catch {}
  process.exitCode = 0;
  // 兜底：SDK 若持有未清理句柄，5 秒后强制退出。
  setTimeout(() => process.exit(0), 5000).unref();
});
