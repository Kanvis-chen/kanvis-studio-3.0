// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { ReviewThread } from "@visualhyper/core";
import { z } from "zod";

import { assertPathInside } from "./paths.js";
import { formatReviewTimecode } from "./review-store.js";

export const styleMemoryCategorySchema = z.enum([
  "subtitle",
  "motion",
  "layout",
  "audio",
  "cover",
  "general",
]);

export type StyleMemoryCategory = z.infer<typeof styleMemoryCategorySchema>;

export const styleMemoryScopeSchema = z.enum(["global", "project"]);
export type StyleMemoryScope = z.infer<typeof styleMemoryScopeSchema>;

export const styleMemoryRuleSchema = z.object({
  id: z.string().trim().min(1).max(64),
  scope: styleMemoryScopeSchema.default("global"),
  category: styleMemoryCategorySchema.default("general"),
  title: z.string().trim().min(1).max(120),
  rule: z.string().trim().min(1).max(600),
  source: z.enum(["review", "manual", "mcp"]).default("manual"),
  sourceReviewId: z.string().trim().max(128).optional(),
  sourceTimecode: z.string().trim().max(48).optional(),
  enabled: z.boolean().default(true),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
});

export type StyleMemoryRule = z.infer<typeof styleMemoryRuleSchema>;

const styleMemoryFileSchema = z.object({
  schemaVersion: z.literal("1").default("1"),
  enabled: z.boolean().default(true),
  updatedAt: z.string().default(""),
  rules: z.array(styleMemoryRuleSchema).max(80).default([]),
});

type StyleMemoryFile = z.infer<typeof styleMemoryFileSchema>;

export type StyleMemorySnapshot = {
  enabled: boolean;
  globalRules: StyleMemoryRule[];
  projectRules: StyleMemoryRule[];
  effectiveRules: StyleMemoryRule[];
  markdown: string;
  globalMarkdownPath: string;
  updatedAt: string;
};

export const STYLE_CATEGORY_LABELS: Record<StyleMemoryCategory, string> = {
  subtitle: "字幕样式",
  motion: "动效节奏",
  layout: "构图排版",
  audio: "音频配乐",
  cover: "封面视觉",
  general: "通用审美",
};

function globalMemoryDir(): string {
  const override = process.env.KANVIS_STYLE_MEMORY_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".kanvis");
}

export function globalStyleMemoryJsonPath(): string {
  return path.join(globalMemoryDir(), "style-memory.json");
}

export function globalStyleMemoryMarkdownPath(): string {
  return path.join(globalMemoryDir(), "style-memory.md");
}

function projectStyleMemoryJsonPath(projectDir: string): string {
  return assertPathInside(projectDir, path.join(projectDir, ".visualhyper", "style-memory.json"));
}

async function readMemoryFile(filePath: string, defaultScope: StyleMemoryScope): Promise<StyleMemoryFile> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = styleMemoryFileSchema.parse(JSON.parse(raw));
    return {
      ...parsed,
      rules: parsed.rules.map((r) => ({ ...r, scope: defaultScope })),
    };
  } catch {
    return { schemaVersion: "1", enabled: true, updatedAt: "", rules: [] };
  }
}

async function atomicWriteText(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, content, "utf8");
  await rename(tmp, filePath);
}

export function inferStyleCategory(text: string): StyleMemoryCategory {
  const s = String(text || "");
  if (/封面|白底|3:4|4:3|标题图|cover|thumbnail/i.test(s)) return "cover";
  if (/字幕|花字|字号|字体|描边|高亮|配色|caption|subtitle|font/i.test(s)) return "subtitle";
  if (/动效|特效|转场|缩放|推近|放大镜|节奏|卡点|弹跳|motion|zoom|transition|3d/i.test(s)) return "motion";
  if (/音量|配乐|背景音|bgm|音效|降噪|气口|人声|audio|music|sfx|db/i.test(s)) return "audio";
  if (/构图|排版|留白|安全区|遮挡|人脸|画中画|居中|靠左|靠右|位置|layout|pip|margin|safe/i.test(s)) return "layout";
  return "general";
}

