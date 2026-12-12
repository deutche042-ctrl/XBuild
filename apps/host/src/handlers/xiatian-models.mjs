export const ENABLED = 1;
export const DISABLED = 2;

export const modelRouteId = (group, model, provider = "xiatianai") => `${provider}:${encodeURIComponent(group)}:${encodeURIComponent(model)}`;

export function resolveCatalogModel(models, requested, { legacy = false } = {}) {
  const exact = models.find(entry => entry.id === requested);
  if (exact || !legacy) return exact;
  const matches = models.filter(entry => entry.route.model === requested);
  return matches.length === 1 ? matches[0] : undefined;
}

export function tokenRoutingSignature(token) {
  return JSON.stringify([token.group, token.model_limits_enabled === true, token.model_limits ?? "", token.auto_groups ?? null, token.cross_group_retry === true]);
}

export function makeCatalog(rows, credential, pricing, provider = "xiatianai") {
  const prices = new Map((Array.isArray(pricing?.data) ? pricing.data : []).map(row => [row.model_name, row]));
  const models = new Map();
  for (const row of rows) {
    const name = typeof row === "string" ? row : row?.id;
    if (typeof name !== "string" || !name || (credential.group !== "auto" && row?.group && row.group !== credential.group)) continue;
    // An auto token selects its channel server-side, including virtual routes.
    const group = credential.group;
    const id = modelRouteId(group, name, provider);
    const metadata = prices.get(name);
    const ratio = group === "auto" ? undefined : row?.ratio ?? metadata?.group_model_ratio?.[group] ?? pricing?.group_ratio?.[group];
    const price = group !== "auto" && metadata?.quota_type === 1 ? metadata.model_price : null;
    const capabilities = row?.capabilities ?? metadata?.capabilities ?? {};
    const endpoints = row?.supported_endpoint_types ?? metadata?.supported_endpoint_types;
    const responses = capabilities.responses === true || (capabilities.responses !== false && (Array.isArray(endpoints)
      ? endpoints.some(type => /^(openai[-_])?responses?$/i.test(type))
      : /^(gpt-5|o[34](?:-|$)|codex)/i.test(name)));
    const metadataTags = String(metadata?.tags ?? "").toLowerCase().split(/[,;|]/).map(tag => tag.trim());
    const tags = [
      (capabilities.tools || capabilities.tool_use || metadataTags.some(tag => ["tool use", "tools", "function calling"].includes(tag))) && "Tool Use",
      (capabilities.vision || row?.supportsImages || metadataTags.includes("vision")) && "Vision",
      (capabilities.reasoning || metadataTags.includes("reasoning")) && "Reasoning",
    ].filter(Boolean);
    models.set(id, {
      id, model: id, name: row?.name ?? name, provider, group, ratio, price, tags,
      route: { provider, group, model: name, keyId: credential.id ?? null },
      supportsImages: tags.includes("Vision"), responses,
      description: [group, typeof ratio === "number" ? `×${ratio}` : null, typeof price === "number" ? `USD ${price}` : null, ...tags].filter(Boolean).join(" · "),
    });
  }
  return [...models.values()];
}

export function keyPayload({ name, group, quota, unlimited, modelLimitsEnabled, models }) {
  const title = typeof name === "string" ? name.trim() : "";
  if (!title || Buffer.byteLength(title) > 50) throw new Error("Enter a valid key name.");
  if (typeof unlimited !== "boolean" || !Number.isSafeInteger(quota) || quota < 0) throw new Error("Enter a valid key quota.");
  if (typeof group !== "string" || group.length > 128) throw new Error("Select a valid group.");
  if (typeof modelLimitsEnabled !== "boolean" || !Array.isArray(models) || models.some(model => typeof model !== "string" || !model.trim() || model.includes(","))) throw new Error("Select valid model limits.");
  return {
    name: title, group, remain_quota: quota, unlimited_quota: unlimited, expired_time: -1,
    model_limits_enabled: modelLimitsEnabled, model_limits: modelLimitsEnabled ? [...new Set(models.map(model => model.trim()))].join(",") : "",
  };
}
