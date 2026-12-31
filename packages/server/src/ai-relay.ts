// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { editableLayerPatchSchema, type EditableLayer, type TimelineMarker, type VisualArtifact } from "@visualhyper/core";
import { z } from "zod";

export const aiRelayProfileSchema = z.object({
  id: z.string().trim().min(1).max(64),
  modelName: z.string().trim().max(160).default(""),
  baseUrl: z.string().trim().max(512).default(""),
  apiKey: z.string().trim().max(512).default(""),
  model: z.string().trim().max(160).default(""),
  preset: z.string().trim().max(64).default("custom"),
  updatedAt: z.string().optional(),
});

export type StoredAIRelayProfile = z.infer<typeof aiRelayProfileSchema>;

export const aiReasoningEffortSchema = z.enum(["low", "medium", "high", "xhigh"]);
export type AIReasoningEffort = z.infer<typeof aiReasoningEffortSchema>;

export const aiRelayConfigFileSchema = z.object({
  baseUrl: z.string().trim().max(512).default(""),
  apiKey: z.string().trim().max(512).default(""),
  model: z.string().trim().max(160).default(""),
  modelName: z.string().trim().max(160).default(""),
  preset: z.string().trim().max(64).default("custom"),
  reasoningEffort: aiReasoningEffortSchema.optional(),
  activeProfileId: z.string().trim().max(64).optional(),
  profiles: z.array(aiRelayProfileSchema).max(24).default([]),
  updatedAt: z.string().optional(),
});

export type StoredAIRelayConfig = z.infer<typeof aiRelayConfigFileSchema>;

export type PublicAIRelayProfile = {
  id: string;
  modelName: string;
  baseUrl: string;
  model: string;
  preset: string;
  hasApiKey: boolean;
  apiKeyPreview: string;
  updatedAt?: string | undefined;
};

export type PublicAIRelayConfig = {
  baseUrl: string;
  model: string;
  modelName: string;
  preset: string;
  reasoningEffort?: AIReasoningEffort | undefined;
  hasApiKey: boolean;
  apiKeyPreview: string;
  activeProfileId?: string | undefined;
  profiles: PublicAIRelayProfile[];
  source: "saved" | "env" | "none";
};

export type ResolvedAIRelayConfig = {
  baseUrl: string;
  apiKey: string;
  model: string;
  modelName: string;
  preset: string;
  reasoningEffort?: AIReasoningEffort | undefined;
  activeProfileId?: string | undefined;
  profiles: StoredAIRelayProfile[];
  source: "saved" | "env" | "none";
};

export type AIChatAction =
  | { type: "update_layer"; layerId: string; patch: Record<string, unknown> }
  | { type: "select_layer"; layerId: string }
  | { type: "seek"; seconds: number }
  | { type: "split_layer"; layerId: string; seconds?: number | undefined }
  | { type: "delete_layer"; layerId: string }
  | { type: "play" }
  | { type: "pause" }
  | { type: "undo" }
  | { type: "redo" };

function configFilePath(): string {
  const override = process.env.KANVIS_AI_CONFIG_PATH?.trim();
  if (override) return override;
  return path.join(os.homedir(), ".kanvis", "ai-config.json");
}

export function normalizeRelayBaseUrl(raw: string): string {
  let clean = raw.trim().replace(/\/+$/, "");
  if (!clean) return "";
  clean = clean.replace(/\/chat\/completions$/i, "");
  return clean;
}

