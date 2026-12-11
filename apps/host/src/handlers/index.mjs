// M1 动作注册表：agent（rpc/审批/会话/init）+ settings。
export async function registerHandlers({ settings, coreManager, broadcast, setCoreServerRequestSink }) {
  const { createAgentHandlers } = await import("./agent.mjs");
  const { createSettingsHandlers } = await import("./settings.mjs");

  const agent = createAgentHandlers({ coreManager, settings, broadcast });
  setCoreServerRequestSink((message) => agent.onCoreServerRequest(message));
  // 注意：settings.mjs 直接返回 handlers 对象；agent.mjs 返回 {handlers, onCoreServerRequest, onCoreState} 包装。
  const app = createSettingsHandlers({ settings, coreManager, broadcast });
  return { handlers: { ...agent.handlers, ...app }, onCoreState: agent.onCoreState };
}
