// Codex 协议方法 ↔ Pi AgentSession 的唯一映射点（docs/protocols/core-protocol.md）。
// 一个 thread = 一个 Pi 会话；一次 prompt 运行 = 一个 turn。
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { createAgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { createApprovalGate } from "./approvals.mjs";
import { createModelRuntime, prepareAgentDir } from "./settings.mjs";

const MAX_INPUT_FILE_BYTES = 512 * 1024;
const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);

const seconds = (ms) => Math.floor(ms / 1000);

// Windows: rename over an existing file can fail while AV/indexer/OneDrive holds it.
const RETRYABLE_FS = new Set(["EPERM", "EACCES", "EBUSY"]);
async function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fsp.rename(from, to);
    } catch (error) {
      if (process.platform !== "win32" || attempt >= 6 || !RETRYABLE_FS.has(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt));
    }
  }
}
const basename = (p) => path.basename(String(p ?? ""));

function emptyTurn(id) {
  return { id, items: [], itemsView: "notLoaded", status: "inProgress", error: null, startedAt: null, completedAt: null, durationMs: null };
}

// fileChange 的 changes 条目（DSH 桥 projection.js 的形状）。
function fileChangeEntry(args) {
  const p = String(args?.path ?? "");
  if (args?.oldText !== undefined) {
    return { path: p, kind: { type: "update", move_path: null }, diff: unifiedDiff(args.oldText ?? "", args.newText ?? "") };
  }
  return { path: p, kind: { type: "add" }, diff: String(args?.content ?? "") };
}

function unifiedDiff(oldText, newText) {
  // 轻量 unified diff：不引依赖，行级 LCS 由 Pi 侧 'diff' 包不进 core，这里用最简单的行对比。
  const oldLines = String(oldText).split("\n");
  const newLines = String(newText).split("\n");
  const out = [`--- ${basename("")}`, `+++ ${basename("")}`];
  const max = Math.max(oldLines.length, newLines.length);
  for (let i = 0; i < max; i += 1) {
    if (oldLines[i] === newLines[i]) continue;
    if (oldLines[i] !== undefined) out.push(`-${oldLines[i]}`);
    if (newLines[i] !== undefined) out.push(`+${newLines[i]}`);
  }
  return out.join("\n");
}

function toolItemStart(toolName, args, threadCwd) {
  if (toolName === "bash") {
    const command = String(args?.command ?? "");
    return {
      type: "commandExecution",
      id: args?.__toolCallId,
      pluginId: null,
      scriptPath: null,
      command,
      cwd: String(args?.cwd ?? threadCwd ?? ""),
      processId: null,
      source: "agent",
      status: "inProgress",
      commandActions: [{ type: "unknown", command }],
      exitCode: null,
      output: null,
      aggregatedOutput: "",
    };
  }
  if (toolName === "edit" || toolName === "write") {
    return { type: "fileChange", id: args?.__toolCallId, changes: [fileChangeEntry(args)], status: "inProgress" };
  }
  if (READ_TOOLS.has(toolName)) {
    const command = `${toolName} ${JSON.stringify(args?.path ?? args?.pattern ?? "")}`.trim();
    return {
      type: "commandExecution",
      id: args?.__toolCallId,
      pluginId: null,
      scriptPath: null,
      command,
      cwd: String(threadCwd ?? ""),
      processId: null,
      source: "agent",
      status: "inProgress",
      commandActions: [{ type: "read", command, name: basename(args?.path), path: args?.path ?? null }],
      exitCode: null,
      output: null,
      aggregatedOutput: "",
    };
  }
  return { type: "dynamicToolCall", id: args?.__toolCallId, namespace: null, tool: toolName, arguments: args ?? {}, status: "inProgress" };
}

function resultTextOf(result) {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  return blocks
    .map((block) => (block?.type === "text" ? block.text : `[${block?.type ?? "unknown"}]`))
    .join("\n");
}

