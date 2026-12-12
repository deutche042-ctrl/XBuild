import { applySidebarSectionOperation, sidebarSectionsFor } from "../../../desktop/electron/sidebar-sections-store.mjs";

export const record = (value) => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const ids = (value) => Array.isArray(value) ? [...new Set(value.filter((id) => typeof id === "string" && id))] : [];

export function sidebarConfig(value) {
  const input = record(value);
  const prefs = record(input.sidebarPreferences);
  const revision = input.sidebarRevision;
  return {
    ...input,
    sidebarRevision: Number.isSafeInteger(revision) && revision >= 0 ? revision : 0,
    sidebarWidth: Number.isFinite(input.sidebarWidth) ? Math.max(200, Math.min(420, input.sidebarWidth)) : 288,
    sidebarCollapsed: input.sidebarCollapsed === true,
    sidebarActiveTab: "code",
    sidebarPreferences: { ...prefs, collapsedGroups: ids(prefs.collapsedGroups) },
    sessionMetadata: Object.fromEntries(Object.entries(record(input.sessionMetadata)).filter(([, item]) => item === record(item))),
    customGroups: Array.isArray(input.customGroups) ? input.customGroups.filter((group) => typeof group?.id === "string" && typeof group.name === "string") : [],
    pinnedOrder: ids(input.pinnedOrder),
    projectOrder: ids(input.projectOrder),
  };
}

export function createSidebarHandlers({ settings, coreManager, broadcast }) {
  const snapshot = (config) => ({
    revision: config.sidebarRevision,
    sidebarWidth: config.sidebarWidth,
    sidebarCollapsed: config.sidebarCollapsed,
    sidebarActiveTab: config.sidebarActiveTab,
    sidebarPreferences: config.sidebarPreferences,
    sessionMetadata: config.sessionMetadata,
    customGroups: config.customGroups,
    pinnedOrder: config.pinnedOrder,
    projectOrder: config.projectOrder,
    sidebarSections: sidebarSectionsFor(config),
    codexPinnedSectionId: config.codexPinnedSectionId ?? null,
  });
  async function update(params = {}) {
    const operation = params?.operation ?? "read";
    if (operation === "read") return snapshot(sidebarConfig(await settings.read()));
    const threads = ["create-group", "section-assign"].includes(operation)
      ? await coreManager.request("thread/list", { all: true }, 15000) : null;
    const result = await settings.update((previous) => {
      const next = structuredClone(sidebarConfig(previous));
      if (operation === "metadata") {
        const { id, patch } = params;
        if (typeof id !== "string" || !id || ["__proto__", "constructor", "prototype"].includes(id)) throw new Error("Invalid session ID.");
        next.sessionMetadata[id] = { ...next.sessionMetadata[id], ...record(patch) };
      } else if (operation === "pinned-order" || operation === "project-order") {
        next[operation === "pinned-order" ? "pinnedOrder" : "projectOrder"] = ids(params.ids);
      } else if (!applySidebarSectionOperation(next, params, {
        knownSessionIds: () => new Set((threads?.data ?? []).map(({ id }) => id)),
        mirror: () => {},
      })) {
        throw new Error("Unsupported sidebar operation.");
      }
      next.sidebarRevision += 1;
      return next;
    });
    const state = snapshot(result);
    broadcast({ kind: "sidebar-state", state });
    return state;
  }
  return {
    "sidebar-state": update,
    "session-ack": ({ id, ackedAt }) => update({ operation: "metadata", id, patch: { ackedAt } }),
  };
}
