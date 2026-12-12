// 审批门：Pi 没有权限系统（spec §2），XBuild 在 beforeToolCall 钩子上实现审批。
// M1 策略：bash → 命令审批；edit/write → 文件修改审批；read/grep/find/ls 等只读工具放行。
// 拒绝以结构化 block 返回（模型可见原因），不抛协议错误。
const APPROVAL_TIMEOUT_MS = 120000;

const ALWAYS_ALLOWED = new Set(["read", "grep", "find", "ls"]);

export function createApprovalGate({ sendServerRequest }) {
  let nextApprovalId = 1;
  /** @type {Map<number, (decision: {decision: string}) => void>} */
  const pending = new Map();

  const send = (frame) => sendServerRequest(frame);
  const log = (message) => process.stderr.write(`[pi-core] ${message}\n`);

  const requestDecision = (method, params, signal) =>
    new Promise((resolve) => {
      if (signal?.aborted) {
        resolve({ decision: "deny" });
        return;
      }
      const id = nextApprovalId++;
      const finish = (decision) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        pending.delete(id);
        resolve(decision);
      };
      const abort = () => finish({ decision: "deny", cancelled: true });
      const timer = setTimeout(() => {
        log(`approval ${id} timed out; denying`);
        finish({ decision: "deny", timedOut: true });
      }, APPROVAL_TIMEOUT_MS);
      pending.set(id, finish);
      signal?.addEventListener("abort", abort, { once: true });
      send({ id, method, params });
    });

  return {
    /** host 回来的审批应答帧：{id, result:{decision}}，decision ∈ accept|decline|cancel|acceptForSession（renderer 语义） */
    resolveApproval(frame) {
      const resolve = pending.get(frame.id);
      if (!resolve) {
        log(`approval response for unknown id ${frame.id}`);
        return false;
      }
      const raw = frame.result ?? {};
      const decision = raw.decision === "accept" || raw.decision === "acceptForSession" ? "allow" : "deny";
      resolve({ decision, cancelled: raw.decision === "cancel" });
      return true;
    },
    /** AgentSession.agent.beforeToolCall 钩子实现 */
    beforeToolCall({ toolCall, args }, location, signal) {
      const name = toolCall.name;
      if (ALWAYS_ALLOWED.has(name)) return undefined;
      const item = { ...location, itemId: toolCall.id, toolName: name, toolCallId: toolCall.id };
      if (name === "bash") {
        return requestDecision("item/commandExecution/requestApproval", {
          ...item,
          command: typeof args?.command === "string" ? args.command : JSON.stringify(args ?? {}),
        }, signal).then((decision) => (decision.decision === "allow" ? undefined : { block: true, reason: "The user declined this command." }));
      }
      if (name === "edit" || name === "write") {
        return requestDecision("item/fileChange/requestApproval", {
          ...item,
          path: typeof args?.path === "string" ? args.path : undefined,
          grantRoot: null,
        }, signal).then((decision) => (decision.decision === "allow" ? undefined : { block: true, reason: "The user declined this file change." }));
      }
      // 未知工具：默认询问（安全默认）
      return requestDecision("item/commandExecution/requestApproval", {
        ...item,
        args,
      }, signal).then((decision) => (decision.decision === "allow" ? undefined : { block: true, reason: "The user declined this tool." }));
    },
    dispose() {
      for (const resolve of pending.values()) resolve({ decision: "deny" });
      pending.clear();
    },
  };
}
