import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

// 设置与凭据的本地存储：原子写（临时文件 + rename），避免部分写入损坏（spec §7）。
export function createSettingsStore(dataRoot) {
  const file = path.join(dataRoot, "settings", "settings.json");
  let cache = null;
  let pending = Promise.resolve();
  const load = () => {
    if (cache) return cache;
    try {
      const value = JSON.parse(fs.readFileSync(file, "utf8"));
      cache = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
      cache = {};
    }
    return cache;
  };
  const update = (transform) => {
    const operation = pending.then(async () => {
      const next = await transform(load());
      await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${crypto.randomUUID()}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
      await fsp.rename(tmp, file);
      cache = next;
      return next;
    });
    pending = operation.catch(() => {});
    return operation;
  };
  return {
    /** 同步读（core-manager 拉起 core 时注入 env 用） */
    readSync() {
      return load();
    },
    async read() {
      return load();
    },
    update,
    write: (next) => update(() => next),
  };
}
