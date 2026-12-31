// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT
// 免配置本地文件协作协议桥接器（支持 Antigravity / Claude Code / Codex / Cursor / WorkBuddy / Gemini CLI 等）
// 外部助手只需读写工程目录下的 .kanvis-collab/ 即可实时操控时间轴，改动进入 Ctrl+Z 撤销栈并驱动画布蓝框反馈。

import { createHash } from "node:crypto";
import { existsSync, watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  artifactBatchOperationSchema,
  captionStyleSchema,
  editableLayerSchema,
  type ProjectOperation,
} from "@visualhyper/core";
import { z } from "zod";

import type { ArtifactStore } from "./artifact-store.js";
import { setProjectCaptionsAndTrack } from "./draft-helpers.js";
import type { ProjectStore } from "./project-store.js";
import type { RenderJobManager } from "./render-job-manager.js";

export const COLLAB_DIR_NAME = ".kanvis-collab";
export const PROTOCOL_FILE_NAME = "KANVIS_AGENT.md";
export const STATE_FILE_NAME = "state.json";
export const COMMAND_FILE_NAME = "command.json";
export const RESULT_FILE_NAME = "result.json";

const addableLayerSchema = editableLayerSchema.omit({ allowedEdits: true, deleted: true });

const captionEditSchema = z.object({
  captionId: z.string().min(1).max(128),
  text: z.string().max(1000).optional(),
  startMs: z.number().nonnegative().optional(),
  endMs: z.number().nonnegative().optional(),
  delete: z.boolean().optional(),
});

const collabChatSchema = z.object({
  sessionId: z.string().max(128).optional(),
  agent: z.string().max(64).optional(),
  userMessage: z.string().max(4000).optional(),
  assistantMessage: z.string().max(8000).optional(),
  status: z.enum(["thinking", "working", "done", "error"]).optional(),
  stepLog: z.string().max(300).optional(),
  progress: z.number().min(0).max(100).optional(),
  seekFrame: z.number().int().nonnegative().optional(),
});

const collabCommandSchema = z.object({
  requestId: z.string().min(1).max(128).optional(),
  agent: z.string().min(1).max(64).optional(),
  label: z.string().min(1).max(200).optional(),
  baseRevision: z.number().int().nonnegative().optional(),
  action: z
    .enum(["batch", "add_layer", "add_layers", "update_captions", "set_captions", "sync_chat", "undo", "redo", "start_render", "refresh_state"])
    .optional(),
  operations: z.array(artifactBatchOperationSchema).min(1).max(100).optional(),
  layer: addableLayerSchema.optional(),
  layers: z.array(addableLayerSchema).min(1).max(80).optional(),
  captions: z.array(captionEditSchema).min(1).max(200).optional(),
  captionItems: z.array(z.object({
    id: z.string().min(1).max(128).optional(),
    startMs: z.number().nonnegative(),
    endMs: z.number().positive(),
    text: z.string().min(1).max(2000),
    style: captionStyleSchema.optional(),
  }).strict()).min(1).max(2000).optional(),
  srt: z.string().max(500_000).optional(),
  replaceCaptions: z.boolean().optional(),
  chat: collabChatSchema.optional(),
  quality: z.enum(["draft", "standard", "high"]).optional(),
});

export type CollabPrepareResult = {
  projectDir: string;
  collabDir: string;
  protocolFile: string;
  stateFile: string;
  commandFile: string;
  resultFile: string;
  editRevision: number;
  projectRevision: number;
  promptCommand: string;
};

export type CollabBridgeOptions = {
  projectDir: string;
  projectStore: ProjectStore;
  artifactStore: ArtifactStore;
  renderJobManager: RenderJobManager;
  withAiSession: <T>(agent: string, label: string, fn: () => Promise<T>) => Promise<T>;
  onProjectUpdated?: (revision: number) => void;
  onCopilotEvent?: (payload: Record<string, unknown>) => void;
  onError?: (error: Error) => void;
};

