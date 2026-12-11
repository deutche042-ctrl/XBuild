// pi-core 的配置：XBUILD_SETTINGS（host 注入的 JSON env）→ Pi models.json + ModelRuntime。
// provider 段形状（host settings.json）：{ provider: { baseUrl, apiKey, model, api?, contextWindow? } }
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const RETRYABLE_FS = new Set(["EPERM", "EACCES", "EBUSY"]);
async function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fsp.rename(from, to);
    } catch (error) {
      if (process.platform !== "win32" || attempt >= 6 || !RETRYABLE_FS.has(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt));
    }
  }
}
import { ModelRuntime } from "@earendil-works/pi-coding-agent";

export function readInjectedSettings(env = process.env) {
  try {
    const parsed = JSON.parse(env.XBUILD_SETTINGS ?? "{}");
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function providerConfigOf(settings) {
  const provider = settings?.provider;
  if (!provider) return null;
  const baseUrl = (typeof provider.baseUrl === "string" ? provider.baseUrl.trim() : "").replace(/\/+$/, "");
  if (baseUrl === "") return null;
  try {
    new URL(baseUrl);
  } catch {
    return null;
  }
  if (typeof provider.model !== "string" || provider.model.trim() === "") return null;
  return {
    baseUrl,
    apiKey: typeof provider.apiKey === "string" ? provider.apiKey.trim() : "",
    model: provider.model,
    api: typeof provider.api === "string" && provider.api !== "" ? provider.api : "openai-completions",
    contextWindow: Number.isInteger(provider.contextWindow) && provider.contextWindow > 0 ? provider.contextWindow : 128000,
  };
}

// models.json 内容：单 provider "xbuild"。cost 字段是 Pi schema 必填；XBuild 不做计费，全部 0。
export function modelsJsonOf(config) {
  return {
    $schema: "https://pi.dev/schemas/models.schema.json",
    providers: {
      xbuild: {
        name: "XBuild Provider",
        baseUrl: config.baseUrl,
        // models.json schema 要求非空 key；无 key 的本地端点会忽略这个占位值。
        apiKey: config.apiKey || "xbuild-local",
        api: config.api,
        authHeader: true,
        models: [
          {
            id: config.model,
            name: config.model,
            reasoning: false,
            input: ["text"],
            contextWindow: config.contextWindow,
            maxTokens: 16384,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      },
    },
  };
}

// agentDir：Pi 的独立数据目录（sessions/settings/auth/models 都在这里），与用户自己的 ~/.pi 完全隔离。
export async function prepareAgentDir({ dataRoot, settings }) {
  const agentDir = path.join(dataRoot, "pi-agent");
  const modelsPath = path.join(agentDir, "models.json");
  await fsp.mkdir(agentDir, { recursive: true });
  const config = providerConfigOf(settings);
  if (config) {
    const tmp = `${modelsPath}.${process.pid}.${randomUUID()}.tmp`;
    const handle = await fsp.open(tmp, "w");
    try {
      await handle.writeFile(JSON.stringify(modelsJsonOf(config), null, 2) + "\n");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await renameWithRetry(tmp, modelsPath);
    } catch (error) {
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  } else {
    // 未配置 provider 时不得沿用旧配置冒充可用。
    for (let attempt = 0; ; attempt += 1) {
      try {
        await fsp.unlink(modelsPath);
        break;
      } catch (error) {
        if (error.code === "ENOENT") break;
        if (process.platform !== "win32" || attempt >= 5 || !["EPERM", "EACCES", "EBUSY"].includes(error.code)) throw error;
        await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt));
      }
    }
  }
  return { agentDir, modelsPath, config };
}

export async function createModelRuntime({ agentDir, modelsPath, config }) {
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath,
  });
  if (config?.apiKey) {
    // models.json 已带 key；这里只是尽力而为，失败不应让 core 起不来。
    await modelRuntime.setRuntimeApiKey("xbuild", config.apiKey).catch((error) => {
      process.stderr.write(`[pi-core] runtime api key setup failed: ${error.message}\n`);
    });
  }
  // modelRuntime.getModel 覆盖 models.json 里的自定义 provider（pi-ai/compat 只查内置表）
  const model = config ? modelRuntime.getModel("xbuild", config.model) : undefined;
  return { modelRuntime, model };
}
