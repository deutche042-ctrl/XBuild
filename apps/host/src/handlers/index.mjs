// M1 动作注册表：agent（rpc/审批/会话/init）+ settings。
export async function registerHandlers({ dataRoot, settings, coreManager, broadcast, setCoreServerRequestSink }) {
  const { createAgentHandlers } = await import("./agent.mjs");
  const { createSettingsHandlers } = await import("./settings.mjs");
  const { createXiatianHandlers } = await import("./xiatian.mjs");
  const { createSidebarHandlers } = await import("./sidebar.mjs");
  const { createDesktopStateHandlers } = await import("./desktop-state.mjs");

  // 注意：settings.mjs 直接返回 handlers 对象；agent.mjs 返回 {handlers, onCoreServerRequest} 包装。
  const { saveProvider, ...app } = createSettingsHandlers({ settings, broadcast });
  const xiatian = createXiatianHandlers({
    dataRoot,
    saveProvider,
    settings,
    broadcast,
  });
  const { relayProvider, catalog, guestCatalog, ensureDefaultProvider, ...xiatianActions } = xiatian;
  const agent = createAgentHandlers({ coreManager, settings, broadcast, relayProvider, catalog, guestCatalog, ensureDefaultProvider });
  setCoreServerRequestSink(agent.onCoreServerRequest, agent.clearTurn);
  return { ...agent.handlers, ...app, ...xiatianActions, ...createSidebarHandlers({ settings, coreManager, broadcast }),
    ...createDesktopStateHandlers({ dataRoot, settings, broadcast }) };
}
