// WS 帧协议：每帧一个 JSON 对象 + LF。
// 与 host 侧实现（apps/host/src/ws.js）逐字节同形；与 core 协议（docs/protocols/core-protocol.md）分帧规则一致。

/** @param {unknown} obj @returns {string} */
export const encodeFrame = (obj) => JSON.stringify(obj) + "\n";

/** @param {string | ArrayBuffer | Uint8Array} buffer @returns {any[]} */
export function decodeFrames(buffer) {
  const text = typeof buffer === "string" ? buffer : new TextDecoder().decode(buffer);
  const frames = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    frames.push(JSON.parse(line));
  }
  return frames;
}

/**
 * 请求/响应关联表。id 由调用方分配（0 保留给 fire-and-forget，不入表）。
 */
export function createPendingMap() {
  /** @type {Map<number|string, {resolve:(v:any)=>void, reject:(e:Error)=>void}>} */
  const pending = new Map();
  return {
    add(id) {
      return new Promise((resolve, reject) => pending.set(id, { resolve, reject }));
    },
    /** @returns {boolean} 是否有对应未决请求 */
    settle(frame) {
      const entry = pending.get(frame.id);
      if (!entry) return false;
      pending.delete(frame.id);
      if (frame.ok) entry.resolve(frame.result);
      else entry.reject(Object.assign(new Error(frame.error?.message ?? `desktop call failed (${frame.error?.code ?? "unknown"})`), frame.error?.code ? { code: frame.error.code } : {}));
      return true;
    },
    rejectAll(error) {
      for (const entry of pending.values()) entry.reject(error);
      pending.clear();
    },
    get size() {
      return pending.size;
    },
  };
}