function buildConciseTitle(ruleText: string, category: StyleMemoryCategory): string {
  const clean = String(ruleText || "").replace(/\s+/g, " ").trim();
  if (!clean) return `${STYLE_CATEGORY_LABELS[category]}偏好`;
  const firstClause = clean.split(/[。！？!?;；\n]/)[0]?.trim() || clean;
  if (firstClause.length <= 24) return firstClause;
  return `${firstClause.slice(0, 23)}…`;
}

export function formatStyleMemoryMarkdown(rules: StyleMemoryRule[]): string {
  const active = rules.filter((r) => r.enabled);
  if (active.length === 0) {
    return [
      "# Kanvis Style Memory（创作者审美记忆）",
      "",
      "> 暂无生效的审美偏好规则。可在画布批注中点击「记为审美偏好」或手动添加规则，后续内置 AI 与 Antigravity / Claude / Codex MCP 将自动遵守。",
      "",
    ].join("\n");
  }
  const byCat = new Map<StyleMemoryCategory, StyleMemoryRule[]>();
  for (const r of active) {
    const list = byCat.get(r.category) ?? [];
    list.push(r);
    byCat.set(r.category, list);
  }
  const lines: string[] = [
    "# Kanvis Style Memory（创作者审美记忆）",
    "",
    "> 由 Kanvis 剪辑工作台自动维护；内置 AI 剪辑助手与外部 MCP（Antigravity / Claude Code / Codex）剪片前均会自动读取并优先遵守以下偏好。",
    "",
  ];
  const order: StyleMemoryCategory[] = ["subtitle", "motion", "layout", "audio", "cover", "general"];
  for (const cat of order) {
    const list = byCat.get(cat);
    if (!list || list.length === 0) continue;
    lines.push(`## ${STYLE_CATEGORY_LABELS[cat]}`);
    for (const r of list) {
      const scopeTag = r.scope === "project" ? "[当前工程]" : "[全局]";
      lines.push(`- ${scopeTag} **${r.title}**：${r.rule}`);
    }
    lines.push("");
  }
  return `${lines.join("\n").trim()}\n`;
}

export function formatStyleMemoryForPrompt(memory: StyleMemorySnapshot, maxRules = 16): string {
  if (memory.enabled === false) return "";
  const active = memory.effectiveRules.filter((r) => r.enabled).slice(0, maxRules);
  if (active.length === 0) return "";
  const items = active.map((r) => {
    const cat = STYLE_CATEGORY_LABELS[r.category] ?? "通用审美";
    const scope = r.scope === "project" ? "本工程" : "全局";
    return `- [${cat}/${scope}] ${r.rule}`;
  });
  return [
    "创作者审美记忆（Kanvis Style Memory · 除用户本次明确推翻外，必须严格遵守）：",
    ...items,
  ].join("\n");
}

async function syncGlobalMarkdownMirror(globalRules: StyleMemoryRule[]): Promise<void> {
  const md = formatStyleMemoryMarkdown(globalRules);
  await atomicWriteText(globalStyleMemoryMarkdownPath(), md);
}

export async function loadStyleMemory(projectDir?: string | undefined): Promise<StyleMemorySnapshot> {
  const globalFile = await readMemoryFile(globalStyleMemoryJsonPath(), "global");
  const projectFile = projectDir
    ? await readMemoryFile(projectStyleMemoryJsonPath(projectDir), "project")
    : { schemaVersion: "1" as const, enabled: true, updatedAt: "", rules: [] };

  // 当前工程级偏好排在前面（优先级高于全局），同 id 或完全同文本规则去重
  const effectiveRules: StyleMemoryRule[] = [];
  const seenText = new Set<string>();
  for (const r of [...projectFile.rules, ...globalFile.rules]) {
    const norm = r.rule.trim().toLowerCase();
    if (!norm || seenText.has(norm)) continue;
    seenText.add(norm);
    effectiveRules.push(r);
  }
  const updatedAt = [projectFile.updatedAt, globalFile.updatedAt].filter(Boolean).sort().reverse()[0] || "";
  const masterEnabled = globalFile.enabled !== false;
  return {
    enabled: masterEnabled,
    globalRules: globalFile.rules,
    projectRules: projectFile.rules,
    effectiveRules,
    markdown: formatStyleMemoryMarkdown(effectiveRules),
    globalMarkdownPath: globalStyleMemoryMarkdownPath(),
    updatedAt,
  };
}