export function maskApiKey(key: string): string {
  const trimmed = key.trim();
  if (!trimmed) return "";
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}****`;
  return `${trimmed.slice(0, 5)}••••${trimmed.slice(-4)}`;
}

async function readStoredConfig(): Promise<StoredAIRelayConfig | null> {
  try {
    const raw = await readFile(configFilePath(), "utf8");
    return aiRelayConfigFileSchema.parse(JSON.parse(raw));
  } catch {
    return null;
  }
}

async function writeStoredConfig(payload: StoredAIRelayConfig): Promise<void> {
  const target = configFilePath();
  await mkdir(path.dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(temp, target);
  await chmod(target, 0o600).catch(() => undefined);
}

export async function resolveAIRelayConfig(): Promise<ResolvedAIRelayConfig> {
  const stored = await readStoredConfig();
  const envBase = normalizeRelayBaseUrl(process.env.KANVIS_AI_BASE_URL ?? "");
  const envKey = (process.env.KANVIS_AI_API_KEY ?? "").trim();
  const envModel = (process.env.KANVIS_AI_MODEL ?? "").trim();
  const envModelName = (process.env.KANVIS_AI_MODEL_NAME ?? "").trim();

  if (stored && (stored.baseUrl || stored.apiKey || stored.model || stored.profiles.length > 0)) {
    const model = stored.model || envModel;
    return {
      baseUrl: normalizeRelayBaseUrl(stored.baseUrl) || envBase,
      apiKey: stored.apiKey || envKey,
      model,
      modelName: stored.modelName || envModelName || model,
      preset: stored.preset || "custom",
      reasoningEffort: stored.reasoningEffort,
      activeProfileId: stored.activeProfileId,
      profiles: stored.profiles ?? [],
      source: "saved",
    };
  }
  if (envBase || envKey || envModel) {
    return {
      baseUrl: envBase,
      apiKey: envKey,
      model: envModel,
      modelName: envModelName || envModel,
      preset: "env",
      profiles: [],
      source: "env",
    };
  }
  return { baseUrl: "", apiKey: "", model: "", modelName: "", preset: "custom", profiles: [], source: "none" };
}

function toPublicProfile(p: StoredAIRelayProfile): PublicAIRelayProfile {
  return {
    id: p.id,
    modelName: p.modelName || p.model,
    baseUrl: p.baseUrl,
    model: p.model,
    preset: p.preset,
    hasApiKey: Boolean(p.apiKey),
    apiKeyPreview: maskApiKey(p.apiKey),
    updatedAt: p.updatedAt,
  };
}

export async function getPublicAIRelayConfig(): Promise<PublicAIRelayConfig> {
  const resolved = await resolveAIRelayConfig();
  return {
    baseUrl: resolved.baseUrl,
    model: resolved.model,
    modelName: resolved.modelName || resolved.model,
    preset: resolved.preset,
    reasoningEffort: resolved.reasoningEffort,
    hasApiKey: Boolean(resolved.apiKey),
    apiKeyPreview: maskApiKey(resolved.apiKey),
    activeProfileId: resolved.activeProfileId,
    profiles: resolved.profiles.map(toPublicProfile),
    source: resolved.source,
  };
}

function isGoogleGeminiBaseUrl(baseUrl: string): boolean {
  return /generativelanguage\.googleapis\.com/i.test(String(baseUrl || ""));
}

function normalizeModelIdForBaseUrl(baseUrl: string, model: string): string {
  const clean = String(model || "").trim();
  if (isGoogleGeminiBaseUrl(baseUrl)) {
    return clean.replace(/^models\//i, "");
  }
  return clean;
}

const GEMINI_NON_CHAT_RE = /(?:^|[-_/])(tts|image|imagen|embedding|live|lyria|robotics|computer-use|transcribe|aqa|deep-research|decision|genie|nano-banana|customtools|antigravity|audio|video|veo)(?:$|[-_/0-9])/i;

function filterAndSortGeminiModels(rawIds: string[]): string[] {
  const cleaned = rawIds
    .map((id) => id.replace(/^models\//i, "").trim())
    .filter((id) => id && !GEMINI_NON_CHAT_RE.test(id));
  const unique = Array.from(new Set(cleaned));
  const score = (id: string): number => {
    const low = id.toLowerCase();
    if (low === "gemini-3.5-flash-lite") return 120;
    if (low === "gemini-3-flash-preview") return 115;
    if (low === "gemini-3.1-flash-lite") return 110;
    if (low === "gemini-3.5-flash") return 105;
    if (low === "gemini-3.1-flash-lite-preview") return 100;
    if (low === "gemini-flash-latest") return 95;
    if (low === "gemini-flash-lite-latest") return 90;
    if (low === "gemini-3.1-pro-preview") return 85;
    if (/^gemini-3\.[6-9]-flash/.test(low)) return 80;
    if (/^gemini-4-(carbon|neon|hydrogen|argon|helium)/.test(low)) return 75;
    if (low === "gemini-pro-latest") return 70;
    if (/^gemini-2\.5/.test(low)) return 30;
    if (/^gemma-/.test(low)) return 20;
    return 50;
  };
  return unique.sort((a, b) => score(b) - score(a) || a.localeCompare(b));
}

export async function saveAIRelayConfig(input: {
  baseUrl: string;
  apiKey?: string | undefined;
  model: string;
  modelName?: string | undefined;
  preset?: string | undefined;
  reasoningEffort?: AIReasoningEffort | undefined;
  saveAsProfile?: boolean | undefined;
  profileId?: string | undefined;
}): Promise<PublicAIRelayConfig> {
  const existing = await resolveAIRelayConfig();
  const nextBaseUrl = normalizeRelayBaseUrl(input.baseUrl);
  const nextModel = normalizeModelIdForBaseUrl(nextBaseUrl, input.model);
  const nextModelName = (input.modelName ?? "").trim() || (nextModel ? existing.modelName && existing.model === nextModel ? existing.modelName : nextModel : "");
  const incomingKey = (input.apiKey ?? "").trim();
  const matchedProfile = input.profileId ? existing.profiles.find((p) => p.id === input.profileId) : undefined;
  const nextKey = incomingKey === "__CLEAR__"
    ? ""
    : incomingKey
      ? incomingKey
      : matchedProfile?.apiKey || existing.apiKey;
  const nextPreset = (input.preset ?? existing.preset ?? "custom").trim() || "custom";
  const now = new Date().toISOString();

  let profiles = [...existing.profiles];
  let activeProfileId = input.profileId ?? existing.activeProfileId;

  if (nextBaseUrl && nextModel && (input.saveAsProfile !== false)) {
    const targetId = input.profileId
      || profiles.find((p) => p.baseUrl === nextBaseUrl && p.model === nextModel)?.id
      || `prof-${randomUUID().slice(0, 8)}`;
    const nextProfile: StoredAIRelayProfile = {
      id: targetId,
      modelName: nextModelName || nextModel,
      baseUrl: nextBaseUrl,
      apiKey: nextKey,
      model: nextModel,
      preset: nextPreset,
      updatedAt: now,
    };
    const idx = profiles.findIndex((p) => p.id === targetId);
    if (idx >= 0) profiles[idx] = nextProfile;
    else profiles = [nextProfile, ...profiles].slice(0, 24);
    activeProfileId = targetId;
  }

  if (incomingKey === "__CLEAR__" && !nextBaseUrl && !nextModel) {
    activeProfileId = undefined;
  }

  const nextReasoningEffort = input.reasoningEffort ?? existing.reasoningEffort;

  const payload: StoredAIRelayConfig = {
    baseUrl: nextBaseUrl,
    apiKey: nextKey,
    model: nextModel,
    modelName: nextModelName,
    preset: nextPreset,
    ...(nextReasoningEffort ? { reasoningEffort: nextReasoningEffort } : {}),
    ...(activeProfileId ? { activeProfileId } : {}),
    profiles,
    updatedAt: now,
  };

  await writeStoredConfig(payload);
  return getPublicAIRelayConfig();
}

export async function activateAIRelayProfile(profileId: string): Promise<PublicAIRelayConfig> {
  const existing = await resolveAIRelayConfig();
  const found = existing.profiles.find((p) => p.id === profileId);
  if (!found) throw new Error(`未找到模型配置档案：${profileId}`);
  await writeStoredConfig({
    baseUrl: found.baseUrl,
    apiKey: found.apiKey,
    model: found.model,
    modelName: found.modelName || found.model,
    preset: found.preset,
    ...(existing.reasoningEffort ? { reasoningEffort: existing.reasoningEffort } : {}),
    activeProfileId: found.id,
    profiles: existing.profiles,
    updatedAt: new Date().toISOString(),
  });
  return getPublicAIRelayConfig();
}

export async function deleteAIRelayProfile(profileId: string): Promise<PublicAIRelayConfig> {
  const existing = await resolveAIRelayConfig();
  const profiles = existing.profiles.filter((p) => p.id !== profileId);
  const activeRemoved = existing.activeProfileId === profileId;
  const fallback = activeRemoved ? profiles[0] : undefined;
  await writeStoredConfig({
    baseUrl: activeRemoved ? (fallback?.baseUrl ?? "") : existing.baseUrl,
    apiKey: activeRemoved ? (fallback?.apiKey ?? "") : existing.apiKey,
    model: activeRemoved ? (fallback?.model ?? "") : existing.model,
    modelName: activeRemoved ? (fallback?.modelName ?? "") : existing.modelName,
    preset: activeRemoved ? (fallback?.preset ?? "custom") : existing.preset,
    ...(activeRemoved ? (fallback ? { activeProfileId: fallback.id } : {}) : (existing.activeProfileId ? { activeProfileId: existing.activeProfileId } : {})),
    profiles,
    updatedAt: new Date().toISOString(),
  });
  return getPublicAIRelayConfig();
}

function buildHeaders(apiKey: string): Record<string, string> {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${apiKey}`,
  };
}

