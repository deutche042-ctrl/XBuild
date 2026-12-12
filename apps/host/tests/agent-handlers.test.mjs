import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAgentHandlers } from "../src/handlers/agent.mjs";

function fakeCoreManager() {
  const sentResponses = [];
  return {
    sentResponses,
    request: async (method, params) => ({ method, params }),
    respondToServerRequest(id, result) {
      sentResponses.push({ id, result });
      return true;
    },
  };
}

test("rpc rejects methods outside the allowlist", async () => {
  const { handlers } = createAgentHandlers({ coreManager: fakeCoreManager(), settings: { read: async () => ({}) } });
  await assert.rejects(
    () => handlers.rpc({ method: "account/sendAddCreditsNudgeEmail", params: {} }),
    (error) => error.code === "UNSUPPORTED_METHOD",
  );
});

test("approval ledger registers server requests and respond forwards the decision", async () => {
  const events = [];
  const coreManager = fakeCoreManager();
  const agent = createAgentHandlers({ coreManager, settings: { read: async () => ({}) }, broadcast: (e) => events.push(e) });
  agent.onCoreServerRequest({ id: 7, method: "item/commandExecution/requestApproval", params: { command: "ls" } });
  const requestEvent = events.find((e) => e.kind === "request");
  assert.ok(requestEvent, "approval request broadcast");
  assert.equal(requestEvent.method, "item/commandExecution/requestApproval");
  assert.ok(requestEvent.approvalSnapshot.pending.some((entry) => entry.id === 7));

  const res = await agent.handlers.respond({ id: 7, decision: "accept" });
  assert.equal(res.ok, true);
  assert.deepEqual(coreManager.sentResponses, [{ id: 7, result: { decision: "accept" } }]);
  const res2 = await agent.handlers.respond({ id: 7, decision: "decline" }).catch((error) => error);
  assert.equal(res2.code, "INVALID_RESPONSE");
});

test("resume-sessions filters archived threads into renderer rows", async () => {
  const coreManager = {
    request: async (method) => {
      assert.equal(method, "thread/list");
      return {
        data: [
          { id: "a", name: "First", cwd: "/tmp", updatedAt: 100, createdAt: 90 },
          { id: "b", archived: true, cwd: "/tmp", updatedAt: 200 },
        ],
        nextCursor: null,
      };
    },
  };
  const { handlers } = createAgentHandlers({ coreManager, settings: { read: async () => ({}) } });
  const res = await handlers["resume-sessions"]({});
  assert.deepEqual(
    res.data.map((row) => row.id),
    ["a"],
  );
  assert.equal(res.data[0].name, "First");
});