export async function setStyleMemoryEnabled(
  enabled: boolean,
  projectDir?: string | undefined,
): Promise<StyleMemorySnapshot> {
  const filePath = globalStyleMemoryJsonPath();
  const file = await readMemoryFile(filePath, "global");
  const now = new Date().toISOString();
  const nextFile: StyleMemoryFile = {
    schemaVersion: "1",
    enabled: Boolean(enabled),
    updatedAt: now,
    rules: file.rules,
  };
  await atomicWriteText(filePath, `${JSON.stringify(nextFile, null, 2)}\n`);
  await syncGlobalMarkdownMirror(nextFile.rules);
  return loadStyleMemory(projectDir);
}

export async function upsertStyleMemoryRule(input: {
  id?: string | undefined;
  scope?: StyleMemoryScope | undefined;
  category?: StyleMemoryCategory | undefined;
  title?: string | undefined;
  rule: string;
  source?: "review" | "manual" | "mcp" | undefined;
  sourceReviewId?: string | undefined;
  sourceTimecode?: string | undefined;
  enabled?: boolean | undefined;
  projectDir?: string | undefined;
}): Promise<{ rule: StyleMemoryRule; memory: StyleMemorySnapshot; deduplicated: boolean }> {
  const cleanRule = String(input.rule || "").trim();
  if (!cleanRule) {
    throw new Error("偏好规则内容不能为空");
  }
  const scope: StyleMemoryScope = input.scope === "project" && input.projectDir ? "project" : "global";
  const category = input.category ?? inferStyleCategory(cleanRule);
  const title = (input.title || "").trim() || buildConciseTitle(cleanRule, category);
  const filePath = scope === "project" && input.projectDir
    ? projectStyleMemoryJsonPath(input.projectDir)
    : globalStyleMemoryJsonPath();

  const file = await readMemoryFile(filePath, scope);
  const now = new Date().toISOString();

  // 按 id、sourceReviewId 或同文案去重，避免重复点击批注沉淀出多条垃圾规则
  const existingIdx = file.rules.findIndex((r) => (
    (input.id && r.id === input.id)
    || (input.sourceReviewId && r.sourceReviewId && r.sourceReviewId === input.sourceReviewId)
    || r.rule.trim().toLowerCase() === cleanRule.toLowerCase()
  ));

  let saved: StyleMemoryRule;
  let deduplicated = false;
  if (existingIdx >= 0) {
    deduplicated = true;
    const prev = file.rules[existingIdx]!;
    saved = styleMemoryRuleSchema.parse({
      ...prev,
      scope,
      category,
      title,
      rule: cleanRule,
      enabled: input.enabled ?? true,
      ...(input.sourceReviewId ? { sourceReviewId: input.sourceReviewId } : {}),
      ...(input.sourceTimecode ? { sourceTimecode: input.sourceTimecode } : {}),
      updatedAt: now,
    });
    file.rules[existingIdx] = saved;
  } else {
    saved = styleMemoryRuleSchema.parse({
      id: input.id || `sm_${randomUUID().slice(0, 8)}`,
      scope,
      category,
      title,
      rule: cleanRule,
      source: input.source ?? "manual",
      ...(input.sourceReviewId ? { sourceReviewId: input.sourceReviewId } : {}),
      ...(input.sourceTimecode ? { sourceTimecode: input.sourceTimecode } : {}),
      enabled: input.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    });
    file.rules = [saved, ...file.rules].slice(0, 80);
  }

  const nextFile: StyleMemoryFile = {
    schemaVersion: "1",
    enabled: file.enabled !== false,
    updatedAt: now,
    rules: file.rules,
  };
  await atomicWriteText(filePath, `${JSON.stringify(nextFile, null, 2)}\n`);
  if (scope === "global") {
    await syncGlobalMarkdownMirror(nextFile.rules);
  }
  const memory = await loadStyleMemory(input.projectDir);
  return { rule: saved, memory, deduplicated };
}