function validateRelayBaseUrl(rawUrl: string): { ok: true; url: string } | { ok: false; message: string } {
  const clean = normalizeRelayBaseUrl(rawUrl);
  if (!clean) return { ok: false, message: "请先填写接口链接（Base URL）" };
  let parsed: URL;
  try {
    parsed = new URL(clean);
  } catch {
    return { ok: false, message: "接口链接（Base URL）格式无效，需以 http:// 或 https:// 开头" };
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { ok: false, message: "接口链接仅支持 http/https 协议" };
  }
  const host = parsed.hostname.toLowerCase();
  const isLocalHost = host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  if (parsed.protocol === "http:" && !isLocalHost) {
    return { ok: false, message: "非本地接口必须使用 HTTPS 协议，避免 API Key 明文传输" };
  }
  if (host === "169.254.169.254" || host === "metadata.google.internal") {
    return { ok: false, message: "禁止访问云元数据内网地址" };
  }
  return { ok: true, url: clean };
}

function resolveOverrideCredentials(
  saved: ResolvedAIRelayConfig,
  override?: { baseUrl?: string | undefined; apiKey?: string | undefined },
): { baseUrl: string; apiKey: string; error?: string } {
  const overrideBase = normalizeRelayBaseUrl(override?.baseUrl ?? "");
  const effectiveBase = overrideBase || saved.baseUrl;
  const baseChanged = Boolean(overrideBase && saved.baseUrl && overrideBase !== saved.baseUrl);
  const incomingKey = (override?.apiKey ?? "").trim();
  const effectiveKey = incomingKey || (baseChanged ? "" : saved.apiKey);
  if (!effectiveBase) {
    return { baseUrl: "", apiKey: "", error: "请先填写接口链接（Base URL）" };
  }
  if (!effectiveKey) {
    return { baseUrl: effectiveBase, apiKey: "", error: baseChanged ? "更换接口链接时请一并填写对应 API 密钥" : "请先填写 API 密钥（API Key）" };
  }
  const urlCheck = validateRelayBaseUrl(effectiveBase);
  if (!urlCheck.ok) {
    return { baseUrl: "", apiKey: "", error: urlCheck.message };
  }
  return {
    baseUrl: urlCheck.url,
    apiKey: effectiveKey,
  };
}