async function writeTextAtomic(filePath: string, content: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  await writeFile(temp, content, { encoding: "utf8" });
  try {
    await rename(temp, filePath);
  } catch (err) {
    await unlink(temp).catch(() => undefined);
    throw err;
  }
}

function buildProtocolDoc(projectDir: string): string {
  const collabDir = path.join(projectDir, COLLAB_DIR_NAME);
  return `# Kanvis Studio 本地文件协作协议（免配置）

> 适用工具：Antigravity、Claude Code、Codex、Cursor、WorkBuddy、Gemini CLI 及任意可读写本机文件的 AI 助手。
> 所有通过本协议执行的改动都会实时出现在 Kanvis 时间轴上，并作为一个原子步骤进入 **Ctrl+Z 撤销栈**。

## 文件位置（工程目录：\`${projectDir}\`）

- 只读工程摘要：\`${path.join(collabDir, STATE_FILE_NAME)}\`（画布尺寸/FPS、素材列表、当前图层 ID、字幕与 \`editRevision\`）
- 写入执行指令：\`${path.join(collabDir, COMMAND_FILE_NAME)}\`（保存后工作台约 150ms 内自动执行并刷新画布）
- 查看执行回执：\`${path.join(collabDir, RESULT_FILE_NAME)}\`（包含 \`ok\`、最新 \`editRevision\`、\`summary\` 或 \`error\`）

## 协作三步法

1. **先读 \`state.json\`**：获取当前 \`editRevision\`、画布宽高（\`canvas.width\` / \`canvas.height\` / \`canvas.fps\`）以及现有图层 \`id\` 与字幕 \`id\`。
2. **向 \`command.json\` 写入结构化 JSON**：每次操作使用新的 \`requestId\`（例如时间戳或递增编号）。
3. **读 \`result.json\` 确认回执**：\`ok: true\` 表示改动已落盘并在工作台生效；如需回退可发送 \`{"action":"undo"}\` 或让用户按 \`Ctrl+Z\`。

## 安全与排版约束

- 严禁随意覆盖或破坏 \`visualhyper.project.json\`，请通过 \`command.json\` 提交结构化指令。
- **严禁把整条成片拍扁成单一视频轨**：必须保持底片画面、人声/配音、可编辑字幕轨（\`set_captions\`）与参数化动效卡（\`motion-component\`）分轨独立可改。
- 坐标与尺寸（\`x\`, \`y\`, \`width\`, \`height\`）请保持在 \`state.json\` 的 \`canvas\` 安全区内（左右各留白 ≥ 4.5%），不要遮挡主体人物正脸。
- 复杂动效优先复用内置组件（推荐原创 Ink Press 墨印编辑风：\`InkPressTitle\` / \`InkPressChat\` / \`InkPressSlashCost\` / \`InkPressStepTrack\` / \`InkPressDualCompare\` / \`InkPressFourActions\` / \`InkPressSuspense\` / \`InkPressBigNumber\`，以及 \`TitleReveal\` / \`LowerThird\` / \`MetricFocus\` / \`StepFlow\` / \`CompareSplit\` 等），或通过 BYO-Remotion 协议导入，严禁臆造不存在的组件 ID。

## 支持的 \`command.json\` 指令格式

### 1. 批量修改 / 拆分 / 删除图层（合并为单步可撤销）
\`\`\`json
{
  "requestId": "req-001",
  "agent": "Antigravity",
  "label": "调整标题位置并改文案",
  "action": "batch",
  "operations": [
    {
      "type": "update_layer",
      "layerId": "从 state.json 复制真实 layerId",
      "patch": { "text": "新的开场标题", "x": 80, "y": 120, "opacity": 1 }
    },
    {
      "type": "split_layer",
      "layerId": "layer-id",
      "splitFrame": 150
    },
    {
      "type": "delete_layer",
      "layerId": "layer-id-to-remove"
    }
  ]
}
\`\`\`

### 2. 新增图层（标题 / 动效卡 / 字幕 / 媒体）
\`\`\`json
{
  "requestId": "req-002",
  "agent": "Antigravity",
  "label": "新增开场动效标题",
  "action": "add_layer",
  "layer": {
    "id": "layer-collab-title-1",
    "name": "开场大标题",
    "kind": "motion-component",
    "componentId": "TitleReveal",
    "text": "3 分钟学会 AI 自动剪片",
    "motionProps": { "title": "3 分钟学会 AI 自动剪片", "subtitle": "Kanvis Studio 本地工作台", "accent": "#3B82F6" },
    "startFrame": 0,
    "durationFrames": 120,
    "x": 120,
    "y": 140,
    "width": 960,
    "height": 260,
    "rotation": 0,
    "opacity": 1,
    "visible": true,
    "locked": false
  }
}
\`\`\`

### 3. 批量写入或修改可编辑字幕（推荐 \`set_captions\`）
\`\`\`json
{
  "requestId": "req-003",
  "agent": "Antigravity",
  "label": "批量写入安全区可编辑字幕",
  "action": "set_captions",
  "replaceCaptions": true,
  "captionItems": [
    { "startMs": 0, "endMs": 2800, "text": "第一句可编辑字幕" },
    { "startMs": 2800, "endMs": 6000, "text": "第二句可编辑字幕" }
  ]
}
\`\`\`
（也可直接传 \`"srt": "1\\n00:00:00,000 --> 00:00:02,800\\n第一句..."\`，或使用 \`update_captions\` 修改单条字幕。）

### 4. 撤销 / 重做 / 触发本地导出 / 刷新摘要
\`\`\`json
{ "requestId": "req-004", "action": "undo" }
{ "requestId": "req-005", "action": "redo" }
{ "requestId": "req-006", "action": "start_render", "quality": "standard" }
{ "requestId": "req-007", "action": "refresh_state" }
\`\`\`
`;
}

