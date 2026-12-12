// agent 相关 desktop actions：rpc 白名单透传、审批 ledger、会话列表、init 快照。
// 契约：docs/protocols/desktop-actions.md 与 docs/protocols/core-protocol.md。
import os from "node:os";
import { randomUUID } from "node:crypto";
import { desktopStateOf, publicSettingsOf } from "./settings.mjs";

// renderer 可透传的 core 方法白名单（docs/protocols/core-protocol.md M1 节）。
const ALLOWED_CORE_METHODS = new Set([
  "thread/start",
  "thread/resume",
  "thread/read",
  "thread/list",
  "thread/name/set",
  "thread/archive",
  "thread/unarchive",
  "thread/delete",
  "turn/start",
  "turn/steer",
  "turn/interrupt",
  "thread/turns/list",
  "thread/items/list",
  "model/list",
  "account/read",
  "account/rateLimits/read",
  "account/usage/read",
  "configRequirements/read",
]);

// host 侧审批 ledger（等价 OCD approval-transport.cjs 的 M1 子集）：
// 注册 core 的服务端→客户端请求，广播为 kind:"request" 事件，并在应答后移除。
function createApprovalLedger({ broadcast }) {
  const pending = new Map();
  let revision = 0;
  const connectionId = randomUUID();
  const CONNECTION_EPOCH = 1;
  const snapshot = () => ({
    connectionId,
    connectionEpoch: CONNECTION_EPOCH,
    pending: [...pending.values()].map((entry) => ({
      id: entry.request.id,
      method: entry.request.method,
      params: entry.request.params,
      bridgeApproval: entry.identity,
      approvalRevision: entry.approvalRevision,
    })),
  });
  return {
    CONNECTION_EPOCH,
    snapshot,
    register(message) {
      const identity = { connectionId, instanceId: randomUUID() };
      const entry = {
        request: message,
        identity,
        approvalRevision: ++revision,
      };
      pending.set(message.id, entry);
      broadcast({ ...message, kind: "request", bridgeApproval: identity, approvalConnectionEpoch: CONNECTION_EPOCH, approvalRevision: entry.approvalRevision, approvalSnapshot: snapshot() });
    },
    peek(frame) {
      return pending.get(frame.id) ?? null;
    },
    /** renderer 的 respond 应答：返回要发给 core 的 entry；不存在返回 null */
    take(frame) {
      const entry = pending.get(frame.id);
      if (!entry) return null;
      pending.delete(frame.id);
      return entry;
    },
    clear() {
      pending.clear();
    },
  };
}