export async function fetchRelayModels(
  override?: { baseUrl?: string | undefined; apiKey?: string | undefined },
  fetcher: typeof fetch = fetch,
): Promise<{ ok: boolean; models: string[]; message?: string }> {
  const saved = await resolveAIRelayConfig();
  const { baseUrl, apiKey, error } = resolveOverrideCredentials(saved, override);
  if (error) {
    return { ok: false, models: [], message: error };
  }
  if (!baseUrl || !apiKey) {
    return { ok: false, models: [], message: "请先填写接口链接和 API 密钥" };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    const res = await fetcher(`${baseUrl}/models`, {
      method: "GET",
      headers: buildHeaders(apiKey),
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));
    if (!res.ok) {
      return { ok: false, models: [], message: `拉取模型列表失败（HTTP ${res.status}），可直接手动填写模型 ID` };
    }
    const data = await res.json() as { data?: Array<{ id?: string }> };
    const rawModels = (data.data ?? [])
      .map((item) => (typeof item?.id === "string" ? item.id.trim() : ""))
      .filter(Boolean);
    const models = isGoogleGeminiBaseUrl(baseUrl)
      ? filterAndSortGeminiModels(rawModels).slice(0, 120)
      : rawModels.slice(0, 300);
    return { ok: true, models };
  } catch (err) {
    return { ok: false, models: [], message: `无法连接接口：${err instanceof Error ? err.message : "网络超时"}` };
  }
}

export async function testRelayConnection(
  override?: { baseUrl?: string | undefined; apiKey?: string | undefined; model?: string | undefined },
  fetcher: typeof fetch = fetch,
): Promise<{ ok: boolean; latencyMs: number; model: string; message: string }> {
  const saved = await resolveAIRelayConfig();
  const model = (override?.model ?? "").trim() || saved.model || "gpt-4o-mini";
  const { baseUrl, apiKey, error } = resolveOverrideCredentials(saved, override);
  if (error) {
    return { ok: false, latencyMs: 0, model, message: error };
  }
  if (!baseUrl || !apiKey) {
    return { ok: false, latencyMs: 0, model, message: "请先填写接口链接和 API 密钥" };
  }
  const started = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    const res = await fetcher(`${baseUrl}/chat/completions`, {
      method: "POST",
      headers: buildHeaders(apiKey),
      signal: controller.signal,
      body: JSON.stringify({
        model: normalizeModelIdForBaseUrl(baseUrl, model),
        max_tokens: isGoogleGeminiBaseUrl(baseUrl) ? 128 : 32,
        temperature: 0,
        messages: [{ role: "user", content: "Reply with OK only." }],
      }),
    }).finally(() => clearTimeout(timer));
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return { ok: false, latencyMs, model, message: `接口返回 ${res.status}: ${errText.slice(0, 180)}` };
    }
    const data = await res.json() as { choices?: Array<{ message?: { content?: string } }>; model?: string };
    const content = data.choices?.[0]?.message?.content?.trim() || "OK";
    return {
      ok: true,
      latencyMs,
      model: data.model || model,
      message: `连接成功 (${latencyMs}ms · ${data.model || model}): ${content.slice(0, 40)}`,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      model,
      message: `请求异常：${err instanceof Error ? err.message : "未知错误"}`,
    };
  }
}

export function extractJsonObject(raw: string): unknown {
  const withoutThoughts = raw
    .replace(/<thought>[\s\S]*?<\/thought>/gi, "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .trim();
  const trimmed = withoutThoughts || raw.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)?.[1];
  const target = (fenced ?? trimmed).trim();
  const start = target.indexOf("{");
  const end = target.lastIndexOf("}");
  if (start >= 0 && end > start) {
    return JSON.parse(target.slice(start, end + 1));
  }
  return JSON.parse(target);
}

function isChannelUnavailableError(status: number, errText: string): boolean {
  const low = errText.toLowerCase();
  if (/model_not_found|无上游渠道|暂停提供|no available channel|model.*not.*exist|channel.*unavailable|no longer available to new users|high demand|overloaded/.test(low)) {
    return true;
  }
  return (status === 503 || status === 404) && /model|channel|上游|模型|渠道|demand|busy/i.test(errText);
}