export class CollabBridge {
  private readonly options: CollabBridgeOptions;
  private readonly collabDir: string;
  private readonly protocolFile: string;
  private readonly stateFile: string;
  private readonly commandFile: string;
  private readonly resultFile: string;
  private watcher: FSWatcher | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private processing = false;
  private lastHash = "";

  constructor(options: CollabBridgeOptions) {
    this.options = options;
    this.collabDir = path.join(options.projectDir, COLLAB_DIR_NAME);
    this.protocolFile = path.join(this.collabDir, PROTOCOL_FILE_NAME);
    this.stateFile = path.join(this.collabDir, STATE_FILE_NAME);
    this.commandFile = path.join(this.collabDir, COMMAND_FILE_NAME);
    this.resultFile = path.join(this.collabDir, RESULT_FILE_NAME);
  }

  getPaths() {
    return {
      collabDir: this.collabDir,
      protocolFile: this.protocolFile,
      stateFile: this.stateFile,
      commandFile: this.commandFile,
      resultFile: this.resultFile,
    };
  }

  hasCollabDir(): boolean {
    return existsSync(this.collabDir);
  }

  async start(): Promise<void> {
    if (this.hasCollabDir()) {
      await this.seedLastHash();
      this.ensureWatcher();
    }
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.watcher?.close();
    this.watcher = null;
  }

  private async seedLastHash(): Promise<void> {
    try {
      const raw = await readFile(this.commandFile, "utf8");
      if (raw.trim()) {
        this.lastHash = createHash("sha256").update(raw).digest("hex");
      }
    } catch {
      // command.json does not exist yet
    }
  }

