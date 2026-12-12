// agent 相关 desktop actions：rpc 白名单透传、审批 ledger、会话列表、init 快照。
// 契约：docs/protocols/desktop-actions.md 与 docs/protocols/core-protocol.md。
import os from "node:os";
import { randomUUID } from "node:crypto";
import { sidebarConfig } from "./sidebar.mjs";
import { threadPermissionParams } from "../../../desktop/electron/permission-policy.mjs";

// renderer 可透传的 core 方法白名单（docs/protocols/core-protocol.md M1 节）。
const ALLOWED_CORE_METHODS = new Set([
  "thread/fork",
  "thread/unsubscribe",
  "thread/compact/start",
  "skills/list",
  "review/start",
  "thread/start",
  "thread/resume",
  "thread/read",
  "thread/list",
  "thread/name/set",
  "thread/archive",
  "thread/unarchive",
  "thread/delete",
  "thread/import",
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
    revision,
    pending: [...pending.values()].map((entry) => ({
      id: entry.request.id,
      method: entry.request.method,
      params: entry.request.params,
      bridgeApproval: entry.identity,
      approvalConnectionEpoch: CONNECTION_EPOCH,
      approvalRevision: entry.approvalRevision,
    })),
  });
  return {
    CONNECTION_EPOCH,
    snapshot,
    clearTurn(threadId, turnId) {
      let changed = false;
      for (const [id, { request }] of pending) {
        if (request.params.threadId === threadId && request.params.turnId === turnId) {
          pending.delete(id);
          changed = true;
        }
      }
      if (changed) {
        revision += 1;
        broadcast({ kind: "approval-snapshot", ...snapshot() });
      }
    },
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
    /** renderer 的 respond 应答：返回要发给 core 的 entry；不存在返回 null */
    take(frame) {
      const entry = pending.get(frame.id);
      if (!entry) return null;
      pending.delete(frame.id);
      revision += 1;
      return entry;
    },
  };
}