function extractCleanRelayErrorMessage(status: number, errText: string): string {
  try {
    const parsed = JSON.parse(errText) as { error?: { message?: unknown }; message?: unknown };
    const raw = typeof parsed?.error?.message === "string"
      ? parsed.error.message
      : (typeof parsed?.message === "string" ? parsed.message : "");
    if (raw.trim()) {
      return raw.replace(/\s*\(request id:[^)]+\)\s*/gi, "").trim().slice(0, 140);
    }
  } catch { /* non-JSON body */ }
  return errText.replace(/\s+/g, " ").trim().slice(0, 120) || `HTTP ${status}`;
}

async function discoverFallbackChatModels(
  baseUrl: string,
  apiKey: string,
  excludeModel: string,
  fetcher: typeof fetch,
): Promise<string[]> {
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4_000);
    const res = await fetcher(`${baseUrl}/models`, {
      method: "GET",
      headers: buildHeaders(apiKey),
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));
    if (!res.ok) return [];
    const payload = await res.json() as { data?: Array<{ id?: string }> };
    const excludeLow = normalizeModelIdForBaseUrl(baseUrl, excludeModel).toLowerCase();
    const rawIds = (payload.data ?? []).map((m) => String(m?.id ?? "").trim()).filter(Boolean);
    if (isGoogleGeminiBaseUrl(baseUrl)) {
      return filterAndSortGeminiModels(rawIds)
        .filter((id) => id.toLowerCase() !== excludeLow)
        .slice(0, 3);
    }
    const nonChatRe = /image|video|sora|veo|midjourney|whisper|tts|audio|embed|banana|flux|dall|rerank|moderation|speech|music|cogview|kling|runway|luma|pika|pixverse|minimax-video|seedance|wanx/i;
    const candidates = rawIds
      .filter((id) => id && id.toLowerCase() !== excludeLow && !nonChatRe.test(id));
    const score = (id: string): number => {
      const low = id.toLowerCase();
      if (/deepseek.*flash|gemini.*flash|gpt-4o-mini|gpt-5.*mini/.test(low)) return 100;
      if (/deepseek|flash/.test(low)) return 90;
      if (/claude-sonnet|sonnet|gpt-5|gpt-4o/.test(low)) return 80;
      if (/gemini|claude|gpt|qwen|kimi|glm/.test(low)) return 70;
      return 10;
    };
    return Array.from(new Set(candidates))
      .sort((a, b) => score(b) - score(a))
      .slice(0, 2);
  } catch {
    return [];
  }
}

export async function callRelayChatJson<T>(input: {
  systemPrompt: string;
  userPayload: unknown;
  images?: string[] | undefined;
  schema: z.ZodType<T>;
  temperature?: number | undefined;
  timeoutMs?: number | undefined;
  reasoningEffort?: AIReasoningEffort | undefined;
}, fetcher: typeof fetch = fetch): Promise<
  | { ok: true; data: T; model: string; modelName: string; latencyMs: number }
  | { ok: false; needsConfig?: boolean; needsTopup?: boolean; message: string; latencyMs: number }