  private ensureWatcher(): void {
    if (this.watcher || !existsSync(this.collabDir)) return;
    try {
      this.watcher = watch(this.collabDir, { persistent: false }, (_event, fileName) => {
        if (fileName && fileName.toString() !== COMMAND_FILE_NAME) return;
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          this.timer = null;
          void this.processCommandFile();
        }, 160);
      });
      this.watcher.on("error", (err) => this.options.onError?.(err));
    } catch (err) {
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  }

  async refreshState(): Promise<{ editRevision: number; projectRevision: number }> {
    const [project, resolved] = await Promise.all([
      this.options.projectStore.load(),
      this.options.artifactStore.load(),
    ]);
    const artifact = resolved?.artifact;
    const canvas = artifact?.canvas ?? {
      width: project.settings.width,
      height: project.settings.height,
      fps: project.settings.fps,
      durationFrames: Math.round((project.settings.durationMs / 1000) * project.settings.fps),
    };
    const snapshot = {
      protocolVersion: "kanvis-collab-v1",
      updatedAt: new Date().toISOString(),
      projectDir: this.options.projectDir,
      title: project.metadata.title,
      projectRevision: project.revision,
      editRevision: artifact?.editRevision ?? 0,
      canvas,
      assets: project.assets.map((a) => ({
        id: a.id,
        name: a.name,
        kind: a.kind,
        relativePath: a.relativePath,
        ...(a.durationMs !== undefined ? { durationMs: a.durationMs } : {}),
      })),
      layers: (artifact?.editableLayers ?? [])
        .filter((l) => !l.deleted)
        .map((l) => ({
          id: l.id,
          kind: l.kind,
          name: l.name,
          ...(l.componentId ? { componentId: l.componentId } : {}),
          ...(l.assetId ? { assetId: l.assetId } : {}),
          startFrame: l.startFrame,
          durationFrames: l.durationFrames,
          x: l.x,
          y: l.y,
          width: l.width,
          height: l.height,
          rotation: l.rotation,
          opacity: l.opacity,
          visible: l.visible,
          locked: l.locked,
          ...(l.borderRadius !== undefined ? { borderRadius: l.borderRadius } : {}),
          ...(typeof l.text === "string" ? { text: l.text } : {}),
          ...(l.motionProps ? { motionProps: l.motionProps } : {}),
        })),
      captionsCount: project.captions.length,
      captions: project.captions.slice(0, 200).map((c) => ({
        id: c.id,
        startMs: c.startMs,
        endMs: c.endMs,
        text: c.text,
      })),
    };
    await writeTextAtomic(this.stateFile, `${JSON.stringify(snapshot, null, 2)}\n`);
    return {
      editRevision: artifact?.editRevision ?? 0,
      projectRevision: project.revision,
    };
  }

  async prepare(): Promise<CollabPrepareResult> {
    await mkdir(this.collabDir, { recursive: true });
    await writeTextAtomic(this.protocolFile, buildProtocolDoc(this.options.projectDir));
    const revs = await this.refreshState();
    await this.seedLastHash();
    this.ensureWatcher();

    const promptCommand = [
      "请帮我编辑当前的 Kanvis 剪辑工程（免配置本地协作，改动会实时显示在时间轴且支持 Ctrl+Z 撤销）：",
      `1. 按需先读协议说明：${this.protocolFile}`,
      `2. 读取工程当前图层与参数：${this.stateFile}`,
      `3. 将结构化修改 JSON 写入：${this.commandFile}（执行回执会自动写入 ${this.resultFile}）`,
      "",
      "我的修改要求：",
    ].join("\n");

    return {
      projectDir: this.options.projectDir,
      collabDir: this.collabDir,
      protocolFile: this.protocolFile,
      stateFile: this.stateFile,
      commandFile: this.commandFile,
      resultFile: this.resultFile,
      editRevision: revs.editRevision,
      projectRevision: revs.projectRevision,
      promptCommand,
    };
  }

  private async writeResult(payload: Record<string, unknown>): Promise<void> {
    await writeTextAtomic(
      this.resultFile,
      `${JSON.stringify({ ...payload, updatedAt: new Date().toISOString() }, null, 2)}\n`,
    );
  }

  async processCommandFile(): Promise<void> {
    if (this.processing) return;
    let raw = "";
    try {
      raw = await readFile(this.commandFile, "utf8");
    } catch {
      return;
    }
    const trimmed = raw.trim();
    if (!trimmed) return;
    const hash = createHash("sha256").update(raw).digest("hex");
    if (hash === this.lastHash) return;

    this.processing = true;
    try {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(trimmed);
      } catch (parseErr) {
        // 避免文件写入半截时报错，延迟忽略；若持续无效则写入错误回执
        await this.writeResult({
          ok: false,
          error: `command.json 不是有效 JSON：${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
        });
        return;
      }

      this.lastHash = hash;
      const cmd = collabCommandSchema.parse(parsedJson);
      const action =
        cmd.action
        ?? (cmd.operations?.length
          ? "batch"
          : cmd.layers?.length
            ? "add_layers"
            : cmd.layer
              ? "add_layer"
              : cmd.captions?.length
                ? "update_captions"
                : cmd.chat
                  ? "sync_chat"
                  : "refresh_state");
      const agent = cmd.agent || cmd.chat?.agent || "外部协作助手";
      const label = cmd.label || cmd.chat?.stepLog || `本地协作：${action}`;
      const sessionId = cmd.chat?.sessionId || `collab-${Date.now().toString(36)}`;

      if (action === "sync_chat") {
        this.options.onCopilotEvent?.({
          source: "collab",
          sessionId,
          agent,
          ...(cmd.chat ?? {}),
          status: cmd.chat?.status ?? "working",
          updatedAt: new Date().toISOString(),
        });
        await this.writeResult({
          ok: true,
          requestId: cmd.requestId ?? hash.slice(0, 12),
          action,
          agent,
          summary: cmd.chat?.stepLog || cmd.chat?.assistantMessage || "已同步对话状态到右侧 AI 剪辑助手",
        });
        return;
      }

      if (cmd.chat) {
        this.options.onCopilotEvent?.({
          source: "collab",
          sessionId,
          agent,
          ...cmd.chat,
          status: cmd.chat.status ?? "working",
          updatedAt: new Date().toISOString(),
        });
      } else if (action !== "refresh_state") {
        this.options.onCopilotEvent?.({
          source: "collab",
          sessionId,
          agent,
          status: "working",
          stepLog: label,
          updatedAt: new Date().toISOString(),
        });
      }

      const summary = await this.options.withAiSession(agent, label, async () => {
        if (action === "refresh_state") {
          const revs = await this.refreshState();
          return { summary: "已刷新工程状态摘要 state.json", editRevision: revs.editRevision };
        }
        if (action === "undo") {
          const resolved = await this.options.artifactStore.undoEdit();
          await this.options.artifactStore.synchronizeGeneratedOverlay(await this.options.projectStore.load());
          return { summary: `已撤销上一步编辑（revision=${resolved.artifact.editRevision}）`, editRevision: resolved.artifact.editRevision };
        }
        if (action === "redo") {
          const resolved = await this.options.artifactStore.redoEdit();
          await this.options.artifactStore.synchronizeGeneratedOverlay(await this.options.projectStore.load());
          return { summary: `已重做上一步编辑（revision=${resolved.artifact.editRevision}）`, editRevision: resolved.artifact.editRevision };
        }
        if (action === "start_render") {
          const job = await this.options.renderJobManager.start(cmd.quality ?? "standard");
          const current = await this.options.artifactStore.load();
          return { summary: `已提交本地导出任务 ${job.id}（画质：${cmd.quality ?? "standard"}）`, editRevision: current?.artifact.editRevision ?? 0, jobId: job.id };
        }
        if (action === "set_captions") {
          if (!cmd.srt?.trim() && !cmd.captionItems?.length) {
            throw new Error("set_captions 需要提供 srt 或非空 captionItems 数组");
          }
          const res = await setProjectCaptionsAndTrack({
            projectStore: this.options.projectStore,
            artifactStore: this.options.artifactStore,
            captions: cmd.captionItems,
            srt: cmd.srt,
            replace: cmd.replaceCaptions ?? true,
          });
          this.options.onProjectUpdated?.(res.project.revision);
          return { summary: `已同步写入 ${res.captionCount} 条可编辑字幕`, editRevision: res.artifact.artifact.editRevision };
        }
        if (action === "update_captions") {
          if (!cmd.captions?.length) throw new Error("update_captions 需要提供非空 captions 数组");
          const proj = await this.options.projectStore.load();
          const ops: ProjectOperation[] = [];
          for (const item of cmd.captions) {
            if (item.delete) {
              ops.push({ type: "caption.delete", captionId: item.captionId });
              continue;
            }
            if (typeof item.text === "string") {
              ops.push({ type: "caption.update", captionId: item.captionId, text: item.text });
            }
            if (item.startMs !== undefined && item.endMs !== undefined) {
              ops.push({ type: "caption.updateTiming", captionId: item.captionId, startMs: item.startMs, endMs: item.endMs });
            }
          }
          if (!ops.length) throw new Error("captions 数组中没有有效的修改项");
          const nextProj = await this.options.projectStore.apply({
            baseRevision: proj.revision,
            label,
            operations: ops,
          });
          await this.options.artifactStore.synchronizeGeneratedOverlay(nextProj);
          this.options.onProjectUpdated?.(nextProj.revision);
          const current = await this.options.artifactStore.load();
          return { summary: `已更新 ${ops.length} 条字幕修改`, editRevision: current?.artifact.editRevision ?? 0 };
        }
        if (action === "add_layer") {
          if (!cmd.layer) throw new Error("add_layer 需要提供 layer 对象");
          const current = await this.options.artifactStore.load();
          if (!current) throw new Error("当前工程尚未初始化时间轴 artifact");
          const baseRev = cmd.baseRevision ?? current.artifact.editRevision;
          const resolved = await this.options.artifactStore.addLayer({ baseRevision: baseRev, layer: cmd.layer });
          await this.options.artifactStore.synchronizeGeneratedOverlay(await this.options.projectStore.load());
          return { summary: `已新增图层 ${cmd.layer.id}`, editRevision: resolved.artifact.editRevision };
        }
        if (action === "add_layers") {
          if (!cmd.layers?.length) throw new Error("add_layers 需要提供非空 layers 数组");
          let current = await this.options.artifactStore.load();
          if (!current) throw new Error("当前工程尚未初始化时间轴 artifact");
          let rev = cmd.baseRevision ?? current.artifact.editRevision;
          for (const layer of cmd.layers) {
            const resolved = await this.options.artifactStore.addLayer({ baseRevision: rev, layer });
            rev = resolved.artifact.editRevision;
          }
          await this.options.artifactStore.synchronizeGeneratedOverlay(await this.options.projectStore.load());
          return { summary: `已流式编排 ${cmd.layers.length} 个图层`, editRevision: rev };
        }
        // default: batch
        if (!cmd.operations?.length) throw new Error("batch 需要提供非空 operations 数组");
        const current = await this.options.artifactStore.load();
        if (!current) throw new Error("当前工程尚未初始化时间轴 artifact");
        const baseRev = cmd.baseRevision ?? current.artifact.editRevision;
        const resolved = await this.options.artifactStore.applyBatch({
          baseRevision: baseRev,
          label,
          operations: cmd.operations,
        });
        await this.options.artifactStore.synchronizeGeneratedOverlay(await this.options.projectStore.load());
        return { summary: `已原子应用 ${cmd.operations.length} 项图层编辑（可一步 Ctrl+Z 撤销）`, editRevision: resolved.artifact.editRevision };
      });

      if (!cmd.chat || cmd.chat.status === "done") {
        this.options.onCopilotEvent?.({
          source: "collab",
          sessionId,
          agent,
          status: cmd.chat?.status ?? "done",
          assistantMessage: cmd.chat?.assistantMessage,
          stepLog: summary.summary,
          updatedAt: new Date().toISOString(),
        });
      }

      await this.refreshState();
      await this.writeResult({
        ok: true,
        requestId: cmd.requestId ?? hash.slice(0, 12),
        action,
        agent,
        ...summary,
      });
    } catch (err) {
      await this.writeResult({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }).catch(() => undefined);
      this.options.onError?.(err instanceof Error ? err : new Error(String(err)));
    } finally {
      this.processing = false;
    }
  }
}
