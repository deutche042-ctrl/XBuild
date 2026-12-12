import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { readFile, writeFile, rename, unlink, mkdir, open as openFile, realpath, lstat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { DISABLED, ENABLED, keyPayload, makeCatalog, resolveCatalogModel, tokenRoutingSignature } from "./xiatian-models.mjs";

const open = promisify(execFile);
const client = { client_id: "xbuild-desktop" };

export function createXiatianHandlers({ dataRoot, saveProvider, settings, broadcast }) {
  const origin = new URL(process.env.XBUILD_XIATIAN_ORIGIN ?? "https://nowint.qzz.io").origin;
  const file = path.join(dataRoot, "settings", "xiatian-session.json");
  const keychainAccount = `XBuild:${origin}:${dataRoot}`;
  const keychainHelper = process.platform === "darwin" && process.env.XBUILD_KEYCHAIN_HELPER;
  const keychain = (operation, secret = "") => new Promise((resolve, reject) => {
    const child = spawn(keychainHelper, ["--xbuild-keychain", operation, keychainAccount], {
      stdio: ["pipe", "pipe", "ignore"], signal: AbortSignal.timeout(15000),
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.on("error", reject);
    child.stdin.on("error", reject);
    child.on("close", code => code === 0 ? resolve(stdout) : reject(Object.assign(new Error("Keychain operation failed."), { code })));
    child.stdin.end(secret);
  });
  let pending;
  let exchange;
  let refresh;
  let account;
  let relay;
  let issuingRelay;
  let guest;
  let issuingGuest;
  let guestModels = [];
  let loadingGuestCatalog;
  let activeSecret;
  let mutations = Promise.resolve();
  let envWrites = Promise.resolve();
  const read = async () => {
    if (keychainHelper) {
      try {
        return JSON.parse(await keychain("get"));
      } catch (error) {
        if (error.code !== 44) throw new Error("Could not read the Xiatian AI session from Keychain.");
      }
    }
    try {
      const saved = JSON.parse(await readFile(file, "utf8"));
      return saved.origin === origin ? saved : null;
    } catch {
      return null;
    }
  };
  const save = async (session) => {
    if (keychainHelper) {
      await keychain("put", JSON.stringify({ ...session, origin }))
        .catch(() => { throw new Error("Could not save the Xiatian AI session to Keychain."); });
      await unlink(file).catch(error => { if (error.code !== "ENOENT") throw error; });
      return;
    }
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(`${file}.tmp`, JSON.stringify({ ...session, origin }), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
  };
  async function request(route, { body, token, headers, method, timeout = 10000 } = {}) {
    const response = await fetch(new URL(route, origin), {
      method: method ?? (body ? "POST" : "GET"),
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
      headers: {
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    }).catch(() => { throw new Error("Xiatian AI gateway is unreachable."); });
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.success !== true) {
      const code = result?.code ?? "XIATIAN_REQUEST_FAILED";
      const message = code === "session_key_unavailable"
        ? "Xiatian AI could not issue a login credential. Activate an API key in Xiatian AI settings."
        : code === "guest_unavailable" ? "XBuild-Default free access is temporarily unavailable. Refresh models to retry or choose another provider."
        : response.status === 200 && typeof result?.message === "string" && result.message
          ? result.message.slice(0, 300) : `Xiatian AI request failed (${response.status}).`;
      throw Object.assign(new Error(message), {
        status: response.status,
        code,
      });
    }
    return { data: result.data, payload: result, cookies: response.headers.getSetCookie() };
  }
  const authHeaders = (session) => ({
    Origin: origin,
    "X-Auth-Session": session.session.sid,
    Cookie: `new_api_refresh=${session.refresh_token}`,
  });
  async function activeSession() {
    const session = await read();
    if (!session || session.access_expires_at > Date.now() / 1000 + 30) return session;
    refresh ??= (async () => {
      const { data, cookies } = await request("/api/user/auth/refresh", { method: "POST", headers: authHeaders(session) });
      const cookie = cookies.find((entry) => entry.startsWith("new_api_refresh="));
      if (!cookie) throw new Error("Xiatian AI did not return a renewed session.");
      const renewed = { ...data, refresh_token: cookie.split(";", 1)[0].slice("new_api_refresh=".length) };
      await save(renewed);
      return renewed;
    })().finally(() => { refresh = null; });
    return refresh;
  }
  async function profile(session) {
    const { data } = await request("/api/user/self", { token: session.access_token });
    const avatar = URL.parse(data.avatar_url ?? data.avatar ?? "", origin);
    return {
      username: data.username,
      name: data.display_name || data.username,
      avatar: (data.avatar_url || data.avatar) && avatar?.origin === origin ? avatar.href : null,
      group: data.group,
      quota: data.quota,
      usedQuota: data.used_quota,
      requests: data.request_count,
    };
  }
  const accountRequest = async (route, options) => {
    const session = await activeSession();
    if (!session) throw new Error("Sign in with Xiatian AI first.");
    return (await request(route, { ...options, token: session.access_token })).data;
  };
  async function guestCredential(force = false) {
    if (!force && guest?.expires_at > Date.now() / 1000 + 60) return guest;
    issuingGuest ??= (async () => {
      const { data } = await request("/api/xbuild/guest/session", { method: "POST", body: { client_id: "xbuild-desktop" } });
      if (typeof data?.api_key !== "string" || !data.api_key || typeof data?.group !== "string" ||
          !Array.isArray(data?.models) || !data.models.length) {
        throw new Error("XBuild free models are not available from XiatianAI.");
      }
      guest = { key: data.api_key, group: data.group, models: data.models.filter(model => typeof model === "string"), expires_at: Number(data.expires_at) || 0 };
      guestModels = [];
      return guest;
    })().finally(() => { issuingGuest = null; });
    return issuingGuest;
  }
  const cachedGuestCatalog = state => {
    const entries = state.xbuildCatalog?.models;
    if (!Array.isArray(entries)) return [];
    return entries.filter(entry => entry?.provider === "xbuild-default" &&
      entry.route?.provider === "xbuild-default" && typeof entry.route.group === "string" &&
      typeof entry.route.model === "string" && entry.route.keyId === null)
      .map(entry => ({ ...entry, cached: true }));
  };
  async function loadGuestCatalog(force = false) {
    if (loadingGuestCatalog) return loadingGuestCatalog;
    if (!force && guestModels.length) return guestModels;
    loadingGuestCatalog = refreshGuestCatalog(force).finally(() => { loadingGuestCatalog = null; });
    return loadingGuestCatalog;
  }
  async function refreshGuestCatalog(force) {
    const cached = cachedGuestCatalog(await settings.read());
    try {
      const grant = await guestCredential(force);
      const response = await fetch(new URL("/v1/models", origin), {
        headers: { Authorization: `Bearer ${grant.key}` }, redirect: "error", signal: AbortSignal.timeout(6000),
      }).catch(() => null);
      if (!response?.ok) throw Object.assign(new Error("Could not load XBuild-Default models."), { status: response?.status });
      const payload = await response.json().catch(() => null);
      if (!Array.isArray(payload?.data)) throw new Error("XBuild-Default model data unavailable.");
      const allowed = new Set(grant.models);
      const models = makeCatalog(payload.data.filter(row => allowed.has(typeof row === "string" ? row : row?.id)),
        { id: null, key: grant.key, group: grant.group }, null, "xbuild-default");
      if (!models.length) throw new Error("XBuild-Default has no available models.");
      guestModels = models;
      await settings.update(next => ({ ...next, xbuildCatalog: { models, updatedAt: Date.now() } }));
      return guestModels;
    } catch (error) {
      if (!cached.length) throw error;
      guestModels = cached;
      return guestModels;
    }
  }
  const serialize = action => {
    const operation = mutations.then(action);
    mutations = operation.catch(() => {});
    return operation;
  };
  const tokenDetails = id => accountRequest(`/api/token/${id}`);
  async function reveal(id) {
    if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid API key ID.");
    const { key } = await accountRequest(`/api/token/${id}/key`, { method: "POST" });
    if (typeof key !== "string" || !key) throw new Error("Xiatian AI did not return an API key.");
    return key.startsWith("sk-") ? key : `sk-${key}`;
  }
  async function credential(id) {
    if (id !== null) {
      const token = await tokenDetails(id);
      if (token.status !== ENABLED) throw Object.assign(new Error("This API key is unavailable. Choose an enabled key."), { status: 403 });
      const group = token.group || (await accountRequest("/api/user/self")).group;
      if (!group) throw new Error("Could not resolve the API key group.");
      return { id, key: activeSecret?.id === id ? activeSecret.key : await reveal(id), group, signature: tokenRoutingSignature(token) };
    }
    if (relay?.expires_at > Date.now() / 1000 + 60) return relay;
    issuingRelay ??= (async () => {
      const data = await accountRequest("/api/xbuild/session-key", { method: "POST" });
      if (typeof data?.api_key !== "string" || !data.api_key || typeof data.group !== "string" || !data.group) {
        throw new Error("Xiatian AI did not return a relay credential.");
      }
      return relay = { ...data, key: data.api_key };
    })().finally(() => { issuingRelay = null; });
    return issuingRelay;
  }
  async function fetchCatalog(grant) {
    const [response, pricing] = await Promise.all([
      fetch(new URL("/v1/models", origin), {
        headers: { Authorization: `Bearer ${grant.key}` }, redirect: "error", signal: AbortSignal.timeout(6000),
      }).catch(() => null),
      (async () => {
        const session = await activeSession();
        return (await request("/api/pricing", { token: session?.access_token, timeout: 2500 })).payload;
      })().catch(() => null),
    ]);
    if (!response?.ok) throw Object.assign(new Error("Could not load models for this API key."), { status: response?.status });
    const payload = await response.json().catch(() => null);
    if (!Array.isArray(payload?.data)) throw new Error("Model data unavailable.");
    return { models: makeCatalog(payload.data, grant, pricing), updatedAt: Date.now(), credentialId: grant.id ?? null, signature: grant.signature, stale: false };
  }
  function cachedCatalog(state) {
    const cache = state.xiatianCatalog;
    const id = state.xiatianActiveKeyId ?? null;
    if (!Array.isArray(cache?.models) || cache.credentialId !== id) return [];
    return cache.models.flatMap(entry => {
      if (entry?.route?.keyId === id && typeof entry.route.group === "string" && typeof entry.route.model === "string") return [{ ...entry, cached: !!cache.stale }];
      // Older catalog snapshots had no routing identity. Only the login grant's
      // known group can be recovered without a fresh token lookup.
      return id === null && typeof entry?.id === "string" && entry.group
        ? makeCatalog([entry], { group: entry.group }).map(model => ({ ...model, cached: true })) : [];
    });
  }
  async function catalog(force = false) {
    if (!force) return cachedCatalog(await settings.read());
    return serialize(async () => {
      const state = await settings.read();
      const id = state.xiatianActiveKeyId ?? null;
      try {
        const grant = await credential(id);
        const snapshot = await fetchCatalog(grant);
        await settings.update(state => ({ ...state, xiatianCatalog: snapshot }));
        activeSecret = id === null ? null : grant;
        return snapshot.models;
      } catch (error) {
        if ([401, 403, 404].includes(error.status)) {
          activeSecret = null;
          await settings.update(next => ({ ...next, xiatianCatalog: null }));
          broadcast({ kind: "account/updated" });
          throw error;
        }
        const models = cachedCatalog(state);
        if (!models.length) throw error;
        await settings.update(next => ({ ...next, xiatianCatalog: { ...state.xiatianCatalog, models, stale: true } }));
        return models.map(model => ({ ...model, cached: true }));
      }
    });
  }
  async function activate(id, { requireModels = true, selectProvider = false } = {}) {
    const grant = await credential(id);
    const snapshot = await fetchCatalog(grant);
    const state = await settings.read();
    const last = state.providers?.xiatianai?.model;
    const selected = resolveCatalogModel(snapshot.models, last, { legacy: true }) ?? snapshot.models[0];
    if (!selected && requireModels) throw new Error("This API key has no available models.");
    await settings.update(next => ({
      ...next, xiatianActiveKeyId: id, xiatianCatalog: snapshot,
      ...(next.providers?.xiatianai ? { providers: { ...next.providers, xiatianai: { ...next.providers.xiatianai, model: selected?.id ?? "" } } } : {}),
      ...(selectProvider && next.providers?.xiatianai ? { defaultProviderId: "xiatianai" } : {}),
    }));
    activeSecret = id === null ? null : grant;
    if (!state.providers?.xiatianai && selected) {
      await saveProvider({ id: "xiatianai", isBuiltin: true, baseUrl: `${origin}/v1`, model: selected.id });
    } else broadcast({ kind: "account/updated" });
  }
  async function bindProvider() {
    const models = await catalog(true);
    const lastModel = (await settings.read()).providers?.xiatianai?.model;
    const model = (resolveCatalogModel(models, lastModel, { legacy: true }) ?? models[0])?.id;
    if (!model) throw new Error("No models available.");
    await saveProvider({ id: "xiatianai", isBuiltin: true, baseUrl: `${origin}/v1`, model });
  }
  async function ensureDefaultProvider() {
    let state = await settings.read();
    const hasConfiguredDefault = !!state.providers?.[state.defaultProviderId] || !!state.provider?.baseUrl;
    if (state.providers?.["xbuild-default"]) {
      if (!hasConfiguredDefault) await settings.update(next => ({ ...next, defaultProviderId: "xbuild-default" }));
      return;
    }
    await saveProvider(
      { id: "xbuild-default", isBuiltin: true, baseUrl: `${origin}/v1`, model: "" },
      { activate: !hasConfiguredDefault },
    );
    const models = await loadGuestCatalog();
    await saveProvider(
      { id: "xbuild-default", isBuiltin: true, baseUrl: `${origin}/v1`, model: models[0].id },
      { activate: !hasConfiguredDefault },
    );
  }
  const keyList = async (page = 1) => accountRequest(`/api/token/?p=${page}&page_size=50`);
  return {
    catalog,
    guestCatalog: loadGuestCatalog,
    ensureDefaultProvider,
    async relayProvider(model, { forResume = false, route, providerId = "xiatianai" } = {}) {
      await mutations;
      const state = await settings.read();
      if (providerId === "xbuild-default") {
        const models = await loadGuestCatalog();
        const selection = model && !forResume ? resolveCatalogModel(models, model) :
          resolveCatalogModel(models, state.providers?.["xbuild-default"]?.model, { legacy: true }) ?? models[0];
        const grant = await guestCredential();
        const mismatch = () => new Error("The selected model is not available in the XBuild-Default group. Refresh models and choose an available model.");
        if (!selection || selection.group !== grant.group ||
            (route && (route.provider !== "xbuild-default" || route.group !== selection.group || route.model !== selection.route.model || route.keyId !== null))) throw mismatch();
        if (!forResume && !grant.models.includes(selection.route.model)) throw mismatch();
        return { baseUrl: `${origin}/v1`, ...(forResume ? {} : { apiKey: grant.key }), model: selection.route.model,
          maxTokens: 2048,
          api: selection.responses ? "openai-responses" : "openai-completions",
          supportsImages: selection.supportsImages, reasoning: selection.tags?.includes("Reasoning") };
      }
      const models = cachedCatalog(state);
      const selection = model && !forResume
        ? resolveCatalogModel(models, model, { legacy: false })
        : resolveCatalogModel(models, state.providers?.xiatianai?.model, { legacy: true }) ?? models[0];
      if (forResume && !selection) return null;
      const id = state.xiatianActiveKeyId ?? null;
      const mismatch = () => new Error("The selected model and group are unavailable with the current API key. Choose a model from the updated list.");
      if (!selection || (route && (route.provider && route.provider !== "xiatianai" || route.group !== selection.route.group || route.model !== selection.route.model || route.keyId !== id))) throw mismatch();
      const grant = forResume ? null : await credential(id).catch(async error => {
        if (error.message === "Xiatian AI gateway is unreachable." && activeSecret?.id === id) return activeSecret;
        if ([401, 403, 404].includes(error.status)) await catalog(true).catch(() => {});
        throw error;
      });
      if (grant && (grant.group !== selection.route.group || grant.signature !== state.xiatianCatalog?.signature)) {
        await catalog(true).then(() => broadcast({ kind: "account/updated" })).catch(() => {});
        throw mismatch();
      }
      const latest = await settings.read();
      if (grant && ((latest.xiatianActiveKeyId ?? null) !== id || !cachedCatalog(latest).some(entry => entry.id === selection.id))) throw mismatch();
      if (grant?.id) activeSecret = grant;
      return { baseUrl: `${origin}/v1`, ...(grant ? { apiKey: grant.key } : {}), model: selection.route.model,
        api: selection.responses ? "openai-responses" : "openai-completions",
        supportsImages: selection.supportsImages, reasoning: selection.tags?.includes("Reasoning") };
    },
    async "xiatian-account"({ op = "status", model, modelRoute, id, code, page, cwd, key, enabled, group } = {}) {
      if (op === "catalog") {
        if ((await settings.read()).defaultProviderId === "xbuild-default") {
          const models = await loadGuestCatalog(true);
          broadcast({ kind: "account/updated" });
          return { models };
        }
        let models;
        if (!(await settings.read()).providers?.xiatianai) {
          await bindProvider();
          models = await catalog();
        } else models = await catalog(true);
        broadcast({ kind: "account/updated" });
        return { models };
      }
      if (op === "inject-env") {
        if (typeof cwd !== "string" || !path.isAbsolute(cwd)) throw new Error("Choose a workspace folder.");
        const grant = await credential((await settings.read()).xiatianActiveKeyId ?? null);
        if (!grant.id) throw new Error("Activate an API key before writing the project environment.");
        const operation = envWrites.then(async () => {
          const file = path.join(await realpath(cwd), ".env");
          const info = await lstat(file).catch(error => { if (error.code !== "ENOENT") throw error; });
          if (info && (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024)) throw new Error("The project environment file is not a regular file.");
          const handle = info ? await openFile(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) : null;
          let original;
          try { original = handle ? await handle.readFile("utf8") : ""; }
          finally { await handle?.close(); }
          const base = original.replace(/^(?:export[ \t]+)?XIATIAN_AI_(?:BASE_URL|API_KEY)[ \t]*=.*(?:\r?\n|$)/gm, "").trimEnd();
          const temp = `${file}.${crypto.randomUUID()}.tmp`;
          try {
            await writeFile(temp, `${base ? `${base}\n` : ""}XIATIAN_AI_BASE_URL=${JSON.stringify(`${origin}/v1`)}\nXIATIAN_AI_API_KEY=${JSON.stringify(grant.key)}\n`, { flag: "wx", mode: 0o600 });
            await rename(temp, file);
          } finally { await unlink(temp).catch(() => {}); }
        });
        envWrites = operation.catch(() => {});
        await operation;
        return {};
      }
      if (op === "keys") return { ...await keyList(Math.max(1, Number(page) || 1)), activeKeyId: (await settings.read()).xiatianActiveKeyId ?? null };
      if (op === "key-reveal") return { key: await reveal(id) };
      if (op === "group-models") {
        if (typeof group !== "string") throw new Error("Select a valid group.");
        const effectiveGroup = group || (await accountRequest("/api/user/self")).group;
        if (!effectiveGroup) return { models: [] };
        const data = await accountRequest(`/api/user/models?${new URLSearchParams({ group: effectiveGroup })}`);
        return { models: Array.isArray(data) ? data : [] };
      }
      if (op === "key-create") {
        await accountRequest("/api/token/", { body: keyPayload(key ?? {}) });
        return {};
      }
      if (["key-update", "key-status", "key-delete", "key-activate"].includes(op)) {
        if (!(op === "key-activate" && id === null) && (!Number.isSafeInteger(id) || id < 1)) throw new Error("Invalid API key ID.");
        return serialize(async () => {
          if (op === "key-activate") {
            await activate(id, { selectProvider: true });
            return {};
          }
          if (op === "key-delete") await accountRequest(`/api/token/${id}`, { method: "DELETE" });
          if (op === "key-status") {
            if (typeof enabled !== "boolean") throw new Error("Invalid API key status.");
            await accountRequest("/api/token/?status_only=true", { method: "PUT", body: { id, status: enabled ? ENABLED : DISABLED } });
          }
          if (op === "key-update") {
            const next = keyPayload(key ?? {});
            const current = await tokenDetails(id);
            await accountRequest("/api/token/", { method: "PUT", body: {
              ...next, id, allow_ips: current.allow_ips,
              cross_group_retry: current.group === "auto" && next.group === "auto" && current.cross_group_retry === true,
            } });
          }
          if ((await settings.read()).xiatianActiveKeyId === id) {
            activeSecret = null;
            await settings.update(state => ({ ...state, xiatianCatalog: null }));
            const nextId = op === "key-delete" || (op === "key-status" && !enabled) ? null : id;
            try { await activate(nextId, { requireModels: false }); }
            catch {
              await settings.update(state => ({ ...state, xiatianActiveKeyId: nextId }));
              broadcast({ kind: "account/updated" });
              return { refreshFailed: true };
            }
          }
          return {};
        });
      }
      if (op === "redeem") {
        if (typeof code !== "string" || !code.trim()) throw new Error("Enter a redemption code.");
        return { quota: await accountRequest("/api/user/topup", { body: { key: code.trim() } }) };
      }
      if (op === "start") {
        const { data } = await request("/api/xbuild/device/start", { body: client });
        const url = new URL(data.verification_uri, origin);
        if (url.origin !== origin || url.pathname !== "/xbuild/device") throw new Error("Invalid Xiatian AI verification URL.");
        await open("/usr/bin/open", [url.href]);
        pending = { code: data.device_code, expires: Date.now() + data.expires_in * 1000 };
        return { waiting: true, interval: data.interval };
      }
      if (op === "cancel") {
        pending = null;
        return {};
      }
      if (op === "poll") {
        if (!pending || Date.now() >= pending.expires) {
          pending = null;
          throw new Error("Xiatian AI sign-in expired. Start again.");
        }
        const attempt = pending;
        exchange ??= (async () => {
          try {
            const { data } = await request("/api/xbuild/device/token", { body: { ...client, device_code: attempt.code } });
            if (pending !== attempt) return {};
            if (pending !== attempt) return {};
            await save(data);
            pending = null;
            const user = await profile(data);
            account = user;
            relay = null;
            activeSecret = null;
            await settings.update((state) => ({ ...state, xiatianActiveKeyId: null, xiatianCatalog: null }));
            broadcast({ kind: "xiatian-account", profile: account });
            await bindProvider().catch(() => {});
            return { profile: account, providerReady: !!(await settings.read()).xiatianCatalog };
          } catch (error) {
            if (error.code === "authorization_pending") return { waiting: true };
            throw error;
          }
        })().finally(() => { exchange = null; });
        return exchange;
      }
      if (op === "disconnect") {
        pending = null;
        await exchange?.catch(() => {});
        await refresh?.catch(() => {});
        const session = await read();
        if (session) {
          await request("/api/user/auth/logout", { method: "POST", token: session.access_token, headers: authHeaders(session) });
          if (keychainHelper) await keychain("delete").catch(error => {
            if (error.code !== 44) throw new Error("Could not remove the Xiatian AI session from Keychain.");
          });
          await unlink(file).catch(error => { if (error.code !== "ENOENT") throw error; });
        }
        account = null;
        relay = null;
        activeSecret = null;
        guest = null;
        guestModels = [];
        await settings.update((state) => ({
          ...state, xiatianActiveKeyId: null, xiatianCatalog: null,
          defaultProviderId: state.defaultProviderId === "xiatianai" ? (state.providers?.["xbuild-default"] ? "xbuild-default" : Object.keys(state.providers ?? {}).find(id => id !== "xiatianai") ?? null) : state.defaultProviderId ?? null,
        }));
        broadcast({ kind: "xiatian-account", profile: null });
        broadcast({ kind: "account/updated" });
        return {};
      }
      if (!["status", "dashboard", "use-model"].includes(op)) throw new Error("Unknown Xiatian AI action.");
      if (op === "status" && account) {
        if (!(await settings.read()).xiatianCatalog) void bindProvider().catch(() => {});
        return { profile: account };
      }
      if (op === "use-model" && modelRoute?.provider === "xbuild-default") {
        return serialize(async () => {
          const selected = resolveCatalogModel(await loadGuestCatalog(), model);
          if (!selected || ["provider", "group", "model", "keyId"].some(field => modelRoute[field] !== selected.route[field])) {
            throw new Error("The selected model is not available in the XBuild-Default group. Refresh models and choose an available model.");
          }
          await saveProvider({ id: "xbuild-default", isBuiltin: true, baseUrl: `${origin}/v1`, model });
          return {};
        });
      }
      const session = await activeSession();
      if (!session && op === "use-model") throw new Error("Sign in with Xiatian AI first.");
      if (!session) return { profile: null };
      if (op === "use-model") {
        return serialize(async () => {
          const state = await settings.read();
          const selected = resolveCatalogModel(cachedCatalog(state), model);
          if (!selected || !modelRoute || ["group", "model", "keyId"].some(field => modelRoute[field] !== selected.route[field])) {
            throw new Error("The selected model and group are unavailable with the current API key. Choose a model from the updated list.");
          }
          await saveProvider({ id: "xiatianai", isBuiltin: true, baseUrl: `${origin}/v1`, model });
          return {};
        });
      }
      account = await profile(session);
      if (op === "status") {
        const state = await settings.read();
        if (!state.providers?.xiatianai || !state.xiatianCatalog) void bindProvider().catch(() => {});
        else if (state.defaultProviderId === "xiatianai") void catalog(true).then(() => broadcast({ kind: "account/updated" })).catch(() => {});
        return { profile: account };
      }
      const token = session.access_token;
      const end = Math.floor(Date.now() / 1000);
      const activeKeyId = (await settings.read()).xiatianActiveKeyId ?? null;
      const queries = await Promise.allSettled([
        request("/api/user/self/groups", { token }),
        request(`/api/data/self?start_timestamp=${end - 7 * 86400}&end_timestamp=${end}`, { token }),
        activeKeyId ? request(`/api/token/${activeKeyId}`, { token }) : Promise.resolve({ data: null }),
      ]);
      const [groups, usage, activeKey] = queries.map((result) => result.status === "fulfilled" ? result.value.data : null);
      broadcast({ kind: "xiatian-account", profile: account });
      return {
        profile: account,
        activeKeyId,
        keyQuota: activeKey?.unlimited_quota ? null : activeKey?.remain_quota,
        models: await catalog(),
        groups,
        usage: Array.isArray(usage) ? usage.map(({ created_at, model_name, count, token_used, quota }) => ({ created_at, model_name, count, token_used, quota })) : null,
      };
    },
  };
}
