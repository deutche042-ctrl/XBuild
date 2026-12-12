// The renderer is a broad desktop surface. This host implements the session
// path and returns explicit capability-shaped defaults for optional UI that is
// not part of the Pi integration, instead of rejecting the call with
// NOT_IMPLEMENTED (which produces user-visible action toasts).
import os from "node:os";
import path from "node:path";

export const IMPLEMENTED_ACTIONS = new Set([
  "init",
  "rpc",
  "respond",
  "steer",
  "interrupt",
  "reconnect",
  "resume-sessions",
  "session-rail-meta",
  "session-action",
  "render-error",
  "settings",
  "sidebar-state",
  "session-ack",
  "model-settings",
  "desktop-settings-read",
  "codex-features",
  "tools-list",
  "cores",
]);

export const GRACEFUL_ACTIONS = new Set([
  "account-auth",
  "attachments",
  "attachments:inspect",
  "attachments:stage",
  "background-read",
  "background-terminate",
  "branch-checkout",
  "branch-on-origin",
  "branch-switch-check",
  "branch-switch-resolve",
  "bypass-carry-clear",
  "capture-screenshot",
  "chat-artifacts",
  "chat-branches",
  "chat-feedback",
  "chat-import",
  "check",
  "codex-trust-project",
  "computer-use:in-use",
  "context-usage",
  "convert-document",
  "cowork-rewind",
  "custom-commands",
  "customize",
  "delete",
  "default-browser-name",
  "desktop-edit-config",
  "desktop-free-disk-space",
  "detected-projects",
  "dictation",
  "discard",
  "dismiss-recent-folder",
  "extensions",
  "external",
  "file",
  "file-edit-dirty",
  "file:document-bytes",
  "file:edit-read",
  "file:folder-offer",
  "file:gone",
  "file:preview-frame",
  "file:preview-frame-release",
  "file:reveal-session",
  "file:save",
  "files",
  "files:search",
  "files:watch",
  "folder",
  "forget-sessions",
  "github-issues",
  "home-shape",
  "image:copy",
  "image:read",
  "image:save",
  "inspect",
  "install",
  "installed-editors",
  "layout-command-result",
  "list",
  "local-artifacts",
  "local-environment",
  "local-projects",
  "local-routines",
  "login",
  "mcp-app:call-tool",
  "mcp-app:list-resources",
  "mcp-app:read-resource",
  "mcp-app:servers",
  "mcp-app:tool-states",
  "media:data-url",
  "menu-state",
  "models",
  "monitor-stop",
  "navigation-state",
  "open-file-dialog",
  "open-in-editor",
  "open-terminal",
  "pick",
  "pick-dir",
  "plan-effort",
  "popout-add-to-prompt",
  "popout-always-on-top",
  "popout-dock",
  "popout-handback",
  "popout-open",
  "popout-open-file",
  "popout-session-view",
  "popout-state",
  "popout-sync",
  "prepare-worktree",
  "preview-address-navigate",
  "preview-agent-file",
  "preview-allowed-origin-add",
  "preview-allowed-origin-remove",
  "preview-allowed-origins",
  "preview-allowed-origins-clear",
  "preview-attach",
  "preview-auto-verify",
  "preview-capture",
  "preview-clear-data",
  "preview-detect",
  "preview-download-reveal",
  "preview-emulate",
  "preview-external",
  "preview-focus",
  "preview-history",
  "preview-last-frame",
  "preview-last-frame-discard",
  "preview-link-open",
  "preview-navigate",
  "preview-occlude",
  "preview-open-file",
  "preview-selection",
  "preview-server-logs",
  "preview-server-start",
  "preview-server-stop",
  "preview-state",
  "preview-storage",
  "preview-tab-activate",
  "preview-tab-close",
  "preview-tab-external",
  "preview-tab-new",
  "preview-tab-reopen",
  "preview-tab-reorder",
  "preview-use-server",
  "provider-models",
  "provider-test",
  "recent-folder-sessions",
  "repo-identities",
  "reveal",
  "reveal-config-file",
  "reveal-folder",
  "reveal-item",
  "reveal-settings",
  "reveal-tool-file",
  "save",
  "saved-environments",
  "saved-workflows",
  "schedule-stop",
  "session-popout-dock",
  "session-popout-pin",
  "session-popout-state",
  "slash-export",
  "slash-rewind",
  "stats",
  "surface-workspace",
  "task-backlog-dismiss",
  "task-backlog-file",
  "task-backlog-list",
  "task-proposals",
  "test",
  "thread-search",
  "thread-tools",
  "turn-plan:available-next-actions",
  "watch-record:dismiss-pill",
  "watch-record:start",
  "watch-record:take",
  "window-on-screen",
  "window-open",
  "window-raise",
  "window-side-sessions",
  "workflow-list",
  "workflow-member",
  "workflow-pause",
  "workflow-pick",
  "workflow-save",
  "workflow-start",
  "workflow-stop",
  "workspace-git-branches",
  "workspace-git-commits",
  "workspace-git-diff",
  "workspace-git-file-patch",
  "workspace-git-file-text",
  "workspace-git-image",
  "workspace-git-status",
  "workspace-info",
  "workspace-pull-request",
  "worktree-remove",
  "worktree-status",
  "window-layout",
  "split-menu-state",
  "terminal:hello",
  "terminal:create",
  "terminal:attach",
  "terminal:wait",
  "terminal:run",
  "terminal:adopt",
  "terminal:close",
  "terminal:rename",
  "terminal:restart",
  "terminal:resize",
  "terminal:detach",
  "terminal:clear",
  "terminal:paths",
  "terminal:probe",
  "terminal:ready",
]);

