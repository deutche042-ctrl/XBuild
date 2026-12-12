// Settings and the small persisted desktop state the renderer owns.
// API keys stay in the local settings file and are never returned in clear text.
const plainObject = (value) => value && typeof value === "object" && !Array.isArray(value);
const stringArray = (value) => Array.isArray(value) ? value.filter((entry) => typeof entry === "string") : [];

export function desktopStateOf(data = {}) {
  return {
    revision: Number.isInteger(data.sidebarRevision) ? data.sidebarRevision : 0,
    sessionMetadata: plainObject(data.sessionMetadata) ? data.sessionMetadata : {},
    customGroups: Array.isArray(data.customGroups) ? data.customGroups : [],
    sidebarSections: Array.isArray(data.sidebarSections) ? data.sidebarSections : null,
    codexPinnedSectionId: typeof data.codexPinnedSectionId === "string" ? data.codexPinnedSectionId : null,
    sidebarPreferences: plainObject(data.sidebarPreferences) ? data.sidebarPreferences : {},
    pinnedOrder: stringArray(data.pinnedOrder),
    projectOrder: stringArray(data.projectOrder),
  };
}

export function publicSettingsOf(data = {}) {
  const provider = plainObject(data.provider) ? data.provider : {};
  const { apiKey: _apiKey, ...providerPublic } = provider;
  return {
    ...data,
    provider: {
      ...providerPublic,
      baseUrl: typeof provider.baseUrl === "string" ? provider.baseUrl : "",
      model: typeof provider.model === "string" ? provider.model : "",
      hasApiKey: typeof provider.apiKey === "string" && provider.apiKey !== "",
    },
    chatTools: plainObject(data.chatTools) ? data.chatTools : {},
  };
}

