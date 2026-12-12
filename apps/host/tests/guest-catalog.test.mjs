import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAgentHandlers } from "../src/handlers/agent.mjs";
import { createXiatianHandlers } from "../src/handlers/xiatian.mjs";
import { createSettingsStore } from "../src/settings-store.mjs";

test("guest models are fetched after restart and cached only as a fallback", async () => {
  let available = true;
  let upstream = ["old-model"];
  const server = createServer((request, response) => {
    if (!available) return response.writeHead(503).end(JSON.stringify({ success: false }));
    if (request.url === "/api/xbuild/guest/session") {
      return response.end(JSON.stringify({ success: true, data: {
        api_key: "temporary-test-key", group: "XBuild-Default",
        models: upstream, expires_at: Date.now() / 1000 + 900,
      } }));
    }
    if (request.url === "/v1/models") {
      return response.end(JSON.stringify({ data: upstream.map(id => ({ id })) }));
    }
    return response.writeHead(404).end();
  });
  const dataRoot = await mkdtemp(path.join(tmpdir(), "xbuild-test-catalog-"));
  const previousOrigin = process.env.XBUILD_XIATIAN_ORIGIN;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    process.env.XBUILD_XIATIAN_ORIGIN = `http://127.0.0.1:${server.address().port}`;
    const settings = createSettingsStore(dataRoot);
    await settings.write({
      defaultProviderId: "xbuild-default",
      providers: { "xbuild-default": { id: "xbuild-default", model: "xbuild-default:XBuild-Default:old-model" } },
    });
    const listAfterRestart = () => {
      const settings = createSettingsStore(dataRoot);
      const { guestCatalog } = createXiatianHandlers({ dataRoot, settings });
      const { handlers } = createAgentHandlers({ settings, guestCatalog });
      return handlers.rpc({ method: "model/list" });
    };
    const initial = await listAfterRestart();
    assert.equal(initial.models[0].route.model, "old-model");
    upstream = ["replacement-model", "additional-model"];
    const restarted = await listAfterRestart();
    assert.deepEqual(restarted.models.map(entry => entry.route.model), ["replacement-model", "additional-model"]);
    assert.equal(restarted.models.find(entry => entry.isDefault)?.route.model, "replacement-model");
    available = false;
    const offline = await listAfterRestart();
    assert.deepEqual(offline.models.map(entry => entry.route.model), ["replacement-model", "additional-model"]);
    assert.ok(offline.models.every(entry => entry.cached));
  } finally {
    if (previousOrigin === undefined) delete process.env.XBUILD_XIATIAN_ORIGIN;
    else process.env.XBUILD_XIATIAN_ORIGIN = previousOrigin;
    server.close();
    await rm(dataRoot, { recursive: true, force: true });
  }
});