export function classifyRendererAction(action) {
  if (IMPLEMENTED_ACTIONS.has(action)) return "implemented";
  if (GRACEFUL_ACTIONS.has(action)) return "degraded";
  return undefined;
}

function gracefulDefault(action, params = {}) {
  if (action === "computer-use:in-use" || action === "background-read" || action === "workflow-list") return [];
  if (action === "stats") return { dailyActivity: [], rememberedActionCenterCounts: { sessions: 0, projects: 0, prs: 0 } };
  if (action === "context-usage") return null;
  if (action === "home-shape") {
    return { displayName: "", rememberedActionCenterCounts: { sessions: 0, projects: 0, prs: 0 } };
  }
  if (action === "menu-state") return { canGoBack: false, canGoForward: false, hasSelection: false };
  if (action === "navigation-state") return { canGoBack: false, canGoForward: false };
  if (action === "window-on-screen") return true;
  if (action === "popout-state" || action === "session-popout-state") return { config: null, alwaysOnTop: false };
  if (action === "surface-workspace") {
    return { cwd: typeof params.cwd === "string" && params.cwd ? params.cwd : path.join(os.homedir(), "Documents", "XBuild") };
  }
  if (action === "external") return { opened: false, url: typeof params.url === "string" ? params.url : null };
  if (action === "default-browser-name") return null;
  if (action === "dictation") return { available: false, reason: null, devices: [] };
  if (action === "task-proposals") return {};
  if (action === "folder" || action === "local-projects") {
    return { canceled: true, cwd: "", path: null, projects: [], data: [], items: [] };
  }
  if (action === "open-file-dialog" || action === "pick" || action === "pick-dir") {
    return { canceled: true, paths: [], path: null, files: [] };
  }
  if (action === "thread-search" || action === "files:search") return { data: [], matches: [], files: [] };
  if (action === "file" || action === "file:edit-read" || action === "file:document-bytes") {
    return { content: null, text: null, path: params.path ?? null, bytes: null };
  }
  if (action === "files") return { files: [], entries: [], data: [] };
  if (action === "preview-state") return { status: "unavailable", url: null, tabs: [] };
  if (action === "preview-server-logs" || action === "preview-history") return { logs: [], entries: [] };
  if (action === "workspace-git-status") return { isRepo: false, cwd: params.cwd ?? "", branch: null, files: [] };
  if (action === "workspace-git-branches") return { branches: [], data: [] };
  if (action === "workspace-git-diff" || action === "workspace-git-file-patch" || action === "workspace-git-file-text") return { diff: "", patch: "", text: "" };
  if (action === "workspace-info") return { cwd: params.cwd ?? "", branch: null, isRepo: false, projects: [] };
  if (action === "local-routines" || action === "saved-workflows" || action === "workflow-list") return { data: [], routines: [], workflows: [] };
  if (action === "local-artifacts" || action === "chat-artifacts") return { data: [], artifacts: [] };
  if (action === "chat-branches") return { data: [], branches: [] };
  if (action === "chat-feedback") return { data: [], feedback: [] };
  if (action === "saved-environments") return { data: [], environments: [] };
  if (action === "installed-editors") return { editors: [] };
  if (action === "desktop-free-disk-space") return { free: null, total: null, available: null };
  if (action === "custom-commands") return { commands: [], data: [] };
  if (action === "customize") return {};
  if (action === "file:save" || action === "save" || action === "install" || action === "delete" || action === "discard") {
    return { ok: false, unsupported: true, canceled: true };
  }
  if (action === "reveal" || action === "reveal-folder" || action === "reveal-item" || action === "reveal-tool-file" ||
      action === "reveal-settings" || action === "reveal-config-file" || action === "open-in-editor" || action === "open-terminal") {
    return { ok: false, unsupported: true, opened: false };
  }
  return {
    ok: false,
    unsupported: true,
    data: [],
    items: [],
    rows: [],
    entries: [],
    sessions: [],
    workflows: [],
    runs: [],
    servers: [],
    artifacts: [],
  };
}

export function createCompatibilityHandlers() {
  const handlers = {};
  for (const action of GRACEFUL_ACTIONS) {
    handlers[action] = async (params) => gracefulDefault(action, params);
  }
  handlers["render-error"] = async (params) => {
    const detail = {
      message: typeof params?.message === "string" ? params.message : "unknown render error",
      stack: typeof params?.stack === "string" ? params.stack : "",
      context: params?.context ?? {},
    };
    process.stderr.write(`[renderer] ${JSON.stringify(detail)}\n`);
    return { ok: true };
  };
  return handlers;
}
