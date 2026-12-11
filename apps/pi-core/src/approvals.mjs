// 审批门：Pi 没有权限系统（spec §2），XBuild 在 beforeToolCall 钩子上实现审批。
// M1 策略：bash → 命令审批；edit/write → 文件修改审批；read/grep/find/ls 等只读工具放行。
// 拒绝以结构化 block 返回（模型可见原因），不抛协议错误。
const APPROVAL_TIMEOUT_MS = 120000;

const ALWAYS_ALLOWED = new Set(["read", "grep", "find", "ls"]);

export function createApprovalGate({ sendServerRequest }) {
  let nextApprovalId = 1;
  /** @type {Map<number, {resolve, timer}>} */
  const pending = new Map();

  const send = (frame) => sendServerRequest(frame);
  const log = (message) => process.stderr.write(`[pi-core] ${message}\n`);

  const requestDecision = (method, params) =>
    new Promise((resolve) => {
      const id = nextApprovalId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        log(`approval ${id} timed out; denying`);
        resolve({ decision: "deny", timedOut: true });
      }, APPROVAL_TIMEOUT_MS);
      pending.set(id, { resolve, timer });
      try {
        send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ decision: "deny", error: String(error?.message ?? error) });
      }
    });

  // 拒绝原因要准确：超时/取消/拒绝各有不同。
  const blocked = (fallback) => (result) => {
    if (result.decision === "allow") return undefined;
    const reason = result.timedOut
      ? "The approval request timed out."
      : result.cancelled
        ? "The user cancelled this tool call."
        : fallback;
    return { block: true, reason };
  };

  return {
    /** host 回来的审批应答帧：{id, result:{decision}}，decision ∈ accept|decline|cancel|acceptForSession（renderer 语义） */
    resolveApproval(frame) {
      const entry = pending.get(frame.id);
      if (!entry) {
        log(`approval response for unknown id ${frame.id}`);
        return false;
      }
      pending.delete(frame.id);
      clearTimeout(entry.timer);
      const raw = frame.result ?? {};
      const decision = raw.decision === "accept" || raw.decision === "acceptForSession" ? "allow" : "deny";
      entry.resolve({ decision, cancelled: raw.decision === "cancel" });
      return true;
    },
    /** AgentSession.agent.beforeToolCall 钩子实现 */
    beforeToolCall({ toolCall, args }) {
      const name = toolCall.name;
      if (ALWAYS_ALLOWED.has(name)) return undefined;
      if (name === "bash") {
        return requestDecision("item/commandExecution/requestApproval", {
          command: typeof args?.command === "string" ? args.command : JSON.stringify(args ?? {}),
          toolName: name,
          toolCallId: toolCall.id,
        }).then(blocked("The user declined this command."));
      }
      if (name === "edit" || name === "write") {
        return requestDecision("item/fileChange/requestApproval", {
          path: typeof args?.path === "string" ? args.path : undefined,
          toolName: name,
          toolCallId: toolCall.id,
          grantRoot: null,
        }).then(blocked("The user declined this file change."));
      }
      // 未知工具：默认询问（安全默认）
      return requestDecision("item/commandExecution/requestApproval", {
        toolName: name,
        toolCallId: toolCall.id,
        args,
      }).then(blocked("The user declined this tool."));
    },
    dispose() {
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.resolve({ decision: "deny" });
      }
      pending.clear();
    },
  };
}