export function createAgentHandlers({ coreManager, settings, relayProvider, catalog, guestCatalog, ensureDefaultProvider, broadcast = () => {}, log = () => {} }) {
  const ledger = createApprovalLedger({ broadcast });

  const coreRequest = (method, params, timeoutMs = 120000) => coreManager.request(method, params, timeoutMs);
  const modelList = async () => {
    let data = await settings.read();
    if (!data.providers?.["xbuild-default"] ||
        (!data.providers?.[data.defaultProviderId] && !data.provider?.baseUrl)) {
      await ensureDefaultProvider?.().catch(() => {});
      data = await settings.read();
    }
    const active = data.providers?.[data.defaultProviderId] ?? data.provider ?? data.providers?.["xbuild-default"];
    if (active?.id === "xiatianai") {
      const models = await catalog();
      const defaultModel = (models.find(entry => entry.id === active.model) ?? models[0])?.id ?? null;
      return { models: models.map(entry => ({ ...entry, isDefault: entry.id === defaultModel })), defaultModel, providerId: active.id };
    }
    if (active?.id === "xbuild-default") {
      const models = await guestCatalog();
      const defaultModel = (models.find(entry => entry.id === active.model) ?? models[0])?.id ?? null;
      return { models: models.map(entry => ({ ...entry, isDefault: entry.id === defaultModel })), defaultModel, providerId: active.id };
    }
    if (active?.model) return { models: [{ id: active.model, model: active.model, name: active.model, provider: active.id, isDefault: true }], defaultModel: active.model, providerId: active.id };
    if (Object.hasOwn(data, "defaultProviderId")) return { models: [], defaultModel: null };
    return coreRequest("model/list", {}, 15000);
  };

  const threadRow = (thread, { added = false } = {}) => ({
    id: thread.id,
    name: typeof thread.name === "string" && thread.name !== "" ? thread.name : null,
    preview: typeof thread.preview === "string" ? thread.preview.slice(0, 300) : "",
    cwd: typeof thread.cwd === "string" ? thread.cwd : "",
    updatedAt: Number(thread.updatedAt) || null,
    createdAt: Number(thread.createdAt) || null,
    cliVersion: null,
    importedFrom: thread.importedFrom ?? null,
    added,
  });

  const handlers = {
    async "session-action"({ operation, threadId, permission, cwd, name, target, lastTurnId, model, modelRoute }) {
      const method = new Map([["fork", "thread/fork"], ["compact", "thread/compact/start"], ["review", "review/start"]]).get(operation);
      if (!method || typeof threadId !== "string" || !threadId) throw new Error("Invalid session action.");
      const result = await handlers.rpc({ method, params: {
        threadId, cwd, target, lastTurnId, model, modelRoute, ...threadPermissionParams({ permission, review: operation === "review" }),
      } });
      if (operation !== "fork") return result;
      const fork = result.thread;
      if (typeof name === "string" && name.trim()) {
        await coreRequest("thread/name/set", { threadId: fork.id, name: name.trim() });
        fork.name = name.trim();
      }
      return { thread: fork, sessionMetadata: { forkedFrom: threadId } };
    },
    async customize({ operation, cwd, forceReload }) {
      const cwds = cwd ? [cwd] : [];
      switch (operation) {
        case "skills": return coreRequest("skills/list", { cwds, forceReload: !!forceReload });
        case "agents": case "hooks": case "mcp": case "plugins": case "plugin-catalog":
          return { available: false, data: [] };
        default: throw Object.assign(new Error(`Unsupported customization: ${operation}`), { code: "UNSUPPORTED_OPERATION" });
      }
    },
    async rpc(p) {
      if (typeof p?.method !== "string" || !ALLOWED_CORE_METHODS.has(p.method)) {
        throw Object.assign(new Error("Unsupported operation."), { code: "UNSUPPORTED_METHOD" });
      }
      if (p.method === "model/list") return modelList();
      const params = { ...p.params };
      delete params.provider;
      // Both bundled engines return whole histories. Adapt them to the
      // renderer's cursor protocol, including sessions opened from search.
      if (["thread/turns/list", "thread/items/list"].includes(p.method)) {
        const { thread } = await coreRequest("thread/read", { threadId: params.threadId, includeTurns: true });
        const turns = thread.turns ?? [];
        const rows = p.method === "thread/turns/list"
          ? turns.map(turn => ({ ...turn, itemsView: "full" }))
          : turns.filter(turn => !params.turnId || turn.id === params.turnId)
            .flatMap(turn => turn.items.map(item => ({ turnId: turn.id, item })));
        if (params.sortDirection !== "asc") rows.reverse();
        const offset = Math.max(0, Number.parseInt(params.cursor, 10) || 0);
        const end = offset + Math.max(1, Math.min(500, Number(params.limit) || 25));
        return { data: rows.slice(offset, end), nextCursor: end < rows.length ? String(end) : null };
      }
      if (["thread/start", "thread/resume", "thread/fork", "turn/start", "thread/compact/start", "review/start"].includes(p.method)) {
        const data = await settings.read();
        const active = data.providers?.[data.defaultProviderId] ?? data.provider ?? data.providers?.["xbuild-default"];
        const historical = ["thread/resume", "thread/fork"].includes(p.method);
        if (active?.id === "xiatianai" || active?.id === "xbuild-default") params.provider = await relayProvider(params.model, {
          providerId: active.id, forResume: historical, route: historical ? undefined : params.modelRoute,
        });
        else if (params.modelRoute && !historical) throw new Error("The selected model belongs to a different provider. Choose a model from the updated list.");
        else if (active) params.provider = active;
        else if (Object.hasOwn(data, "defaultProviderId")) params.provider = null;
        delete params.modelRoute;
      }
      if (p.method === "thread/resume" && params.initialTurnsPage) {
        const result = await coreRequest(p.method, { ...params, excludeTurns: false });
        const data = result.thread.turns.map(turn => ({ ...turn, itemsView: "full" })).reverse();
        return { ...result, thread: { ...result.thread, turns: [] }, initialTurnsPage: { data, nextCursor: null } };
      }
      return coreRequest(p.method, params);
    },

    async interrupt(p) {
      const result = await coreRequest("turn/interrupt", { threadId: p.threadId, turnId: p.turnId });
      ledger.clearTurn(p.threadId, p.turnId);
      return result;
    },

    async steer(p) {
      return coreRequest("turn/steer", { threadId: p.threadId, expectedTurnId: p.expectedTurnId, input: p.input ?? p.message ?? p.text ?? "" });
    },

    async respond(p) {
      const entry = ledger.take(p);
      if (!entry) {
        throw Object.assign(new Error("This request is no longer waiting."), { code: "INVALID_RESPONSE" });
      }
      // renderer 决策（accept/decline/cancel/acceptForSession）原样透传给 pi-core 审批门
      const result = entry.request.method === "item/tool/requestUserInput" ? { answers: p.answers ?? {} }
        : entry.request.method === "item/permissions/requestApproval" ? { permissions: p.allow === true ? entry.request.params.permissions : {}, scope: "turn" }
        : entry.request.method === "mcpServer/elicitation/request" ? p.elicitation ?? { action: "decline" }
        : { decision: entry.request.params?.availableDecisions?.[p.decisionIndex] ?? p.decision ?? "decline" };
      coreManager.respondToServerRequest(entry.request.id, result);
      broadcast({ kind: "approval-snapshot", ...ledger.snapshot() });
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
      // M1：桌面侧会话元数据（置顶/分组等）为空形状；Task 9 按 renderer 实际读取回填。
      return {};
    },

    async init() {
      let connected = false;
      let models = [];
      let threads = [];
      let error = null;
      let account = null;
      try {
        const [modelsResult, threadsResult] = await Promise.allSettled([
          modelList(),
          coreRequest("thread/list", { all: true }, 15000),
        ]);
        if (threadsResult.status === "rejected") throw threadsResult.reason;
        threads = threadsResult.value?.data ?? [];
        connected = true;
        if (modelsResult.status === "fulfilled") models = modelsResult.value?.models ?? [];
        else {
          error = modelsResult.reason?.message ?? "Model list unavailable.";
          log(`[init] model catalog unavailable: ${error}`);
        }
        const active = models.find((entry) => entry.isDefault) ?? models[0];
        account = active ? { provider: { configured: true, model: active.id } } : await coreRequest("account/read", {}, 15000).catch(() => null);
      } catch (err) {
        error = err.message;
        log(`[init] core unavailable: ${error}`);
      }
      const { provider, providers, ...config } = sidebarConfig(await settings.read());
      if (models.length && (!config.model || !models.some((entry) => entry.id === config.model))) config.model = models.find((entry) => entry.isDefault)?.id ?? models[0].id;
      return {
        connected,
        core: { id: "pi", engine: "pi", name: "XBuild", assistant: "XBuild", kind: "pi" },
        host: { home: os.homedir(), platform: process.platform, osVersion: os.release(), arch: process.arch },
        account,
        config: {
          ...config,
          threadIds: threads.filter((thread) => !thread.archived).map((thread) => thread.id),
          archivedThreadIds: threads.filter((thread) => thread.archived).map((thread) => thread.id),
          threadMetadata: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
        },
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
      // M1：单 core；重连 = 重启 core（初始化失败恢复路径）
      coreManager.restart();
      return handlers.init();
    },
  };

  return {
    handlers,
    clearTurn: ledger.clearTurn,
    /** core 的服务端→客户端请求（审批）入口 */
    onCoreServerRequest(message) {
      ledger.register(message);
    },
  };
}
