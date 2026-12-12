import { stat, statfs, readdir, readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { record } from "./sidebar.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

const exec = promisify(execFile);
const directory = async (cwd) => typeof cwd === "string" && path.isAbsolute(cwd) && !!(await stat(cwd).catch(() => null))?.isDirectory();

async function commands(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !/^[\w-]+\.md$/.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    if ((await stat(file)).size > 65536) continue;
    files.push({ name: entry.name.slice(0, -3), path: file, text: await readFile(file, "utf8") });
    if (files.length === 100) break;
  }
  return { dir, files };
}

const validEnv = row => typeof row?.id === "string" && typeof row.name === "string" &&
  typeof row.target?.cwd === "string" && path.isAbsolute(row.target.cwd) &&
  (row.target.additionalFolders == null || (Array.isArray(row.target.additionalFolders) &&
    row.target.additionalFolders.every(folder => typeof folder === "string" && path.isAbsolute(folder))));
function environments(raw) {
  const rows = Array.isArray(raw?.environments) ? raw.environments.filter(validEnv) : [];
  return { version: 4, revision: Number.isSafeInteger(raw?.revision) ? raw.revision : 0,
    selectionRevision: Number.isSafeInteger(raw?.selectionRevision) ? raw.selectionRevision : 0,
    environments: rows, selectedId: rows.find(row => row.id === raw?.selectedId)?.id ?? null,
    starred: Array.isArray(raw?.starred) ? raw.starred.filter(id => typeof id === "string") : [] };
}

const editors = [{ type: "vscode", name: "Visual Studio Code" }, { type: "cursor", name: "Cursor" },
  { type: "zed", name: "Zed" }, { type: "xcode", name: "Xcode" }];
export function createDesktopStateHandlers({ dataRoot, settings, broadcast }) {
  const windowState = {};
  const remember = (key) => async (value) => {
    if (value && typeof value === "object" && !Array.isArray(value)) windowState[key] = value;
    return windowState[key] ?? null;
  };
  return {
    "file-edit-dirty"({ paths }) {
      windowState.dirty = Array.isArray(paths) ? paths.filter(file => typeof file === "string") : [];
      return windowState.dirty.length;
    },
    "default-browser-name": () => null,
    "computer-use:in-use": () => [],
    dictation({ op }) {
      if (op === "availability") return null;
      throw Object.assign(new Error("此版本尚不支持听写"), { code: "native_unavailable" });
    },
    async "installed-editors"() {
      const installed = [];
      for (const editor of editors) if (await directory(`/Applications/${editor.name}.app`)) installed.push(editor);
      return installed;
    },
    async "open-in-editor"({ type, path: target }) {
      const editor = editors.find(item => item.type === type);
      if (!editor || typeof target !== "string" || !path.isAbsolute(target)) throw new Error("请选择可用的编辑器和文件");
      await exec("/usr/bin/open", ["-a", editor.name, target], { timeout: 5000 });
      return { ok: true };
    },
    async "custom-commands"({ op, cwd }) {
      if (op !== "list") throw new Error("不支持此命令操作");
      return { global: await commands(path.join(dataRoot, "commands")),
        project: await directory(cwd) ? await commands(path.join(cwd, ".code-desktop", "commands")) : null };
    },
    async "saved-environments"({ op, value, id }) {
      if (op === "list") return environments(settings.readSync().savedEnvironments);
      let environment;
      const { savedEnvironments: snapshot } = await settings.update(data => {
        const next = environments(data.savedEnvironments);
        const exists = next.environments.some(row => row.id === id);
        if (op === "save") {
          environment = { ...value, id: id ?? randomUUID() };
          if (!validEnv(environment) || !environment.name.trim() || (id != null && !exists)) throw new Error("无效的工作环境");
          next.environments = exists ? next.environments.map(row => row.id === id ? environment : row) : [...next.environments, environment];
        } else if (op === "star" && typeof id === "string") {
          next.starred = next.starred.includes(id) ? next.starred.filter(key => key !== id) : [...next.starred, id];
        } else if (op === "select" && (id === null || exists)) {
          next.selectedId = id;
          next.selectionRevision++;
        } else if (op === "delete" && exists) {
          next.environments = next.environments.filter(row => row.id !== id);
          next.starred = next.starred.filter(key => key !== id && key !== `preset:${id}`);
          if (next.selectedId === id) { next.selectedId = null; next.selectionRevision++; }
        } else throw new Error("工作环境不可用");
        next.revision++;
        return { ...data, savedEnvironments: next };
      });
      broadcast({ kind: "saved-environments", snapshot });
      return { snapshot, environment };
    },
    async "task-proposals"({ operation, parentId, childId, taskId, outcome }) {
      const snapshot = data => ({ revision: data.sidebarRevision ?? 0, taskProposals: record(data.taskProposals) });
      if (operation === "read") return snapshot(settings.readSync());
      if (!parentId || typeof parentId !== "string" || !/^task_[0-9a-f]{8}$/.test(taskId)) throw new Error("无效的任务");
      const data = await settings.update(previous => {
        const next = { ...previous, sidebarRevision: snapshot(previous).revision + 1 };
        if (operation === "started" && typeof childId === "string" && childId) {
          const metadata = record(previous.sessionMetadata);
          next.sessionMetadata = { ...metadata, [childId]: { ...record(metadata[childId]), parentId,
            spawnedFrom: { sessionId: parentId, taskId, proposal: true } } };
        } else if (operation === "outcome" && ["dismissed", "sent_here", "start_failed"].includes(outcome)) {
          const outcomes = snapshot(previous).taskProposals;
          next.taskProposals = { ...outcomes, [parentId]: { ...record(outcomes[parentId]), [taskId]: outcome } };
        } else throw new Error("无效的任务状态");
        return next;
      });
      const state = { ...snapshot(data), sessionMetadata: data.sessionMetadata };
      broadcast({ kind: "sidebar-state", state });
      return state;
    },
    "home-shape"() {
      const { displayName, rememberedActionCenterCounts } = settings.readSync();
      return { displayName: typeof displayName === "string" ? displayName : "", rememberedActionCenterCounts: record(rememberedActionCenterCounts) };
    },
    stats: () => settings.readSync().activityStats ?? null,
    "window-layout": remember("layout"),
    "navigation-state": remember("navigation"),
    "menu-state": remember("menu"),
    "split-menu-state": remember("split"),
    "window-side-sessions": remember("sessions"),
    async "desktop-free-disk-space"() {
      const disk = await statfs(dataRoot).catch(() => null);
      return disk ? disk.bavail * disk.bsize : null;
    },
    async "workspace-info"({ cwd } = {}) {
      if (!await directory(cwd)) return { cwd, isRepo: false };
      try {
        const options = { cwd, timeout: 3500, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } };
        const { stdout } = await exec("git", ["rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD"], options);
        const [root, branch] = stdout.trim().split("\n");
        return { cwd, root, branch, isRepo: true };
      } catch (error) {
        return { cwd, isRepo: false, ...(error.code === "ENOENT" ? { gitUnavailable: "missing" } : {}) };
      }
    },
    async "recent-folder-sessions"({ sessions } = {}) {
      return Object.fromEntries(await Promise.all((Array.isArray(sessions) ? sessions.slice(0, 500) : []).filter(
        row => typeof row?.id === "string" && typeof row.cwd === "string",
      ).map(async ({ id, cwd }) => [id, { originCwd: cwd, folderExists: await directory(cwd) }])));
    },
    async "detected-projects"() {
      const { localProjects } = await settings.read();
      return Array.isArray(localProjects) ? localProjects : [];
    },
  };
}