export function createSettingsHandlers({ settings, coreManager, broadcast = () => {} }) {
  const publicSettings = async () => publicSettingsOf(await settings.read());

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
    if (JSON.stringify(next.provider ?? {}) !== before) {
      coreManager.restart();
      broadcast({ kind: "account/updated" });
      broadcast({ kind: "config-updated", config: publicSettingsOf(next) });
    }
    return { ok: true };
  };

  const saveConfig = async (patch) => {
    const data = await settings.read();
    const next = { ...data };
    for (const [key, value] of Object.entries(patch ?? {})) {
      if (key === "provider" || value === undefined) continue;
      next[key] = value;
    }
    await settings.write(next);
    const config = publicSettingsOf(next);
    broadcast({ kind: "config-updated", config });
    return config;
  };

  const sidebarSnapshot = (data) => desktopStateOf(data);
  const writeSidebar = async (mutate, { broadcastState = true } = {}) => {
    const data = await settings.read();
    const next = {
      ...data,
      sessionMetadata: plainObject(data.sessionMetadata) ? { ...data.sessionMetadata } : {},
      customGroups: Array.isArray(data.customGroups) ? [...data.customGroups] : [],
      sidebarPreferences: plainObject(data.sidebarPreferences) ? { ...data.sidebarPreferences } : {},
      pinnedOrder: stringArray(data.pinnedOrder),
      projectOrder: stringArray(data.projectOrder),
      sidebarRevision: Number.isInteger(data.sidebarRevision) ? data.sidebarRevision : 0,
    };
    mutate(next);
    next.sidebarRevision += 1;
    await settings.write(next);
    const state = sidebarSnapshot(next);
    if (broadcastState) broadcast({ kind: "sidebar-state", state });
    return state;
  };

  const defaultSections = () => [
    { id: "pinned", kind: "pinned", v: 2, name: "", order: 0, sortBy: "recency", ascending: false, show: { metadata: false, emptyGroups: false }, collapsed: false, shown: true },
    { id: "routines", kind: "routines", v: 2, name: "", order: 1, sortBy: "recency", ascending: false, show: { metadata: false, emptyGroups: false }, collapsed: true, shown: false },
    { id: "sessions", kind: "sessions", v: 2, name: "", order: 2, groupBy: "date", sortBy: "recency", ascending: false, show: { metadata: false, emptyGroups: false }, collapsed: false, shown: true },
  ];
  const ensureSections = (state) => {
    if (!Array.isArray(state.sidebarSections)) state.sidebarSections = defaultSections();
  };
  const addKnownThread = (state, id) => {
    if (typeof id !== "string" || id === "") return;
    const threadIds = stringArray(state.threadIds);
    if (!threadIds.includes(id)) state.threadIds = [id, ...threadIds];
  };

  async function sidebarState(p = {}) {
    switch (p.operation) {
      case "metadata": {
        if (typeof p.id !== "string" || !plainObject(p.patch)) {
          throw Object.assign(new Error("Invalid session metadata request."), { code: "INVALID_PARAMS" });
        }
        return writeSidebar((state) => {
          state.sessionMetadata[p.id] = { ...(state.sessionMetadata[p.id] ?? {}), ...p.patch };
          addKnownThread(state, p.id);
        });
      }
      case "pinned-order":
        return writeSidebar((state) => {
          state.pinnedOrder = stringArray(p.ids);
        });
      case "project-order":
        return writeSidebar((state) => {
          state.projectOrder = stringArray(p.ids);
        });
      case "create-group": {
        const name = typeof p.name === "string" ? p.name.trim() : "";
        if (!name) throw Object.assign(new Error("Enter a group name."), { code: "INVALID_PARAMS" });
        return writeSidebar((state) => {
          const id = typeof p.id === "string" ? p.id : `cg-${crypto.randomUUID()}`;
          if (!state.customGroups.some((group) => group?.id === id)) state.customGroups.push({ id, name });
          for (const sessionId of new Set([p.sessionId, ...(Array.isArray(p.sessionIds) ? p.sessionIds : [])].filter((entry) => typeof entry === "string" && entry))) {
            state.sessionMetadata[sessionId] = { ...(state.sessionMetadata[sessionId] ?? {}), customGroupId: id };
            addKnownThread(state, sessionId);
          }
          state.sidebarPreferences = { ...state.sidebarPreferences, groupBy: "custom" };
          if (p.sections === true) {
            ensureSections(state);
            if (!state.sidebarSections.some((section) => section?.id === id)) {
              const sessionsIndex = state.sidebarSections.findIndex((section) => section?.kind === "sessions");
              state.sidebarSections.splice(sessionsIndex < 0 ? state.sidebarSections.length : sessionsIndex, 0, {
                id, kind: "manual", v: 2, name, order: 0, sortBy: "recency", ascending: false,
                show: { metadata: false, emptyGroups: false }, collapsed: false, shown: true, members: [],
              });
            }
          }
        });
      }
      case "rename-group":
        return writeSidebar((state) => {
          const name = typeof p.name === "string" ? p.name.trim() : "";
          if (!name) throw Object.assign(new Error("Enter a group name."), { code: "INVALID_PARAMS" });
          state.customGroups = state.customGroups.map((group) => group?.id === p.id ? { ...group, name } : group);
          if (Array.isArray(state.sidebarSections)) {
            state.sidebarSections = state.sidebarSections.map((section) => section?.id === p.id ? { ...section, name } : section);
          }
        });
      case "delete-group":
        return writeSidebar((state) => {
          state.customGroups = state.customGroups.filter((group) => group?.id !== p.id);
          for (const metadata of Object.values(state.sessionMetadata)) {
            if (plainObject(metadata) && metadata.customGroupId === p.id) metadata.customGroupId = null;
          }
          state.projectOrder = state.projectOrder.filter((key) => key !== `ccg::${p.id}`);
          if (Array.isArray(state.sidebarSections)) {
            state.sidebarSections = state.sidebarSections.filter((section) => section?.id !== p.id);
          }
        });
      case "sections-seed":
        return writeSidebar((state) => ensureSections(state));
      case "section-move":
        return writeSidebar((state) => {
          ensureSections(state);
          const from = state.sidebarSections.findIndex((section) => section?.id === p.id);
          if (from < 0 || state.sidebarSections[from]?.kind === "sessions") return;
          const [section] = state.sidebarSections.splice(from, 1);
          const maxIndex = Math.max(0, state.sidebarSections.length - 1);
          const index = Math.max(0, Math.min(maxIndex, Math.round(Number(p.index) || 0)));
          state.sidebarSections.splice(index, 0, section);
          state.sidebarSections = state.sidebarSections.map((entry, order) => ({ ...entry, order }));
        });
      case "section-view":
        return writeSidebar((state) => {
          ensureSections(state);
          if (!plainObject(p.view)) throw Object.assign(new Error("Invalid section view."), { code: "INVALID_PARAMS" });
          state.sidebarSections = state.sidebarSections.map((section) => {
            if (section?.id !== p.id) return section;
            return { ...section, ...p.view, show: { ...section.show, ...(plainObject(p.view.show) ? p.view.show : {}) } };
          });
        });
      case "section-assign":
        return writeSidebar((state) => {
          const keys = Array.isArray(p.keys) ? p.keys : [];
          for (const key of keys) {
            if (typeof key !== "string" || !key.startsWith("code:")) continue;
            const id = key.slice("code:".length);
            state.sessionMetadata[id] = { ...(state.sessionMetadata[id] ?? {}), customGroupId: p.sectionId ?? null };
            addKnownThread(state, id);
          }
        });
      default:
        throw Object.assign(new Error(`Unsupported sidebar operation: ${String(p.operation)}`), { code: "UNSUPPORTED_OPERATION" });
    }
  }

  return {
    async settings(p) {
      if (plainObject(p?.provider)) {
        const saved = await saveProvider(p.provider);
        const { provider: _provider, ...rest } = p;
        if (Object.keys(rest).length) await saveConfig(rest);
        return saved;
      }
      if (plainObject(p) && Object.keys(p).length) return saveConfig(p);
      return publicSettings();
    },

    async "desktop-settings-read"() {
      return publicSettings();
    },

    async "sidebar-state"(p) {
      return sidebarState(p);
    },

    async "session-ack"(p) {
      if (typeof p?.id !== "string") throw Object.assign(new Error("Invalid session id."), { code: "INVALID_PARAMS" });
      return writeSidebar((state) => {
        state.sessionMetadata[p.id] = { ...(state.sessionMetadata[p.id] ?? {}), ackedAt: Number(p.ackedAt) || Date.now() };
      });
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
      return {
        chatIn3p: { status: "supported" },
        btwChildSessions: false,
        goals: false,
        sideQuestions: false,
      };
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