export function createAgentHandlers({ coreManager, settings, broadcast = () => {}, log = () => {} }) {
  const ledger = createApprovalLedger({ broadcast });

  const coreRequest = (method, params, timeoutMs = 120000) => coreManager.request(method, params, timeoutMs);

  const threadRow = (thread, { added = false } = {}) => ({
    id: thread.id,
    name: typeof thread.name === "string" && thread.name !== "" ? thread.name : null,
    preview: typeof thread.preview === "string" ? thread.preview.slice(0, 300) : "",
    cwd: typeof thread.cwd === "string" ? thread.cwd : "",
    updatedAt: Number(thread.updatedAt) || null,
    createdAt: Number(thread.createdAt) || null,
    cliVersion: null,
    importedFrom: null,
    added,
  });

  const handlers = {
    async rpc(p) {
      if (typeof p?.method !== "string" || !ALLOWED_CORE_METHODS.has(p.method)) {
        throw Object.assign(new Error("Unsupported operation."), { code: "UNSUPPORTED_METHOD" });
      }
      return coreRequest(p.method, p.params ?? {});
    },

    async interrupt(p) {
      return coreRequest("turn/interrupt", { threadId: p.threadId, turnId: p.turnId });
    },

    async steer(p) {
      return coreRequest("turn/steer", { threadId: p.threadId, input: p.input ?? p.message ?? p.text ?? "" });
    },

    async respond(p) {
      const entry = ledger.peek(p);
      if (!entry) {
        throw Object.assign(new Error("This request is no longer waiting."), { code: "INVALID_RESPONSE" });
      }
      // renderer 决策（accept/decline/cancel/acceptForSession）原样透传给 pi-core 审批门
      const delivered = coreManager.respondToServerRequest(entry.request.id, { decision: p.decision ?? "decline" });
      ledger.take(p);
      if (!delivered) {
        throw Object.assign(new Error("core is not running"), { code: "CORE_UNAVAILABLE" });
      }
      return { ok: true };
    },

    async "resume-sessions"(p) {
      const params = { limit: 50, sortKey: "updated_at" };
      if (typeof p?.cursor === "string" && p.cursor) params.cursor = p.cursor;
      if (typeof p?.searchTerm === "string" && p.searchTerm.trim()) params.searchTerm = p.searchTerm.trim().slice(0, 200);
      if (typeof p?.cwd === "string" && p.cwd) params.cwd = p.cwd;
      const result = await coreRequest("thread/list", params, 30000);
      const data = (Array.isArray(result?.data) ? result.data : []).filter((thread) => thread && typeof thread.id === "string" && !thread.archived).map((thread) => threadRow(thread));
      return { data, nextCursor: typeof result?.nextCursor === "string" ? result.nextCursor : null };
    },

    async "session-rail-meta"() {
      return {};
    },

    async "session-action"(p = {}) {
      if (p.operation !== "fork") {
        throw Object.assign(new Error(`Unsupported session operation: ${String(p.operation)}`), { code: "UNSUPPORTED_OPERATION" });
      }
      if (typeof p.threadId !== "string" || p.threadId === "") {
        throw Object.assign(new Error("threadId is required"), { code: "INVALID_PARAMS" });
      }
      const original = await coreRequest("thread/read", { threadId: p.threadId, includeTurns: false }, 30000);
      const cwd = typeof original?.thread?.cwd === "string" ? original.thread.cwd : undefined;
      const started = await coreRequest("thread/start", cwd ? { cwd } : {}, 30000);
      return {
        thread: threadRow(started.thread),
        sessionMetadata: {
          forkedFrom: p.threadId,
          ...(cwd ? { originCwd: cwd } : {}),
        },
        warning: "Fork created as a new Pi session; the upstream Pi SDK does not expose transcript forking.",
      };
    },

    async init() {
      let connected = false;
      let models = [];
      let error = null;
      let account = null;
      let threadRows = [];
      try {
        await coreManager.waitUntilReady?.(30000);
        const modelsResult = await coreRequest("model/list", {}, 15000);
        models = modelsResult?.models ?? [];
        account = await coreRequest("account/read", {}, 15000).catch(() => null);
        const listed = await coreRequest("thread/list", { limit: 200 }, 30000);
        threadRows = Array.isArray(listed?.data) ? listed.data : [];
        connected = true;
      } catch (err) {
        error = err.message;
        log(`[init] core unavailable: ${error}`);
      }
      const settingsData = await settings.read();
      const desktopState = desktopStateOf(settingsData);
      const knownThreads = new Map();
      for (const row of threadRows) {
        if (row && typeof row.id === "string") knownThreads.set(row.id, row);
      }
      const threadIds = threadRows.filter((row) => row && !row.archived).map((row) => row.id).filter(Boolean);
      const archivedThreadIds = threadRows.filter((row) => row?.archived).map((row) => row.id).filter(Boolean);
      const threadMetadata = Object.fromEntries(threadRows.map((row) => [row.id, {
        id: row.id,
        cwd: typeof row.cwd === "string" ? row.cwd : "",
        name: typeof row.name === "string" ? row.name : null,
        updatedAt: Number(row.updatedAt) || null,
        createdAt: Number(row.createdAt) || null,
      }]));
      const config = {
        ...publicSettingsOf(settingsData),
        ...desktopState,
        sidebarRevision: desktopState.revision,
        threadIds: threadIds.length ? threadIds : (Array.isArray(settingsData.threadIds) ? settingsData.threadIds : []),
        archivedThreadIds: threadRows.length ? archivedThreadIds : (Array.isArray(settingsData.archivedThreadIds) ? settingsData.archivedThreadIds : []),
        threadMetadata: threadRows.length ? threadMetadata : (settingsData.threadMetadata ?? {}),
      };
      for (const id of [...config.threadIds, ...config.archivedThreadIds]) {
        if (!knownThreads.has(id) && settingsData.threadMetadata?.[id]) knownThreads.set(id, settingsData.threadMetadata[id]);
      }
      return {
        connected,
        core: {
          id: "pi",
          engine: "pi",
          name: "Pi",
          kind: "pi",
          capabilities: {
            generatesTitles: false,
            titleRequest: false,
            btwChildSessions: false,
            goals: false,
            sideQuestions: false,
            permissionHints: false,
          },
        },
        host: { home: os.homedir(), platform: process.platform, osVersion: os.release(), arch: process.arch },
        account,
        config,
        models,
        approvalSnapshot: ledger.snapshot(),
        sessionOperations: [],
        auth: {},
        threadUsage: {},
        fullScreen: false,
        zoomFactor: 1,
        windowLayout: null,
        connectionNotices: [],
        ...(error ? { error } : {}),
      };
    },

    async reconnect() {
      // M1：单 core；重连 = 重启 core（初始化失败恢复路径），最多等 30s 再返回快照。
      await Promise.race([coreManager.restart(), new Promise((resolve) => setTimeout(resolve, 30000))]);
      return await handlers.init();
    },
  };

  return {
    handlers,
    /** core 的服务端→客户端请求（审批）入口 */
    onCoreServerRequest(message) {
      ledger.register(message);
    },
    /** core 生命周期事件：非 ready 状态（重启/退出）时作废旧审批，避免 id 复用误批。 */
    onCoreState(event) {
      if (event?.type === "core-state" && event.state !== "ready") ledger.clear();
    },
  };
}