> {
  const cfg = await resolveAIRelayConfig();
  if (!cfg.baseUrl || !cfg.apiKey || !cfg.model) {
    return {
      ok: false,
      needsConfig: true,
      latencyMs: 0,
      message: "尚未完成 AI 模型设置，请先前往「设置 → AI 模型接口」一键连接 MaxAPI 或填写 API 密钥。",
    };
  }
  const urlCheck = validateRelayBaseUrl(cfg.baseUrl);
  if (!urlCheck.ok) {
    return { ok: false, needsConfig: true, latencyMs: 0, message: urlCheck.message };
  }

  const effectiveEffort = input.reasoningEffort ?? cfg.reasoningEffort;
  const apiReasoningEffort: "low" | "medium" | "high" | undefined =
    effectiveEffort === "xhigh" ? "high"
      : effectiveEffort === "low" || effectiveEffort === "medium" || effectiveEffort === "high"
        ? effectiveEffort
        : undefined;
  const effectiveTimeoutMs = Math.max(
    input.timeoutMs ?? 45_000,
    effectiveEffort === "xhigh" ? 65_000 : (effectiveEffort === "high" ? 55_000 : 45_000),
  );

  const isUnsupportedParamError = (status: number, body: string): boolean => {
    if (status !== 400 && status !== 422) return false;
    const low = body.toLowerCase();
    return /reasoning_effort|temperature|unsupported|unrecognized|unknown field|extra_forbidden|invalid.*parameter|not supported/.test(low);
  };

  const validImages = Array.isArray(input.images)
    ? input.images.filter((u): u is string => typeof u === "string" && u.startsWith("data:image/")).slice(0, 6)
    : [];

  const invokeModel = async (targetModel: string, opts: { withEffort?: boolean; withTemp?: boolean; withImages?: boolean } = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);
    const userText = typeof input.userPayload === "string" ? input.userPayload : JSON.stringify(input.userPayload);
    const useImages = opts.withImages !== false && validImages.length > 0;
    const userContent = useImages
      ? [
          { type: "text", text: userText },
          ...validImages.map((url) => ({ type: "image_url", image_url: { url, detail: "auto" } })),
        ]
      : userText;
    const bodyObj: Record<string, unknown> = {
      model: targetModel,
      messages: [
        { role: "system", content: input.systemPrompt },
        { role: "user", content: userContent },
      ],
    };
    if (opts.withTemp !== false) {
      bodyObj.temperature = input.temperature ?? 0.2;
    }
    if (opts.withEffort !== false && apiReasoningEffort) {
      bodyObj.reasoning_effort = apiReasoningEffort;
    }
    return fetcher(`${urlCheck.url}/chat/completions`, {
      method: "POST",
      headers: buildHeaders(cfg.apiKey),
      signal: controller.signal,
      body: JSON.stringify(bodyObj),
    }).finally(() => clearTimeout(timer));
  };

  const started = Date.now();
  try {
    let activeModel = cfg.model;
    let res = await invokeModel(activeModel, { withEffort: Boolean(apiReasoningEffort), withTemp: true, withImages: validImages.length > 0 });
    let errText = res.ok ? "" : await res.text().catch(() => "");

    // 若多模态图片被纯文本模型拒绝，先自动静默降级为纯文本重试一次，避免报错
    if (!res.ok && validImages.length > 0 && (res.status === 400 || res.status === 422) && /image|vision|multimodal|content|part/i.test(errText)) {
      const retryTextOnly = await invokeModel(activeModel, { withEffort: Boolean(apiReasoningEffort), withTemp: true, withImages: false });
      res = retryTextOnly;
      errText = res.ok ? "" : await res.text().catch(() => "");
    }

    // 若所选模型不支持 reasoning_effort 或固定 temperature，自动降级无缝重试一次，确保 100% 兼容所有中转/普通模型
    if (!res.ok && isUnsupportedParamError(res.status, errText)) {
      const dropTemp = /temperature/i.test(errText);
      const dropEffort = /reasoning_effort|extra_forbidden|unknown|unrecognized|unsupported/i.test(errText) || !dropTemp;
      const retryRes = await invokeModel(activeModel, {
        withEffort: dropEffort ? false : Boolean(apiReasoningEffort),
        withTemp: dropTemp ? false : true,
        withImages: validImages.length > 0,
      });
      res = retryRes;
      errText = res.ok ? "" : await res.text().catch(() => "");
    }

    // 若当前所选模型上游临时停服/无渠道，自动从同账号可用模型列表无缝切换重试，避免无谓报错
    if (!res.ok && isChannelUnavailableError(res.status, errText)) {
      const fallbacks = await discoverFallbackChatModels(urlCheck.url, cfg.apiKey, activeModel, fetcher);
      for (const fb of fallbacks) {
        try {
          const fbRes = await invokeModel(fb, { withEffort: false, withTemp: true });
          if (fbRes.ok) {
            activeModel = fb;
            res = fbRes;
            errText = "";
            break;
          }
          errText = await fbRes.text().catch(() => errText);
          res = fbRes;
          if (!isChannelUnavailableError(fbRes.status, errText)) break;
        } catch {
          // continue to next fallback model
        }
      }
    }

    const latencyMs = Date.now() - started;
    if (!res.ok) {
      const low = errText.toLowerCase();
      const isGemini = isGoogleGeminiBaseUrl(urlCheck.url);
      if (isGemini && (res.status === 429 || /quota|rate.?limit|exceeded.*quota/.test(low))) {
        return {
          ok: false,
          needsConfig: true,
          latencyMs,
          message: `Google Gemini 模型「${cfg.model}」当前无可用免费额度（Pro/4 系列需在 AI Studio 绑定 Billing 结算），请切换为 gemini-3.5-flash-lite 或 gemini-3-flash-preview。`,
        };
      }
      if (res.status === 402 || /insufficient|quota|balance|credit|余额|额度|欠费|exhausted/.test(low)) {
        return {
          ok: false,
          needsTopup: true,
          latencyMs,
          message: "当前 MaxAPI / 模型算力余额不足，请先充值算力后继续使用。",
        };
      }
      if (res.status === 401 || res.status === 403 || /invalid.*api.?key|unauthorized|incorrect api key/.test(low)) {
        return {
          ok: false,
          needsConfig: true,
          latencyMs,
          message: "AI 模型接口认证未通过（API Key 无效或已过期），请前往「设置 → AI 模型接口」检查配置。",
        };
      }
      if (isChannelUnavailableError(res.status, errText)) {
        return {
          ok: false,
          needsConfig: true,
          latencyMs,
          message: `当前所选模型「${cfg.model}」暂不可用，请点击右侧按钮前往「设置 → AI 模型接口」切换其他模型。`,
        };
      }
      return {
        ok: false,
        needsConfig: res.status >= 500,
        latencyMs,
        message: `AI 服务暂时繁忙（${extractCleanRelayErrorMessage(res.status, errText)}），请稍后重试或切换其他模型。`,
      };
    }
    const payload = await res.json() as { choices?: Array<{ message?: { content?: string } }>; model?: string };
    const rawContent = payload.choices?.[0]?.message?.content ?? "";
    const parsed = input.schema.parse(extractJsonObject(rawContent));
    return {
      ok: true,
      data: parsed,
      model: payload.model || activeModel,
      modelName: activeModel === cfg.model ? (cfg.modelName || activeModel) : activeModel,
      latencyMs,
    };
  } catch (err) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      message: `AI 生成超时或网络波动，请稍后重试（${err instanceof Error ? err.message.slice(0, 80) : "请检查网络"}）`,
    };
  }
}

const aiActionSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("update_layer"), layerId: z.string().min(1).max(128), patch: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal("select_layer"), layerId: z.string().min(1).max(128) }),
  z.object({ type: z.literal("seek"), seconds: z.number().finite().min(0) }),
  z.object({ type: z.literal("split_layer"), layerId: z.string().min(1).max(128), seconds: z.number().finite().min(0).optional() }),
  z.object({ type: z.literal("delete_layer"), layerId: z.string().min(1).max(128) }),
  z.object({ type: z.literal("play") }),
  z.object({ type: z.literal("pause") }),
  z.object({ type: z.literal("undo") }),
  z.object({ type: z.literal("redo") }),
]);

const aiResponseSchema = z.object({
  reply: z.string().min(1).max(800),
  actions: z.array(aiActionSchema).max(16).default([]),
});

export const FONT_GUIDE = [
  { name: "思源黑体 (默认)", value: '"KanvisSans", "Noto Sans SC", "PingFang SC", system-ui, sans-serif' },
  { name: "系统默认黑体", value: '"Noto Sans SC", "PingFang SC", system-ui, sans-serif' },
  { name: "力量重黑 (大标题)", value: '"KanvisImpact", "Impact", "Bahnschrift", "SimHei", sans-serif' },
  { name: "人文楷体", value: '"KanvisKai", "KaiTi", "STKaiti", serif' },
  { name: "古典宋体", value: '"KanvisSong", "SimSun", "NSimSun", serif' },
  { name: "仿宋刻本", value: '"KanvisFang", "FangSong", "STFangsong", serif' },
  { name: "等线纤巧", value: '"KanvisDeng", "DengXian", "Microsoft YaHei Light", sans-serif' },
  { name: "极客代码等宽", value: '"KanvisMono", "Consolas", "Bahnschrift", "SimHei", monospace' },
];

