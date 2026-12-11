import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

// settings 文件：原子替换（同目录临时文件 + rename）。写入先 fsync，rename 在
// Windows 上遇到 EPERM/EACCES/EBUSY（杀毒/索引器/占用）时指数退避重试。
const RETRYABLE_RENAME = new Set(["EPERM", "EACCES", "EBUSY"]);
const renameWithRetry = async (from, to) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fsp.rename(from, to);
    } catch (error) {
      if (process.platform !== "win32" || attempt >= 6 || !RETRYABLE_RENAME.has(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt));
    }
  }
};

// 存储：读缓存 + 串行写入队列（并发写不会共用同一个临时文件）。
export function createSettingsStore(dataRoot) {
  const file = path.join(dataRoot, "settings", "settings.json");
  let cache = null;
  let queue = Promise.resolve();
  const load = () => {
    if (cache !== null) return cache;
    try {
      const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
      const parsed = JSON.parse(text);
      cache = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch {
      cache = {};
    }
    return cache;
  };
  const writeNow = async (next) => {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    const handle = await fsp.open(tmp, "w", 0o600);
    try {
      await handle.writeFile(JSON.stringify(next, null, 2) + "\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await renameWithRetry(tmp, file);
    } catch (error) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
    cache = next;
  };
  return {
    readSync() {
      return load();
    },
    async read() {
      return load();
    },
    write(next) {
      const run = queue.then(() => writeNow(next));
      queue = run.catch(() => {});
      return run;
    },
  };
}
