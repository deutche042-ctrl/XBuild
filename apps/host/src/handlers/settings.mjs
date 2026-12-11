// 设置相关 desktop actions。API key 只落本地 settings 文件，不回传明文（安全约束）。
export function createSettingsHandlers({ settings, coreManager, broadcast }) {
  const publicSettings = async () => {
    const data = await settings.read();
    const provider = data.provider ?? {};
    return {
      provider: {
        baseUrl: provider.baseUrl ?? "",
        model: provider.model ?? "",
        hasApiKey: typeof provider.apiKey === "string" && provider.apiKey !== "",
      },
      chatTools: data.chatTools ?? {},
    };
  };

  const saveProvider = async (provider) => {
    const data = await settings.read();
    const before = JSON.stringify(data.provider ?? {});
    const next = { ...data };
    next.provider = {
      ...data.provider,
      baseUrl: typeof provider.baseUrl === "string" ? provider.baseUrl : (data.provider?.baseUrl ?? ""),
      model: typeof provider.model === "string" ? provider.model : (data.provider?.model ?? ""),
      ...(typeof provider.apiKey === "string" && provider.apiKey !== "" ? { apiKey: provider.apiKey } : {}),
    };
    await settings.write(next);
    // provider 变更影响 core 的 models.json：仅在真正变化时重启 core（host 拥有 core 生命周期，spec §6）。
    if (JSON.stringify(next.provider ?? {}) !== before) {
      coreManager.restart();
      broadcast({ kind: "account/updated" });
    }
    return { ok: true };
  };

  return {
    async settings(p) {
      if (p?.provider) return saveProvider(p.provider);
      return publicSettings();
    },

    async "desktop-settings-read"() {
      return {};
    },

    async "model-settings"(p) {
      const op = p?.op;
      if (op === undefined || op === "read") return publicSettings();
      if (["connection-save", "provider-save", "codex-provider-save", "provider-remove"].includes(op)) {
        if (op === "provider-remove") {
          const data = await settings.read();
          const next = { ...data, provider: {} };
          await settings.write(next);
          coreManager.restart();
          broadcast({ kind: "account/updated" });
          return { ok: true };
        }
        return saveProvider(p.provider ?? p.connection ?? {});
      }
      throw Object.assign(new Error(`Unsupported model-settings op: ${String(op)}`), { code: "UNSUPPORTED_OPERATION" });
    },

    async "codex-features"() {
      // M1：能力开关最小形状；Task 9 按 renderer 实际读取回填。
      return {};
    },

    async "tools-list"() {
      return {};
    },

    async cores() {
      return {
        cores: [{ id: "pi", engine: "pi", name: "Pi", kind: "pi", current: true }],
        current: "pi",
      };
    },
  };
}