export async function runAIChatEdit(input: {
  message: string;
  artifact: VisualArtifact;
  currentFrame: number;
  selectedLayerId?: string;
  markers?: TimelineMarker[];
  historyMessages?: Array<{ role: "user" | "assistant"; text: string }>;
}, fetcher: typeof fetch = fetch): Promise<{
  ok: boolean;
  needsConfig?: boolean;
  reply: string;
  model?: string;
  modelName?: string;
  latencyMs?: number;
  actions: AIChatAction[];
}> {
  const fps = Math.max(1, input.artifact.canvas?.fps ?? 30);
  const visibleLayers = input.artifact.editableLayers.filter((l) => !l.deleted);
  const layerMap = new Map<string, EditableLayer>(visibleLayers.map((l) => [l.id, l]));
  const selectedLayer = (input.selectedLayerId ? layerMap.get(input.selectedLayerId) : undefined)
    ?? visibleLayers.find((l) => input.currentFrame >= l.startFrame && input.currentFrame < l.startFrame + l.durationFrames);

  const compactTimeline = visibleLayers.map((l) => ({
    id: l.id,
    name: l.name,
    kind: l.kind,
    startSec: Number((l.startFrame / fps).toFixed(2)),
    endSec: Number(((l.startFrame + l.durationFrames) / fps).toFixed(2)),
    ...(l.text ? { text: l.text.slice(0, 60) } : {}),
  }));

  const selectedDetail = selectedLayer ? {
    id: selectedLayer.id,
    name: selectedLayer.name,
    kind: selectedLayer.kind,
    startSec: Number((selectedLayer.startFrame / fps).toFixed(2)),
    durationSec: Number((selectedLayer.durationFrames / fps).toFixed(2)),
    x: selectedLayer.x,
    y: selectedLayer.y,
    width: selectedLayer.width,
    height: selectedLayer.height,
    rotation: selectedLayer.rotation,
    opacity: selectedLayer.opacity,
    visible: selectedLayer.visible,
    text: selectedLayer.text,
    textStyle: selectedLayer.textStyle,
    allowedEdits: selectedLayer.allowedEdits,
    ...(selectedLayer.motionProps ? { motionProps: selectedLayer.motionProps } : {}),
  } : null;

  const systemPrompt = [
    "你是 Kanvis Studio 视频剪辑工作台的 AI 剪辑执行助手。",
    "你的任务：把用户的自然语言剪辑要求，准确转换成严格可执行的 JSON 操作指令。",
    "输出格式必须是一个纯 JSON 对象（不要输出多余解释或 markdown 之外的正文）：",
    '{"reply":"简洁中文执行说明","actions":[...]}',
    "",
    "允许的 actions 类型：",
    '1) {"type":"update_layer","layerId":"图层id","patch":{...}}',
    "   patch 支持的字段：x, y, width, height, rotation, opacity(0-1), visible(bool), startFrame(int), durationFrames(int>0), text(string), borderRadius(string),",
    '   textStyle: {"fontFamily":"...","fontSize":40,"fontWeight":800,"color":"#F5B841","textAlign":"center"},',
    '   motionProps: {"textSlots":{"槽位key":"新文案"}}。',
    '2) {"type":"select_layer","layerId":"图层id"}',
    '3) {"type":"seek","seconds":12.5}',
    '4) {"type":"split_layer","layerId":"图层id","seconds":12.5}',
    '5) {"type":"delete_layer","layerId":"图层id"}',
    '6) {"type":"play"} | {"type":"pause"} | {"type":"undo"} | {"type":"redo"}',
    "",
    "内置中文字体预设：",
    JSON.stringify(FONT_GUIDE),
    "",
    "位置预设参考（画布 1920x1080）：",
    "- 右下画中画 PIP: x=1482, y=682, width=374, height=211",
    "- 右侧大画幅人像: x=1126, y=290, width=730, height=411",
    "- 底部居中字幕: x=230, y=916, width=1460, height=110",
    "",
    "重要规则：",
    "- 只改动用户要求改的字段，不要修改图层 allowedEdits 之外的字段。",
    "- 若用户只是咨询问题、不需要改时间线，actions 返回 []，并在 reply 中简洁回答。",
  ].join("\n");

  const contextPayload = {
    canvas: input.artifact.canvas,
    currentTimeSec: Number((input.currentFrame / fps).toFixed(2)),
    selectedLayer: selectedDetail,
    timelineLayers: compactTimeline,
    ...(input.markers?.length ? {
      markers: input.markers.map((m) => ({
        id: m.id,
        timeSec: Number((m.frame / fps).toFixed(2)),
        frame: m.frame,
        color: m.color,
        ...(m.name ? { name: m.name } : {}),
      })),
    } : {}),
    recentChat: (input.historyMessages ?? []).slice(-4),
    userRequest: input.message,
  };

  const res = await callRelayChatJson({
    systemPrompt,
    userPayload: contextPayload,
    schema: aiResponseSchema,
    temperature: 0.15,
    timeoutMs: 35_000,
  }, fetcher);

  if (!res.ok) {
    return {
      ok: false,
      ...(res.needsConfig ? { needsConfig: true } : {}),
      reply: res.message,
      latencyMs: res.latencyMs,
      actions: [],
    };
  }

  const safeActions: AIChatAction[] = [];
  for (const action of res.data.actions) {
    if (action.type === "update_layer") {
      const targetLayer = layerMap.get(action.layerId);
      if (!targetLayer) continue;

      const cleanPatch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(action.patch)) {
        if (!targetLayer.allowedEdits.includes(k as EditableLayer["allowedEdits"][number])) continue;
        if (k === "textStyle" && v && typeof v === "object") {
          cleanPatch.textStyle = { ...(targetLayer.textStyle ?? {}), ...(v as Record<string, unknown>) };
        } else if (k === "motionProps" && v && typeof v === "object") {
          const existingMp = (targetLayer.motionProps ?? {}) as Record<string, unknown>;
          const nextMp = v as Record<string, unknown>;
          const existingSlots = (existingMp.textSlots ?? {}) as Record<string, unknown>;
          const incomingSlots = (nextMp.textSlots ?? {}) as Record<string, unknown>;
          cleanPatch.motionProps = {
            ...existingMp,
            ...nextMp,
            textSlots: { ...existingSlots, ...incomingSlots },
          };
        } else {
          cleanPatch[k] = v;
        }
      }
      const validated = editableLayerPatchSchema.safeParse(cleanPatch);
      if (validated.success) {
        safeActions.push({ type: "update_layer", layerId: targetLayer.id, patch: validated.data as Record<string, unknown> });
      }
    } else if (action.type === "select_layer" || action.type === "split_layer" || action.type === "delete_layer") {
      if (layerMap.has(action.layerId)) safeActions.push(action);
    } else {
      safeActions.push(action);
    }
  }

  return {
    ok: true,
    reply: res.data.reply,
    model: res.model,
    modelName: res.modelName,
    latencyMs: res.latencyMs,
    actions: safeActions,
  };
}