export async function createPiRuntime({ dataRoot, settings, notify, log = () => {} }) {
  const { agentDir, modelsPath, config } = await prepareAgentDir({ dataRoot, settings });
  const sessionDir = path.join(dataRoot, "sessions");
  const threadsFile = path.join(dataRoot, "threads.json");
  const { modelRuntime, model } = await createModelRuntime({ agentDir, modelsPath, config });

  /** @type {Map<string, {thread:object, session:object, unsubscribe:Function, turnSeq:number}>} */
  const threads = new Map();
  /** 持久化 threads 元数据：id → {id, cwd, name, archived, sessionFile, createdAt, lastPromptAt} */
  const meta = await loadThreadsMeta();
  let turnSeq = 0;

  const approvalGate = createApprovalGate({
    sendServerRequest: (frame) => serverRequestSink?.(frame),
  });
  let serverRequestSink = null;

  async function loadThreadsMeta() {
    let text;
    try {
      text = await fsp.readFile(threadsFile, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") log(`threads.json read failed: ${error.message}`);
      return {};
    }
    try {
      const parsed = JSON.parse(text.replace(/^\uFEFF/, ""));
      return parsed?.threads && typeof parsed.threads === "object" && !Array.isArray(parsed.threads) ? parsed.threads : {};
    } catch (error) {
      // 损坏时先备份，绝不让下一次保存把原文件覆盖掉。
      const backup = `${threadsFile}.corrupt-${Date.now()}`;
      await fsp.copyFile(threadsFile, backup).catch(() => {});
      log(`threads.json is corrupt (${error.message}); backed up to ${backup}`);
      return {};
    }
  }
  let saveChain = Promise.resolve();
  function saveThreadsMeta() {
    const snapshot = JSON.stringify({ threads: meta }, null, 2) + "\n";
    const write = async () => {
      const tmp = `${threadsFile}.${process.pid}.${randomUUID()}.tmp`;
      const handle = await fsp.open(tmp, "w");
      try {
        await handle.writeFile(snapshot);
        await handle.sync();
      } finally {
        await handle.close();
      }
      try {
        await renameWithRetry(tmp, threadsFile);
      } catch (error) {
        await fsp.rm(tmp, { force: true }).catch(() => {});
        throw error;
      }
    };
    saveChain = saveChain.then(write, write);
    return saveChain;
  }

  const threadResponse = (thread) => ({
    id: thread.id,
    cwd: thread.cwd,
    name: thread.name ?? null,
    archived: thread.archived ?? false,
    historyMode: "paginated",
    createdAt: thread.createdAt ?? null,
    updatedAt: thread.updatedAt ?? null,
  });

  // 一次 Pi 会话的事件流 → 协议通知（turn/item/delta/usage）。
  function wireSession(threadId, session) {
    let currentTurnId = null;
    const blocks = new Map(); // contentIndex → {itemId, kind}
    let messageSeq = 0;
    const newItemId = (kind) => `${kind}-${randomUUID().slice(0, 8)}`;

    return session.subscribe((event) => {
      const turnId = currentTurnId;
      try {
        if (event.type === "turn_start") {
          currentTurnId = `turn-${(turnSeq += 1)}`;
          notify({ method: "turn/started", params: { threadId, turn: emptyTurn(currentTurnId) } });
          return;
        }
        if (event.type === "message_update") {
          const delta = event.assistantMessageEvent;
          if (!delta) return;
          if (delta.type === "text_start" || delta.type === "thinking_start") {
            const kind = delta.type === "text_start" ? "agentMessage" : "reasoning";
            const itemId = newItemId(kind);
            blocks.set(delta.contentIndex, { itemId, kind });
            const item =
              kind === "agentMessage"
                ? { type: kind, id: itemId, text: "", phase: null, memoryCitation: null, delivery: null, questions: null }
                : { type: kind, id: itemId, summary: [], content: [] };
            notify({ method: "item/started", params: { item, threadId, turnId, startedAtMs: Date.now() } });
            return;
          }
          if (delta.type === "text_delta") {
            const block = blocks.get(delta.contentIndex);
            notify({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId: block?.itemId ?? "unknown", delta: delta.delta } });
            return;
          }
          if (delta.type === "thinking_delta") {
            const block = blocks.get(delta.contentIndex);
            notify({ method: "item/reasoning/textDelta", params: { threadId, turnId, itemId: block?.itemId ?? "unknown", delta: delta.delta } });
            return;
          }
          if (delta.type === "text_end" || delta.type === "thinking_end") {
            const block = blocks.get(delta.contentIndex);
            if (!block) return;
            const item =
              block.kind === "agentMessage"
                ? { type: "agentMessage", id: block.itemId, text: delta.content ?? "", phase: null, memoryCitation: null, delivery: null, questions: null }
                : { type: "reasoning", id: block.itemId, summary: [delta.content ?? ""], content: [] };
            notify({ method: "item/completed", params: { item, threadId, turnId, completedAtMs: Date.now() } });
            blocks.delete(delta.contentIndex);
            return;
          }
          return;
        }
        if (event.type === "message_end" && event.message?.usage) {
          const usage = event.message.usage;
          notify({
            method: "thread/tokenUsage/updated",
            params: {
              threadId,
              turnId,
              tokenUsage: {
                input: usage.input ?? 0,
                output: usage.output ?? 0,
                cacheRead: usage.cacheRead ?? 0,
                cacheWrite: usage.cacheWrite ?? 0,
                totalTokens: usage.totalTokens ?? 0,
                cost: usage.cost ?? null,
              },
            },
          });
          return;
        }
        if (event.type === "tool_execution_start") {
          const item = toolItemStart(event.toolName, { ...(event.args ?? {}), __toolCallId: event.toolCallId }, threads.get(threadId)?.thread.cwd);
          notify({ method: "item/started", params: { item, threadId, turnId, startedAtMs: Date.now() } });
          return;
        }
        if (event.type === "tool_execution_end") {
          const started = toolItemStart(event.toolName, { ...(event.args ?? {}), __toolCallId: event.toolCallId }, threads.get(threadId)?.thread.cwd);
          const text = resultTextOf(event.result);
          let item;
          if (started.type === "commandExecution") {
            item = {
              ...started,
              status: event.isError ? "failed" : "completed",
              exitCode: event.isError ? 1 : 0,
              aggregatedOutput: text,
              output: text,
              durationMs: event.durationMs ?? null,
            };
          } else if (started.type === "fileChange") {
            item = { ...started, status: event.isError ? "failed" : "completed" };
          } else {
            item = { ...started, status: event.isError ? "failed" : "completed" };
          }
          notify({ method: "item/completed", params: { item, threadId, turnId, completedAtMs: Date.now() } });
          return;
        }
        if (event.type === "agent_settled") {
          const startedAtMs = null;
          const completedAtMs = Date.now();
          notify({
            method: "turn/completed",
            params: {
              threadId,
              turn: {
                id: turnId ?? `turn-${turnSeq + 1}`,
                items: [],
                itemsView: "notLoaded",
                status: event.aborted ? "aborted" : "completed",
                error: null,
                startedAt: startedAtMs,
                completedAt: seconds(completedAtMs),
                durationMs: null,
              },
            },
          });
          currentTurnId = null;
          blocks.clear();
          const thread = threads.get(threadId)?.thread;
          if (thread) {
            thread.updatedAt = seconds(completedAtMs);
            meta[threadId] = { ...(meta[threadId] ?? {}), lastPromptAt: seconds(completedAtMs) };
            void saveThreadsMeta().catch((error) => log(`threads meta save failed: ${error.message}`));
          }
        }
      } catch (error) {
        log(`event mapping failed (${event.type}): ${error.message}`);
      }
    });
  }

  async function openSession({ cwd, sessionManager }) {
    if (!config) {
      throw Object.assign(new Error("No provider configured. Set up a provider in Settings first."), { code: "PROVIDER_NOT_CONFIGURED" });
    }
    if (!model) {
      throw Object.assign(new Error(`Model not found: ${config.model}`), { code: "PROVIDER_MODEL_NOT_FOUND" });
    }
    const { session } = await createAgentSession({
      cwd,
      agentDir,
      modelRuntime,
      model,
      sessionManager,
    });
    session.agent.beforeToolCall = (context) => approvalGate.beforeToolCall(context);
    return session;
  }

  async function resumeThreadById(id) {
    const record = meta[id];
    if (!record?.sessionFile) throw Object.assign(new Error(`Unknown thread: ${id}`), { code: "THREAD_NOT_FOUND" });
    const cwd = record.cwd ?? os.homedir();
    const session = await openSession({ cwd, sessionManager: SessionManager.open(record.sessionFile) });
    threads.set(id, {
      thread: { ...threadResponse(record), sessionFile: record.sessionFile },
      session,
      unsubscribe: wireSession(id, session),
      turnSeq: 0,
    });
    return threads.get(id);
  }

  return {
    setServerRequestSink(fn) {
      serverRequestSink = fn;
    },
    resolveApproval(frame) {
      return approvalGate.resolveApproval(frame);
    },
    get providerConfigured() {
      return Boolean(config && model);
    },
    get providerModel() {
      return config?.model ?? null;
    },

    async "thread/start"(params = {}) {
      const cwd = typeof params.cwd === "string" && params.cwd !== "" ? params.cwd : process.env.XBUILD_WORKSPACE ?? path.join(os.homedir(), "Documents", "XBuild");
      fs.mkdirSync(cwd, { recursive: true });
      const session = await openSession({ cwd, sessionManager: SessionManager.create(cwd, sessionDir) });
      const id = `th-${randomUUID().slice(0, 8)}`;
      const thread = { id, cwd, name: null, archived: false, createdAt: seconds(Date.now()), updatedAt: seconds(Date.now()), sessionFile: session.sessionFile ?? null };
      threads.set(id, { thread, session, unsubscribe: wireSession(id, session), turnSeq: 0 });
      meta[id] = { id, cwd, name: null, archived: false, sessionFile: thread.sessionFile, createdAt: thread.createdAt, lastPromptAt: null };
      await saveThreadsMeta();
      notify({ method: "thread/started", params: { thread: threadResponse(thread) } });
      return { thread: threadResponse(thread) };
    },

    async "thread/resume"(params = {}) {
      const id = requireId(params);
      const record = meta[id];
      if (!record?.sessionFile) throw Object.assign(new Error(`Unknown thread: ${id}`), { code: "THREAD_NOT_FOUND" });
      await resumeThreadById(id);
      return { thread: threadResponse(record) };
    },

    async "thread/list"(params = {}) {
      // 形状对齐 renderer：resume-sessions 期望 {data:[{id,name,preview,cwd,updatedAt,createdAt,...}], nextCursor}
      const limit = Number.isInteger(params.limit) && params.limit > 0 ? params.limit : 50;
      const list = Object.values(meta)
        .map((record) => ({
          id: record.id,
          name: record.name ?? null,
          preview: record.preview ?? null,
          cwd: record.cwd ?? "",
          updatedAt: record.lastPromptAt ?? record.updatedAt ?? null,
          createdAt: record.createdAt ?? null,
          archived: record.archived ?? false,
        }))
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
        .slice(0, limit);
      return { data: list, nextCursor: null };
    },

    async "thread/read"(params = {}) {
      const id = requireId(params);
      const record = meta[id];
      if (!record) throw Object.assign(new Error(`Unknown thread: ${id}`), { code: "THREAD_NOT_FOUND" });
      const opened = threads.get(id);
      const turns = opened ? hydrateTurns(opened.session) : [];
      return { thread: threadResponse(record), turns };
    },

    async "thread/turns/list"(params = {}) {
      const id = requireId(params);
      const opened = threads.get(id) ?? await resumeThreadById(id);
      const limit = Number.isInteger(params.limit) && params.limit > 0 ? Math.min(params.limit, 1000) : 25;
      const turns = hydrateTurns(opened.session).map((turn) => ({ ...turn, itemsView: "full" }));
      const ordered = params.sortDirection === "asc" ? turns : [...turns].reverse();
      return { data: ordered.slice(0, limit), nextCursor: null, backwardsCursor: null };
    },

    async "thread/items/list"(params = {}) {
      const id = requireId(params);
      const opened = threads.get(id) ?? await resumeThreadById(id);
      const turns = hydrateTurns(opened.session);
      const turn = typeof params.turnId === "string" ? turns.find((entry) => entry.id === params.turnId) : turns.at(-1);
      const items = turn?.items ?? [];
      return {
        data: items.map((item) => ({ turnId: turn.id, item })),
        nextCursor: null,
      };
    },

    async "thread/name/set"(params = {}) {
      const id = requireId(params);
      const record = meta[id];
      if (!record) throw Object.assign(new Error(`Unknown thread: ${id}`), { code: "THREAD_NOT_FOUND" });
      record.name = typeof params.name === "string" ? params.name : null;
      await saveThreadsMeta();
      notify({ method: "thread/name/updated", params: { threadId: id, name: record.name } });
      return { ok: true };
    },

    async "thread/archive"(params = {}) {
      const id = requireId(params);
      const record = meta[id];
      if (!record) throw Object.assign(new Error(`Unknown thread: ${id}`), { code: "THREAD_NOT_FOUND" });
      record.archived = true;
      await saveThreadsMeta();
      return { ok: true };
    },

    async "thread/unarchive"(params = {}) {
      const id = requireId(params);
      const record = meta[id];
      if (!record) throw Object.assign(new Error(`Unknown thread: ${id}`), { code: "THREAD_NOT_FOUND" });
      record.archived = false;
      await saveThreadsMeta();
      return { ok: true };
    },

    async "thread/delete"(params = {}) {
      const id = requireId(params);
      const opened = threads.get(id);
      opened?.unsubscribe();
      opened?.session.dispose();
      threads.delete(id);
      delete meta[id];
      await saveThreadsMeta();
      return { ok: true };
    },

    async "turn/start"(params = {}) {
      const id = requireId(params);
      const opened = threads.get(id) ?? (await this["thread/resume"]({ threadId: id }), threads.get(id));
      const text = await inputToText(params.input);
      // prompt() 是 async：拒绝（压缩中/鉴权失败/重复发送）绝不能变成未处理拒绝而杀死 pi-core。
      Promise.resolve(opened.session.prompt(text)).catch((error) => log(`prompt failed: ${error.message}`));
      return { turn: emptyTurn(`turn-pending`) };
    },

    async "turn/steer"(params = {}) {
      const id = requireId(params);
      const opened = threads.get(id);
      if (!opened) throw Object.assign(new Error(`Unknown thread: ${id}`), { code: "THREAD_NOT_FOUND" });
      const text = await inputToText(params.input ?? params.message);
      const disposition = await opened.session.steer(text);
      return { disposition };
    },

    async "turn/interrupt"(params = {}) {
      const id = requireId(params);
      const opened = threads.get(id);
      if (!opened) throw Object.assign(new Error(`Unknown thread: ${id}`), { code: "THREAD_NOT_FOUND" });
      await opened.session.abort();
      return { ok: true };
    },

    async "model/list"() {
      if (!config || !model) return { models: [] };
      return {
        models: [
          {
            id: config.model,
            model: config.model,
            name: config.model,
            provider: "xbuild",
            isDefault: true,
            contextWindow: config.contextWindow,
            context_window: config.contextWindow,
            supportsImages: false,
          },
        ],
      };
    },

    async "account/read"() {
      return {
        provider: { configured: this.providerConfigured, model: this.providerModel, baseUrl: config?.baseUrl ?? null },
      };
    },

    async "account/rateLimits/read"() {
      return { rateLimits: null };
    },

    async "account/usage/read"() {
      return { usage: null };
    },

    async "configRequirements/read"() {
      return { requirements: {} };
    },

    dispose() {
      approvalGate.dispose();
      for (const opened of threads.values()) {
        opened.unsubscribe();
        opened.session.dispose();
      }
      threads.clear();
    },
  };

  function requireId(params) {
    const id = params?.threadId ?? params?.id;
    if (typeof id !== "string" || id === "") {
      throw Object.assign(new Error("threadId is required"), { code: "INVALID_PARAMS" });
    }
    return id;
  }

  // turn/start 的 input：Codex UserInput 条目 → 纯文本。M1 只支持 text；带 path 的条目内联文件内容；图片显式拒绝。
  async function inputToText(input) {
    const items = Array.isArray(input) ? input : input != null ? [input] : [];
    const parts = [];
    for (const item of items) {
      if (item?.type === "text" && typeof item.text === "string") {
        parts.push(item.text);
        continue;
      }
      if (item?.type === "text" && typeof item.path === "string") {
        const stat = await fsp.stat(item.path).catch(() => null);
        if (!stat?.isFile()) throw Object.assign(new Error(`input file not found: ${item.path}`), { code: "INVALID_PARAMS" });
        if (stat.size > MAX_INPUT_FILE_BYTES) throw Object.assign(new Error(`input file too large: ${item.path}`), { code: "INVALID_PARAMS" });
        const content = await fsp.readFile(item.path, "utf8");
        parts.push(`<file path="${item.path}">\n${content}\n</file>`);
        continue;
      }
      if (item?.type === "localImage" || item?.type === "image") {
        throw Object.assign(new Error("image input is not supported yet"), { code: "NOT_SUPPORTED" });
      }
      if (typeof item === "string") {
        parts.push(item);
        continue;
      }
      throw Object.assign(new Error(`unsupported input item: ${JSON.stringify(item)?.slice(0, 120)}`), { code: "INVALID_PARAMS" });
    }
    const text = parts.join("\n").trim();
    if (text === "") throw Object.assign(new Error("empty prompt"), { code: "INVALID_PARAMS" });
    return text;
  }

  // 会话历史 → turns/items（打开旧会话时 hydrate；M1 保守映射：assistant 文本/思考 + 工具调用）。
  function hydrateTurns(session) {
    const turns = [];
    let current = null;
    const ensureTurn = () => {
      if (!current) {
        current = { id: `turn-h${turns.length + 1}`, items: [], itemsView: "full", status: "completed", error: null, startedAt: null, completedAt: null, durationMs: null };
        turns.push(current);
      }
      return current;
    };
    for (const message of session.messages ?? []) {
      if (message.role === "user") {
        current = null;
        continue;
      }
      const turn = ensureTurn();
      if (message.role === "assistant") {
        const blocks = Array.isArray(message.content) ? message.content : [];
        for (const block of blocks) {
          if (block?.type === "text" && block.text) {
            turn.items.push({ type: "agentMessage", id: `h-${randomUUID().slice(0, 8)}`, text: block.text, phase: null, memoryCitation: null, delivery: null, questions: null });
          } else if (block?.type === "thinking" && block.thinking) {
            turn.items.push({ type: "reasoning", id: `h-${randomUUID().slice(0, 8)}`, summary: [block.thinking], content: [] });
          } else if (block?.type === "toolCall" && block.id) {
            turn.items.push(toolItemStart(block.name, { ...(block.arguments ?? {}), __toolCallId: block.id }, null));
          }
        }
      }
    }
    return turns;
  }
}
