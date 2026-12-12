export async function registerHandlers({ settings, coreManager, broadcast, setCoreServerRequestSink }) {
  const { createAgentHandlers } = await import("./agent.mjs");
  const { createSettingsHandlers } = await import("./settings.mjs");
  const { createCompatibilityHandlers } = await import("../action-compat.mjs");

  const agent = createAgentHandlers({ coreManager, settings, broadcast });
  setCoreServerRequestSink((message) => agent.onCoreServerRequest(message));
  const app = createSettingsHandlers({ settings, coreManager, broadcast });
  const compatibility = createCompatibilityHandlers();
  return {
    handlers: { ...compatibility, ...agent.handlers, ...app },
    onCoreState: agent.onCoreState,
  };
}
