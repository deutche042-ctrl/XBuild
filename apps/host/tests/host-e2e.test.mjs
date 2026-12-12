// 真实进程 E2E：启动 host（会拉起 pi-core 子进程），WS 客户端走 init / rpc / settings。
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { once } from "node:events";
import { reduceApprovalTransport, emptyApprovalTransport } from "../../desktop/src/approval-state.js";

const HOST = fileURLToPath(new URL("../src/main.mjs", import.meta.url));

async function startHost(dataRoot, env = {}) {
  const child = spawn(process.execPath, [HOST], {
    env: { ...process.env, XBUILD_DATA: dataRoot, ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const readyLine = await new Promise((resolve, reject) => {
    let buffer = "";
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      const match = buffer.match(/XBUILD_READY (.+)\n/);
      if (match) {
        child.stdout.off("data", onData);
        resolve(JSON.parse(match[1]));
      }
    };
    child.stdout.on("data", onData);
    child.once("exit", (code) => reject(new Error(`host exited early (${code})`)));
    setTimeout(() => reject(new Error("host ready timeout")), 20000).unref();
  });
  const originalConsoleError = console.error;
  const NativeWebSocket = globalThis.WebSocket;
  let socket;
  globalThis.WebSocket = class extends NativeWebSocket {
    constructor(url) {
      super(url);
      socket = this;
    }
  };
  globalThis.window = new EventTarget();
  globalThis.__TAURI__ = { core: { invoke: async () => readyLine } };
  await import(`../../desktop/src/shim/desktop-shim.js?port=${readyLine.port}`);
  const desktop = window.desktop;
  const events = [];
  desktop.onEvent((event) => events.push(event));
  return {
    call: desktop.call,
    events,
    async close() {
      const exited = once(child, "exit");
      socket?.close();
      child.kill();
      await exited;
      console.error = originalConsoleError;
      globalThis.WebSocket = NativeWebSocket;
      delete globalThis.window;
      delete globalThis.__TAURI__;
    },
  };
}

async function waitFor(read) {
  for (let attempt = 0; attempt < 250; attempt++) {
    const result = await read();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.fail("Timed out waiting for the desktop event");
}

test("Xiatian account bootstraps the provider, hot-swaps keys, and resumes imported context", { timeout: 30000 }, async () => {
  const requests = [];
  let createdKey;
  const token = { id: 12, group: "premium", status: 1, remain_quota: 1000, model_limits_enabled: true, model_limits: "model-a" };
  const respond = (response, data) => response.end(JSON.stringify({ success: true, data }));
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, "http://localhost");
    const route = url.pathname;
    if (route === "/api/user/self") return respond(response, { username: "tester", group: "default", quota: 2300 });
    if (route === "/api/xbuild/session-key") return respond(response, { api_key: "login-key", group: "default", models: ["model-a", "model-b"], expires_at: Date.now() / 1000 + 3600 });
    if (route === "/api/token/12/key") return respond(response, { key: "custom-key" });
    if (route === "/api/token/12") return respond(response, token);
    if (route === "/api/token/13" && request.method === "DELETE") {
      createdKey = undefined;
      return respond(response, null);
    }
    if (route === "/api/token/" && request.method === "POST") {
      let body = "";
      for await (const chunk of request) body += chunk;
      createdKey = { id: 13, status: 1, key: "sk-****4321", ...JSON.parse(body) };
      return respond(response, null);
    }
    if (route === "/api/token/" && request.method === "GET") {
      return respond(response, { items: [token, ...(createdKey ? [createdKey] : [])] });
    }
    if (route === "/api/token/" && request.method === "PUT") {
      let body = "";
      for await (const chunk of request) body += chunk;
      const patch = JSON.parse(body);
      if (url.searchParams.has("status_only")) token.status = patch.status;
      else Object.assign(token, patch);
      return respond(response, token);
    }
    if (route === "/api/pricing") return response.end(JSON.stringify({ success: true, group_ratio: { default: 1.5, premium: 2.0 }, data: [] }));
    if (route === "/v1/models") {
      const data = request.headers.authorization === "Bearer sk-custom-key"
        ? token.model_limits.split(",").map(id => ({ id, capabilities: { responses: true } }))
        : [{ id: "model-a", supported_endpoint_types: ["openai-response"] }, { id: "model-b", capabilities: { tools: true } }];
      return response.end(JSON.stringify({ data }));
    }
    if (!["/v1/chat/completions", "/v1/responses"].includes(route)) { response.writeHead(404).end(); return; }
    let body = "";
    for await (const chunk of request) body += chunk;
    const payload = JSON.parse(body);
    requests.push({ payload, key: request.headers.authorization, route });
    if (route === "/v1/responses") {
      const id = `resp_${requests.length}`;
      const item = { id: `msg_${requests.length}`, type: "message", role: "assistant", content: [] };
      response.writeHead(200, { "content-type": "text/event-stream" });
      const emit = event => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      emit({ type: "response.created", response: { id } });
      emit({ type: "response.output_item.added", output_index: 0, item });
      emit({ type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: "Ready" });
      item.content.push({ type: "output_text", text: "Ready", annotations: [] });
      emit({ type: "response.output_item.done", output_index: 0, item });
      emit({ type: "response.completed", response: { id, status: "completed", output: [item] } });
      return response.end();
    }
    const message = { id: "test", object: "chat.completion.chunk", created: 1700000000, model: payload.model };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const [delta, finish_reason] of [[{ content: "Ready" }, null], [{}, "stop"]]) {
      response.write(`data: ${JSON.stringify({ ...message, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    }
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "xbuild-xiatian-"));
  let host;
  try {
    const settingsDir = path.join(dataRoot, "settings");
    await fs.mkdir(settingsDir);
    await fs.writeFile(path.join(settingsDir, "settings.json"), JSON.stringify({
      sidebarWidth: "broken", sidebarPreferences: null, customGroups: [null],
      provider: { baseUrl: "https://custom.example/v1", model: "legacy", apiKey: "legacy-secret" },
    }));
    await fs.writeFile(path.join(settingsDir, "xiatian-session.json"), JSON.stringify({
      origin, access_token: "account-token", access_expires_at: Date.now() / 1000 + 3600,
    }));
    host = await startHost(dataRoot, { XBUILD_XIATIAN_ORIGIN: origin });
    await host.call("init", {});
    const sidebar = await host.call("sidebar-state", {});
    assert.equal(sidebar.sidebarWidth, 288);
    assert.deepEqual(sidebar.customGroups, []);
    await host.call("settings", { sidebarWidth: 340, sidebarCollapsed: true });
    assert.equal((await host.call("sidebar-state", {})).sidebarWidth, 340);
    const rpc = (method, params) => host.call("rpc", { method, params });
    await host.call("xiatian-account", { op: "status" });
    await waitFor(async () => (await host.call("model-settings", { op: "read" })).defaultProviderId === "xiatianai");
    const read = await host.call("model-settings", { op: "read" });
    assert.equal(read.defaultProviderId, "xiatianai");
    assert.ok(read.providers.some(provider => provider.model === "legacy"));
    assert.equal(JSON.stringify(read).includes("legacy-secret"), false);
    const loginModels = (await rpc("model/list", {})).models;
    assert.deepEqual(loginModels[1].tags, ["Tool Use"]);
    await host.call("xiatian-account", { op: "key-create", key: {
      name: "Temporary key", group: "premium", quota: 1000, unlimited: false, modelLimitsEnabled: true, models: ["model-a"],
    } });
    const keys = await host.call("xiatian-account", { op: "keys" });
    assert.equal(keys.items[1].key, "sk-****4321");
    assert.equal(keys.items[1].group, "premium");
    assert.equal(keys.items[1].model_limits, "model-a");
    await host.call("xiatian-account", { op: "key-delete", id: 13 });
    assert.equal((await host.call("xiatian-account", { op: "keys" })).items.length, 1);
    const { thread } = await rpc("thread/import", { source: "codex", externalId: "source-123", cwd: dataRoot, title: "Imported", messages: [
      { role: "user", content: "Original prompt" }, { role: "tool_result", content: { output: "Original command output" } },
    ] });
    const send = async (entry, threadId = thread.id) => {
      const before = host.events.filter(event => event.method === "turn/completed").length;
      await rpc("turn/start", { threadId, model: entry.id, modelRoute: entry.route, input: [{ type: "text", text: "Continue", text_elements: [] }] });
      const done = await waitFor(() => host.events.filter(event => event.method === "turn/completed")[before]);
      assert.equal(done.params.turn.status, "completed", JSON.stringify(done.params.turn.error));
    };
    await send(loginModels[1]);
    assert.equal(requests.at(-1).key, "Bearer login-key");
    assert.equal(requests.at(-1).payload.model, "model-b");
    assert.match(JSON.stringify(requests.at(-1).payload.messages), /Original command output/);
    const native = (await rpc("thread/start", { cwd: dataRoot, model: loginModels[0].id, modelRoute: loginModels[0].route })).thread;
    await send(loginModels[0], native.id);
    assert.equal(requests.at(-1).route, "/v1/responses");
    assert.ok(Array.isArray((await host.call("customize", { operation: "skills", cwd: dataRoot })).data));
    const branch = await host.call("session-action", { operation: "fork", threadId: native.id });
    assert.notEqual(branch.thread.id, native.id);
    assert.match(JSON.stringify(branch.thread.turns), /Ready/);
    assert.equal(requests.at(-1).key, "Bearer login-key");
    assert.equal(requests.at(-1).payload.model, "model-a");
    assert.ok(host.events.some(event => event.method === "item/agentMessage/delta" && event.params.threadId === native.id));
    await host.call("xiatian-account", { op: "key-activate", id: 12 });
    const premium = (await rpc("model/list", {})).models;
    assert.equal(premium.length, 1);
    assert.equal(premium[0].route.model, loginModels[0].route.model);
    assert.equal(premium[0].route.group, "premium");
    assert.equal(premium[0].ratio, 2);
    assert.notEqual(premium[0].id, loginModels[0].id);
    assert.equal((await rpc("thread/resume", { threadId: native.id, model: loginModels[0].id, modelRoute: loginModels[0].route })).thread.id, native.id);
    assert.equal((await rpc("thread/resume", { threadId: thread.id, model: loginModels[1].id, modelRoute: loginModels[1].route })).thread.id, thread.id);
    await assert.rejects(() => send(loginModels[0]), /unavailable with the current API key/);
    await send(premium[0], native.id);
    assert.equal(requests.at(-1).key, "Bearer sk-custom-key");
    assert.equal(requests.at(-1).route, "/v1/responses");
    await send(premium[0]);
    assert.equal(requests.at(-1).key, "Bearer sk-custom-key");
    assert.equal(requests.at(-1).payload.model, "model-a");
    assert.equal(Object.hasOwn(requests.at(-1).payload, "group"), false);
    await host.call("xiatian-account", { op: "inject-env", cwd: dataRoot });
    assert.match(await fs.readFile(path.join(dataRoot, ".env"), "utf8"), /XIATIAN_AI_API_KEY="sk-custom-key"/);
    await host.call("xiatian-account", { op: "key-update", id: 12, key: {
      name: "Coding key", group: "premium", quota: 1000, unlimited: false, modelLimitsEnabled: true, models: ["model-b"],
    } });
    const updated = (await rpc("model/list", {})).models;
    assert.deepEqual(updated.map(entry => entry.route.model), ["model-b"]);
    await assert.rejects(() => send(premium[0]), /unavailable with the current API key/);
    await assert.rejects(() => send({ ...updated[0], route: { ...updated[0].route, keyId: null } }), /unavailable with the current API key/);
    await host.call("xiatian-account", { op: "key-update", id: 12, key: {
      name: "Automatic key", group: "auto", quota: 1000, unlimited: false, modelLimitsEnabled: true, models: ["model-b"],
    } });
    const automatic = (await rpc("model/list", {})).models[0];
    assert.equal(automatic.route.group, "auto");
    assert.equal(automatic.ratio, undefined);
    await send(automatic);
    assert.equal(requests.at(-1).key, "Bearer sk-custom-key");
    assert.equal(requests.at(-1).payload.model, "model-b");
    await host.call("xiatian-account", { op: "key-status", id: 12, enabled: false });
    assert.equal(token.status, 2);
    assert.equal((await rpc("model/list", {})).models[0].route.keyId, null);
    await assert.rejects(() => host.call("xiatian-account", { op: "key-activate", id: 12 }), /Choose an enabled key/);
    await host.call("xiatian-account", { op: "key-status", id: 12, enabled: true });
    assert.equal(token.status, 1);
    await host.close();
    host = await startHost(dataRoot, { XBUILD_XIATIAN_ORIGIN: origin });
    await host.call("init", {});
    assert.ok((await rpc("thread/list", {})).data.some(row => row.id === native.id));
    const restored = await rpc("thread/resume", { threadId: native.id });
    assert.match(JSON.stringify(restored.thread.turns), /Ready/);
    const history = await rpc("thread/turns/list", { threadId: native.id, limit: 1 });
    assert.equal(history.data[0].itemsView, "full");
    assert.ok(history.nextCursor);
    assert.match(JSON.stringify((await rpc("thread/turns/list", { threadId: thread.id })).data), /Original command output/);
    const page = await rpc("thread/resume", { threadId: thread.id, excludeTurns: true, initialTurnsPage: { limit: 25 } });
    assert.match(JSON.stringify(page.initialTurnsPage), /Original command output/);
    const resumed = await rpc("thread/resume", { threadId: thread.id });
    assert.equal(resumed.thread.importedFrom, "codex");
    assert.match(JSON.stringify(resumed.thread.turns), /Original command output/);
  } finally {
    await host?.close();
    server.close();
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
});

test("anonymous first launch selects XBuild-Default and routes only its guest group", { timeout: 30000 }, async () => {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const route = new URL(request.url, "http://localhost").pathname;
    if (route === "/api/xbuild/guest/session" && request.method === "POST") {
      response.end(JSON.stringify({ success: true, data: {
        api_key: "ephemeral-guest-key", group: "XBuild-Default", models: ["free-model"], expires_at: Date.now() / 1000 + 3600,
      } }));
      return;
    }
    if (route === "/v1/models") {
      assert.equal(request.headers.authorization, "Bearer ephemeral-guest-key");
      response.end(JSON.stringify({ data: [{ id: "free-model", capabilities: { tools: true } }] }));
      return;
    }
    if (route === "/v1/chat/completions") {
      let body = "";
      for await (const chunk of request) body += chunk;
      requests.push({ key: request.headers.authorization, payload: JSON.parse(body) });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(`data: ${JSON.stringify({ id: "guest-test", object: "chat.completion.chunk", created: 1700000000, model: "free-model", choices: [{ index: 0, delta: { content: "Ready" }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ id: "guest-test", object: "chat.completion.chunk", created: 1700000000, model: "free-model", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
      return;
    }
    response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "xbuild-guest-"));
  let fallbackRoot;
  let host;
  try {
    host = await startHost(dataRoot, { XBUILD_XIATIAN_ORIGIN: origin });
    const init = await host.call("init", {});
    assert.equal(init.config.defaultProviderId, "xbuild-default");
    const listed = await host.call("rpc", { method: "model/list", params: {} });
    assert.equal(listed.providerId, "xbuild-default");
    assert.equal(listed.models.length, 1);
    assert.equal(listed.models[0].group, "XBuild-Default");
    assert.deepEqual(listed.models[0].tags, ["Tool Use"]);
    assert.equal(listed.models[0].isDefault, true);

    const settings = await host.call("model-settings", { op: "read" });
    assert.equal(settings.defaultProviderId, "xbuild-default");
    assert.ok(settings.providers.some(provider => provider.id === "xbuild-default" && provider.isBuiltin));
    assert.equal(JSON.stringify(settings).includes("ephemeral-guest-key"), false);
    const stored = await fs.readFile(path.join(dataRoot, "settings", "settings.json"), "utf8");
    assert.equal(stored.includes("ephemeral-guest-key"), false);

    const { thread } = await host.call("rpc", { method: "thread/start", params: {
      cwd: dataRoot, model: listed.models[0].id, modelRoute: listed.models[0].route,
    } });
    const before = requests.length;
    await host.call("rpc", { method: "turn/start", params: {
      threadId: thread.id, model: listed.models[0].id, modelRoute: listed.models[0].route,
      input: [{ type: "text", text: "Hello", text_elements: [] }],
    } });
    await waitFor(() => requests.length > before);
    assert.equal(requests.at(-1).key, "Bearer ephemeral-guest-key");
    assert.equal(requests.at(-1).payload.model, "free-model");
    const outputLimit = requests.at(-1).payload.max_completion_tokens ?? requests.at(-1).payload.max_tokens;
    assert.ok(Number.isInteger(outputLimit) && outputLimit > 0 && outputLimit <= 2048,
      `Guest requests must respect the gateway output limit, received ${outputLimit}`);
    assert.equal(Object.hasOwn(requests.at(-1).payload, "group"), false);
    await assert.rejects(() => host.call("rpc", { method: "turn/start", params: {
      threadId: thread.id, model: listed.models[0].id,
      modelRoute: { ...listed.models[0].route, group: "another-group" },
      input: [{ type: "text", text: "Wrong group", text_elements: [] }],
    } }), /not available in the XBuild-Default group/);

    await host.close();
    host = null;
    fallbackRoot = await fs.mkdtemp(path.join(os.tmpdir(), "xbuild-fallback-"));
    await fs.mkdir(path.join(fallbackRoot, "settings"));
    await fs.writeFile(path.join(fallbackRoot, "settings", "settings.json"), JSON.stringify({
      defaultProviderId: "custom",
      provider: { baseUrl: "http://127.0.0.1:1/v1", model: "existing-model", apiKey: "existing-key" },
    }));
    host = await startHost(fallbackRoot, { XBUILD_XIATIAN_ORIGIN: origin });
    const upgraded = await host.call("init", {});
    assert.equal(upgraded.config.defaultProviderId, "custom");
    const fallbackSettings = await host.call("model-settings", { op: "read" });
    assert.equal(fallbackSettings.defaultProviderId, "custom");
    assert.ok(fallbackSettings.providers.some(provider => provider.id === "xbuild-default" && provider.isBuiltin));
    assert.ok(fallbackSettings.providers.some(provider => provider.id === "custom" && provider.model === "existing-model"));
  } finally {
    await host?.close();
    server.close();
    await fs.rm(dataRoot, { recursive: true, force: true });
    if (fallbackRoot) await fs.rm(fallbackRoot, { recursive: true, force: true });
  }
});

test("unavailable guest gateway keeps the built-in provider visible and can recover on refresh", { timeout: 30000 }, async () => {
  let available = false;
  const server = http.createServer((request, response) => {
    if (request.url === "/api/xbuild/guest/session") {
      if (!available) {
        response.writeHead(403).end(JSON.stringify({ success: false, code: "guest_unavailable" }));
        return;
      }
      response.end(JSON.stringify({ success: true, data: {
        api_key: "temporary-recovery-key", group: "XBuild-Default", models: ["recovered-model"], expires_at: Date.now() / 1000 + 900,
      } }));
      return;
    }
    if (request.url === "/v1/models") return response.end(JSON.stringify({ data: [{ id: "recovered-model" }] }));
    response.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "xbuild-guest-recovery-"));
  let host;
  try {
    host = await startHost(dataRoot, { XBUILD_XIATIAN_ORIGIN: `http://127.0.0.1:${server.address().port}` });
    const boot = await host.call("init", {});
    assert.equal(boot.connected, true);
    assert.equal(boot.config.defaultProviderId, "xbuild-default");
    assert.deepEqual(boot.models, []);
    assert.match(boot.error, /XBuild-Default/);
    const settings = await host.call("model-settings", { op: "read" });
    assert.ok(settings.providers.some(provider => provider.id === "xbuild-default" && provider.isBuiltin));
    available = true;
    const refreshed = await host.call("xiatian-account", { op: "catalog" });
    assert.equal(refreshed.models[0].route.model, "recovered-model");
    const listed = await host.call("rpc", { method: "model/list", params: {} });
    assert.equal(listed.providerId, "xbuild-default");
    assert.equal(listed.models[0].isDefault, true);
  } finally {
    await host?.close();
    server.close();
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
});

test("real desktop shim handles streaming, approvals, interruption and restart", { timeout: 30000 }, async () => {
  const server = http.createServer(async (request, response) => {
    if (request.url === "/api/xbuild/guest/session") {
      response.writeHead(403).end(JSON.stringify({ success: false, code: "guest_unavailable" }));
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    const message = JSON.parse(body).messages.at(-1);
    response.writeHead(200, { "content-type": "text/event-stream" });
    const chunk = { id: "reply", object: "chat.completion.chunk", created: 1700000000, model: "fake-model" };
    const send = (delta, finish_reason = null) =>
      response.write(`data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    const text = typeof message.content === "string" ? message.content : message.content?.map((part) => part.text).join("");
    if (message.role === "user" && text?.startsWith("Write ")) {
      const filename = text.slice("Write ".length);
      send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${filename}`, type: "function", function: {
        name: "write", arguments: JSON.stringify({ path: filename, content: "approved" }),
      } }] });
      send({}, "tool_calls");
    } else {
      send({ role: "assistant", content: "XBuild " });
      send({ content: "ready" });
      send({}, "stop");
    }
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const dataRoot = await fs.mkdtemp(path.join(os.tmpdir(), "xbuild-host-"));
  const env = { XBUILD_XIATIAN_ORIGIN: `http://127.0.0.1:${server.address().port}` };
  let host;
  try {
    host = await startHost(dataRoot, env);
    const boot = await host.call("init", {});
    assert.equal(boot.connected, true);
    assert.deepEqual(boot.models, []);
    await assert.rejects(() => host.call("rpc", { method: "account/sendAddCreditsNudgeEmail" }), /Unsupported operation/);
    const saved = await host.call("model-settings", {
      op: "provider-save",
      provider: { baseUrl: `http://127.0.0.1:${server.address().port}`, model: "fake-model", apiKey: "test-key" },
    });
    assert.equal(saved.ok, true);
    const read = await host.call("model-settings", { op: "read" });
    assert.equal(read.provider.hasApiKey, true);
    assert.equal(Object.hasOwn(read.provider, "apiKey"), false);
    await waitFor(() => host.events.find((event) => event.kind === "connection" && event.connected));
    const { thread } = await host.call("rpc", { method: "thread/start", params: { cwd: dataRoot } });
    await host.call("rpc", { method: "turn/start", params: { threadId: thread.id, input: [{ type: "text", text: "Say hello" }] } });
    const completed = await waitFor(() => host.events.find((event) => event.method === "turn/completed"));
    assert.equal(completed.params.turn.status, "completed");
    assert.equal(host.events.filter((event) => event.method === "item/agentMessage/delta").map((event) => event.params.delta).join(""), "XBuild ready");
    await host.close();
    host = null;
    host = await startHost(dataRoot, env);
    const restored = await host.call("init");
    assert.deepEqual(restored.config.threadIds, [thread.id]);
    assert.equal(Object.hasOwn(restored.config, "provider"), false);
    const history = await host.call("rpc", { method: "thread/resume", params: { threadId: thread.id } });
    const items = history.thread.turns.flatMap((turn) => turn.items);
    assert.equal(items.find((item) => item.type === "userMessage").content[0].text, "Say hello");
    assert.equal(items.find((item) => item.type === "agentMessage").text, "XBuild ready");
    let approvals = reduceApprovalTransport({ ...emptyApprovalTransport, approvals: [] }, { kind: "approval-snapshot", ...restored.approvalSnapshot });
    for (const decision of ["accept", "decline", "interrupt"]) {
      const from = host.events.length;
      const filename = `${decision}.txt`;
      await host.call("rpc", { method: "turn/start", params: { threadId: thread.id, input: [{ type: "text", text: `Write ${filename}` }] } });
      const event = await waitFor(() => host.events.slice(from).find((event) => event.kind === "request" || event.method === "turn/completed"));
      assert.equal(event.kind, "request", JSON.stringify(host.events.slice(from)));
      assert.equal(event.params.threadId, thread.id);
      assert.equal(event.params.itemId, `call_${filename}`);
      approvals = reduceApprovalTransport(approvals, event);
      assert.equal(approvals.approvals.length, 1);
      if (decision === "interrupt") await host.call("interrupt", { threadId: thread.id, turnId: event.params.turnId });
      else await host.call("respond", { id: event.id, decision });
      const completed = await waitFor(() => host.events.slice(from).find((event) => event.method === "turn/completed"));
      assert.equal(completed.params.turn.status, decision === "interrupt" ? "aborted" : "completed");
      const cleared = await waitFor(() => host.events.slice(from).find((event) => event.kind === "approval-snapshot"));
      approvals = reduceApprovalTransport(approvals, cleared);
      assert.equal(approvals.approvals.length, 0);
      if (decision === "accept") assert.equal(await fs.readFile(path.join(dataRoot, filename), "utf8"), "approved");
      else await assert.rejects(fs.access(path.join(dataRoot, filename)), { code: "ENOENT" });
    }
  } finally {
    await host?.close();
    server.close();
    await fs.rm(dataRoot, { recursive: true, force: true });
  }
});
