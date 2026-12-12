import { sidebarConfig } from "./sidebar.mjs";

// 设置相关 desktop actions。API key 只落本地 settings 文件，不回传明文（安全约束）。
export function createSettingsHandlers({ settings, broadcast }) {
  const registry = (data) => ({
    ...(data.provider?.baseUrl ? { custom: { ...data.provider, id: "custom", name: "Custom Provider", isBuiltin: false } } : {}),
    ...data.providers,
  });
  const publicSettings = async () => {
    const data = await settings.read();
    const providers = registry(data);
    const provider = providers[Object.hasOwn(data, "defaultProviderId") ? data.defaultProviderId : "custom"] ?? {};
    return {
      provider: {
        baseUrl: provider.baseUrl ?? "",
        model: provider.model ?? "",
        hasApiKey: typeof provider.apiKey === "string" && provider.apiKey !== "",
      },
      chatTools: data.chatTools ?? {},
      defaultProviderId: data.defaultProviderId ?? (data.provider?.baseUrl ? "custom" : null),
      providers: Object.values(providers).filter(entry => entry && typeof entry === "object")
        .map(({ id, name, isBuiltin, baseUrl, model, apiKey }) => ({ id, name: id === "xbuild-default" ? "XBuild-Default" : isBuiltin ? "XiatianAI" : name, isBuiltin, baseUrl, model, hasApiKey: !!apiKey })),
    };
  };

  const saveProvider = async (provider, { activate = true } = {}) => {
    const builtin = ["xiatianai", "xbuild-default"].includes(provider.id) && provider.isBuiltin === true;
    const id = builtin ? provider.id : provider.id === "new" ? `custom-${crypto.randomUUID()}` : provider.id ?? "custom";
    if (!builtin && !/^custom(?:-[0-9a-f-]{36})?$/.test(id)) throw new Error("Invalid provider ID.");
    await settings.update((data) => {
      const providers = registry(data);
      const saved = providers[id] ?? {};
      const baseUrl = typeof provider.baseUrl === "string" ? provider.baseUrl : (saved.baseUrl ?? "");
      const model = typeof provider.model === "string" ? provider.model : (saved.model ?? "");
      const endpoint = URL.parse(baseUrl);
      if (!endpoint || !["http:", "https:"].includes(endpoint.protocol) || endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
          (!model.trim() && id !== "xbuild-default")) {
        throw Object.assign(new Error("Enter an HTTP(S) API base URL and a model ID."), { code: "INVALID_PROVIDER" });
      }
      let apiKey = !builtin && typeof provider.apiKey === "string" ? provider.apiKey.trim() : "";
      if (!builtin && !apiKey && saved.apiKey && URL.parse(saved.baseUrl)?.origin === endpoint.origin) apiKey = saved.apiKey;
      const name = typeof provider.name === "string" && provider.name.trim() ? provider.name.trim().slice(0, 80) : saved.name ?? "Custom Provider";
      const entry = { ...saved, id, name: id === "xbuild-default" ? "XBuild-Default" : builtin ? "XiatianAI" : name, isBuiltin: builtin, baseUrl, model: model.trim(), apiKey: builtin ? "" : apiKey };
      const { provider: legacy, ...rest } = data;
      const defaultProviderId = activate
        ? id
        : data.defaultProviderId ?? (data.provider?.baseUrl ? "custom" : "xbuild-default");
      return { ...rest, providers: { ...providers, [id]: entry }, defaultProviderId };
    });
    broadcast({ kind: "account/updated" });
    return { ok: true, id };
  };

  return {
    async settings(p) {
      if (p?.provider) return saveProvider({ baseUrl: p.provider.baseUrl, model: p.provider.model, apiKey: p.provider.apiKey });
      const patch = Object.fromEntries(["sidebarCollapsed", "sidebarWidth", "sidebarPreferences", "model", "effort", "locale", "theme", "cwd"]
        .filter((key) => p && Object.hasOwn(p, key)).map((key) => [key, p[key]]));
      if (Object.keys(patch).length) return settings.update((data) => sidebarConfig({ ...data, ...patch })).then(({ provider, providers, ...config }) => config);
      return publicSettings();
    },

    // 渲染层诊断日志（fire-and-forget）：落到 host stderr，真机排查用。
    async "renderer-log"(p) {
      const level = p?.level === "error" ? "error" : "info";
      const message = typeof p?.message === "string" ? p.message.slice(0, 2000) : String(p?.message ?? "");
      process.stderr.write(`[renderer:${level}] ${message}\n`);
      return null;
    },

    async "desktop-settings-read"() {
      return {};
    },

    async "model-settings"(p) {
      const op = p?.op;
      if (op === undefined || op === "read") return publicSettings();
      if (op === "provider-activate") {
        await settings.update((data) => {
          const providers = registry(data);
          if (!Object.hasOwn(providers, p.id) || (p.id === "xiatianai" && !data.xiatianCatalog)) throw new Error("Unknown or unavailable provider.");
          return { ...data, providers, defaultProviderId: p.id };
        });
        broadcast({ kind: "account/updated" });
        return { ok: true };
      }
      if (["connection-save", "provider-save", "codex-provider-save", "provider-remove"].includes(op)) {
        if (op === "provider-remove") {
          await settings.update(({ provider, ...data }) => {
            const id = p.id ?? "custom";
            if (["xiatianai", "xbuild-default"].includes(id)) throw new Error("Built-in providers cannot be removed.");
            const providers = { ...data.providers };
            delete providers[id];
            return { ...data, ...(id !== "custom" && provider ? { provider } : {}), providers, defaultProviderId: Object.hasOwn(providers, data.defaultProviderId) ? data.defaultProviderId : (providers["xbuild-default"] ? "xbuild-default" : providers.xiatianai && data.xiatianCatalog ? "xiatianai" : null) };
          });
          broadcast({ kind: "account/updated" });
          return { ok: true };
        }
        const { isBuiltin, ...provider } = p.provider ?? p.connection ?? {};
        return saveProvider(provider);
      }
      throw Object.assign(new Error(`Unsupported model-settings op: ${String(op)}`), { code: "UNSUPPORTED_OPERATION" });
    },
    saveProvider,

    async "codex-features"() {
      // M1：能力开关最小形状；Task 9 按 renderer 实际读取回填。
      return {};
    },

    async "tools-list"() {
      return {};
    },

    async cores() {
      return {
        cores: [{ id: "pi", engine: "pi", name: "XBuild", assistant: "XBuild", kind: "pi", current: true }],
        current: "pi",
      };
    },
  };
}