export async function updateStyleMemoryRule(input: {
  id: string;
  scope?: StyleMemoryScope | undefined;
  enabled?: boolean | undefined;
  title?: string | undefined;
  rule?: string | undefined;
  category?: StyleMemoryCategory | undefined;
  projectDir?: string | undefined;
}): Promise<{ rule: StyleMemoryRule; memory: StyleMemorySnapshot }> {
  const scopesToTry: StyleMemoryScope[] = input.scope
    ? [input.scope]
    : (input.projectDir ? ["project", "global"] : ["global"]);

  for (const scope of scopesToTry) {
    if (scope === "project" && !input.projectDir) continue;
    const filePath = scope === "project" && input.projectDir
      ? projectStyleMemoryJsonPath(input.projectDir)
      : globalStyleMemoryJsonPath();
    const file = await readMemoryFile(filePath, scope);
    const idx = file.rules.findIndex((r) => r.id === input.id);
    if (idx < 0) continue;

    const prev = file.rules[idx]!;
    const now = new Date().toISOString();
    const nextRuleText = input.rule !== undefined ? input.rule.trim() : prev.rule;
    const nextCategory = input.category ?? prev.category;
    const updated = styleMemoryRuleSchema.parse({
      ...prev,
      category: nextCategory,
      title: input.title !== undefined ? (input.title.trim() || buildConciseTitle(nextRuleText, nextCategory)) : prev.title,
      rule: nextRuleText || prev.rule,
      enabled: input.enabled !== undefined ? input.enabled : prev.enabled,
      updatedAt: now,
    });
    file.rules[idx] = updated;
    const nextFile: StyleMemoryFile = { schemaVersion: "1", enabled: file.enabled !== false, updatedAt: now, rules: file.rules };
    await atomicWriteText(filePath, `${JSON.stringify(nextFile, null, 2)}\n`);
    if (scope === "global") {
      await syncGlobalMarkdownMirror(nextFile.rules);
    }
    return { rule: updated, memory: await loadStyleMemory(input.projectDir) };
  }
  throw new Error(`未找到审美偏好规则：${input.id}`);
}

export async function deleteStyleMemoryRule(input: {
  id: string;
  scope?: StyleMemoryScope | undefined;
  projectDir?: string | undefined;
}): Promise<{ deleted: boolean; memory: StyleMemorySnapshot }> {
  const scopesToTry: StyleMemoryScope[] = input.scope
    ? [input.scope]
    : (input.projectDir ? ["project", "global"] : ["global"]);

  let deleted = false;
  for (const scope of scopesToTry) {
    if (scope === "project" && !input.projectDir) continue;
    const filePath = scope === "project" && input.projectDir
      ? projectStyleMemoryJsonPath(input.projectDir)
      : globalStyleMemoryJsonPath();
    const file = await readMemoryFile(filePath, scope);
    const beforeLen = file.rules.length;
    file.rules = file.rules.filter((r) => r.id !== input.id);
    if (file.rules.length !== beforeLen) {
      deleted = true;
      const now = new Date().toISOString();
      await atomicWriteText(filePath, `${JSON.stringify({ schemaVersion: "1", enabled: file.enabled !== false, updatedAt: now, rules: file.rules }, null, 2)}\n`);
      if (scope === "global") {
        await syncGlobalMarkdownMirror(file.rules);
      }
    }
  }
  return { deleted, memory: await loadStyleMemory(input.projectDir) };
}

export async function saveStyleRuleFromReviewThread(input: {
  thread: ReviewThread;
  fps?: number | undefined;
  scope?: StyleMemoryScope | undefined;
  category?: StyleMemoryCategory | undefined;
  title?: string | undefined;
  customRule?: string | undefined;
  projectDir?: string | undefined;
}): Promise<{ rule: StyleMemoryRule; memory: StyleMemorySnapshot; deduplicated: boolean }> {
  const userMsgs = input.thread.messages
    .filter((m) => m.role === "user" && m.text.trim())
    .map((m) => m.text.trim());
  const distilled = (input.customRule || "").trim() || userMsgs.join("；").slice(0, 480);
  if (!distilled) {
    throw new Error("该条画布批注暂无可沉淀的文字意见");
  }
  const tc = formatReviewTimecode(input.thread.startFrame, input.fps ?? 30);
  return upsertStyleMemoryRule({
    scope: input.scope ?? "global",
    category: input.category ?? inferStyleCategory(distilled),
    title: input.title,
    rule: distilled,
    source: "review",
    sourceReviewId: input.thread.id,
    sourceTimecode: tc,
    enabled: true,
    projectDir: input.projectDir,
  });
}
