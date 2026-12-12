import { test } from "node:test";
import assert from "node:assert/strict";
import { createSettingsHandlers } from "../src/handlers/settings.mjs";

function memorySettings(initial = {}) {
  let value = structuredClone(initial);
  return {
    read: async () => structuredClone(value),
    write: async (next) => {
      value = structuredClone(next);
    },
  };
}

function fakeCoreManager() {
  return {
    request: async (method) => ({ method }),
    restart: async () => {},
  };
}

test("sidebar-state persists session metadata and ack state", async () => {
  const settings = memorySettings({ provider: { model: "m" } });
  const handlers = createSettingsHandlers({ settings, coreManager: fakeCoreManager(), broadcast: () => {} });
  assert.equal(typeof handlers["sidebar-state"], "function");

  const pinned = await handlers["sidebar-state"]({ operation: "metadata", id: "th-1", patch: { pinned: true, unread: true } });
  assert.equal(pinned.sessionMetadata["th-1"].pinned, true);
  assert.equal(pinned.sessionMetadata["th-1"].unread, true);
  assert.ok(pinned.revision >= 1);

  const acked = await handlers["session-ack"]({ id: "th-1", ackedAt: 123456 });
  assert.equal(acked.sessionMetadata["th-1"].ackedAt, 123456);
  assert.equal(acked.sessionMetadata["th-1"].pinned, true);
});

test("settings merges desktop config without exposing the provider key", async () => {
  const settings = memorySettings({ provider: { apiKey: "secret", model: "m" } });
  const handlers = createSettingsHandlers({ settings, coreManager: fakeCoreManager(), broadcast: () => {} });

  const saved = await handlers.settings({ sidebarPreferences: { groupBy: "custom" }, launchAutoOpenFiles: false });
  assert.deepEqual(saved.sidebarPreferences, { groupBy: "custom" });
  assert.equal(saved.launchAutoOpenFiles, false);
  assert.equal(saved.provider.apiKey, undefined);
  assert.equal(saved.provider.hasApiKey, true);
});
