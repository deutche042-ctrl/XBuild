// pi-core 的配置：XBUILD_SETTINGS（host 注入的 JSON env）→ Pi models.json + ModelRuntime。
// provider 段形状（host settings.json）：{ provider: { baseUrl, apiKey, model, api?, contextWindow? } }
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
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
  if (!provider || typeof provider.baseUrl !== "string" || provider.baseUrl === "") return null;
  if (typeof provider.model !== "string" || provider.model === "") return null;
  return {
    baseUrl: provider.baseUrl.replace(/\/+$/, ""),
    apiKey: typeof provider.apiKey === "string" ? provider.apiKey : "",
    model: provider.model,
    api: typeof provider.api === "string" && provider.api !== "" ? provider.api : "openai-completions",
    contextWindow: Number.isInteger(provider.contextWindow) && provider.contextWindow > 0 ? provider.contextWindow : 128000,
    supportsImages: provider.supportsImages === true,
    reasoning: provider.reasoning === true,
    maxTokens: Number.isInteger(provider.maxTokens) && provider.maxTokens > 0 ? provider.maxTokens : 16384,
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
        apiKey: config.apiKey,
        api: config.api,
        authHeader: true,
        models: [
          {
            id: config.model,
            name: config.model,
            reasoning: config.reasoning,
            input: config.supportsImages ? ["text", "image"] : ["text"],
            contextWindow: config.contextWindow,
            maxTokens: config.maxTokens,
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
    const tmp = `${modelsPath}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(modelsJsonOf({ ...config, apiKey: "$XBUILD_RUNTIME_API_KEY" }), null, 2) + "\n", { mode: 0o600 });
    await fsp.rename(tmp, modelsPath);
  } else if (fs.existsSync(modelsPath)) {
    await fsp.unlink(modelsPath); // 未配置 provider 时不得沿用旧配置冒充可用
  }
  return { agentDir, modelsPath, config };
}

export async function createModelRuntime({ agentDir, modelsPath, config }) {
  const modelRuntime = await ModelRuntime.create({
    authPath: path.join(agentDir, "auth.json"),
    modelsPath,
  });
  if (config?.apiKey) await modelRuntime.setRuntimeApiKey("xbuild", config.apiKey);
  // modelRuntime.getModel 覆盖 models.json 里的自定义 provider（pi-ai/compat 只查内置表）
  const model = config ? modelRuntime.getModel("xbuild", config.model) : undefined;
  return { modelRuntime, model };
}
