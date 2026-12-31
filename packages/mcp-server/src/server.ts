import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import {
  addArtifactLayer,
  applyArtifactBatch,
  applyProjectOperations,
  artifactBatchOperationSchema,
  assetRoleSchema,
  buildWorkflowPrompt,
  captionStyleSchema,
  editableLayerPatchSchema,
  editableLayerSchema,
  evaluateEditability,
  MOTION_CATALOG,
  projectOperationSchema,
} from "@visualhyper/core";
import {
  ArtifactStore,
  batchAddArtifactLayers,
  captureReviewFrameSnapshot,
  detectLocalRemotionCli,
  findHitLayersAtReview,
  formatReviewTimecode,
  formatStyleMemoryForPrompt,
  importRemotionCompositionToProject,
  importRemotionNativeToProject,
  ingestLocalAsset,
  initializeEditableDraftProject,
  inspectRemotionProject,
  loadStyleMemory,
  MCP_EDITABLE_DRAFT_INSTRUCTIONS,
  openPanelForProject,
  ProjectStore,
  RenderJobManager,
  renderRemotionPreview,
  resolveActiveProjectDir,
  resolveDesktopDraftSettings,
  ReviewStore,
  saveStyleRuleFromReviewThread,
  setProjectCaptionsAndTrack,
  stagePublishBundle,
  styleMemoryCategorySchema,
  styleMemoryScopeSchema,
  syncArtifactRemotionDirtyState,
  upsertStyleMemoryRule,
  WorkflowRegistry,
} from "@visualhyper/server";

const desktopLaunchCooldown = new Map<string, number>();

function ensureDesktopWorkbenchOpen(projectDir: string): boolean {
  if (process.env.KANVIS_SKIP_DESKTOP_LAUNCH === "1") return false;
  try {
    const resolvedDir = path.resolve(projectDir);
    const now = Date.now();
    const last = desktopLaunchCooldown.get(resolvedDir) ?? 0;
    if (now - last < 8_000) return true;
    const regFile = path.join(os.homedir(), ".kanvis", "desktop-runtime.json");
    if (!existsSync(regFile)) return false;
    const info = JSON.parse(readFileSync(regFile, "utf8")) as { execPath?: string };
    const exe = typeof info?.execPath === "string" ? info.execPath.trim() : "";
    if (!exe || !existsSync(exe)) return false;
    desktopLaunchCooldown.set(resolvedDir, now);
    const child = spawn(exe, [`--project=${resolvedDir}`, "--direct-editor"], {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

const projectArgs = {
  projectDir: z.string().min(1).optional().describe("Absolute path to the user's active project directory. Omit to automatically target the project currently open in Kanvis Studio desktop."),
};
const addableLayerSchema = editableLayerSchema.omit({ allowedEdits: true, deleted: true });

function toolResult(message: string, structuredContent: Record<string, unknown>, meta?: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: message }],
    structuredContent,
    ...(meta ? { _meta: meta } : {}),
  };
}

export type VisualHyperMcpServerOptions = {
  allowedProjectDir?: string;
};

const STUDIO_MCP_FREE_DAILY_WRITE_LIMIT = 5;
const READ_ONLY_MCP_TOOLS = new Set([
  "open_visualhyper_web_panel",
  "get_visualhyper_project",
  "list_kanvis_workflows",
  "list_kanvis_style_skills",
  "get_kanvis_artifact",
  "list_visualhyper_assets",
  "inspect_kanvis_remotion",
  "kanvis_get_capabilities",
  "kanvis_get_active_project",
  "kanvis_get_canvas_reviews",
  "kanvis_capture_frame",
  "kanvis_reply_and_resolve_review",
  "kanvis_get_style_memory",
  "kanvis_save_style_rule",
  "kanvis_list_motion_catalog",
  "cancel_kanvis_render",
  "undo_kanvis_artifact_edit",
  "redo_kanvis_artifact_edit",
  "undo_visualhyper_project",
  "redo_visualhyper_project",
]);

function appendStudioMcpTrace(level: string, toolName: string, detail = "") {
  try {
    const dir = path.join(os.homedir(), ".kanvis");
    mkdirSync(dir, { recursive: true });
    const traceFile = path.join(dir, "mcp-trace.log");
    const line = `[${new Date().toISOString()}] [studio-mcp:${level}] ${toolName} ${String(detail || "").replace(/[\r\n]+/g, " ").slice(0, 320)}`;
    const prev = existsSync(traceFile)
      ? readFileSync(traceFile, "utf8").split(/\r?\n/).filter(Boolean).slice(-79)
      : [];
    prev.push(line);
    writeFileSync(traceFile, `${prev.join("\n")}\n`, "utf8");
  } catch {
    /* ignore */
  }
}

function checkAndConsumeStudioMcpQuota(toolName: string): { allowed: boolean; message?: string; remaining?: number } {
  if (
    READ_ONLY_MCP_TOOLS.has(toolName)
    || process.env.VITEST
    || process.env.KANVIS_MCP_UNLIMITED === "1"
    || process.env.NODE_ENV === "test"
  ) {
    return { allowed: true };
  }
  const kanvisDir = path.join(os.homedir(), ".kanvis");
  try {
    const snapPath = path.join(kanvisDir, "license-snapshot.json");
    if (existsSync(snapPath)) {
      const snap = JSON.parse(readFileSync(snapPath, "utf8")) as { canUsePro?: boolean };
      if (snap?.canUsePro) return { allowed: true };
    }
  } catch {
    /* fall through to free trial counter */
  }
  const todayKey = new Date().toISOString().slice(0, 10);
  const trialPath = path.join(kanvisDir, "studio-mcp-trial.json");
  let usedToday = 0;
  try {
    if (existsSync(trialPath)) {
      const data = JSON.parse(readFileSync(trialPath, "utf8")) as { date?: string; usedToday?: number };
      if (data?.date === todayKey) {
        usedToday = Number(data?.usedToday || 0);
      }
    }
  } catch {
    usedToday = 0;
  }
  if (usedToday >= STUDIO_MCP_FREE_DAILY_WRITE_LIMIT) {
    return {
      allowed: false,
      remaining: 0,
      message: `今日外部 MCP 免费核心编排体验（${STUDIO_MCP_FREE_DAILY_WRITE_LIMIT} 次/天，只读查询永久免费）已用完。提示：在 Kanvis 剪辑工作台对话框内连接本机 CLI（Antigravity / Codex / Claude），注册 MaxAPI 后即可永久免费无限直连！如需无限外部远程调用 MCP，充值 MaxAPI 保持余额 ≥ ¥10 自动开启，或加微信 CXYX011 申请体验/共创码。`,
    };
  }
  try {
    mkdirSync(kanvisDir, { recursive: true });
    writeFileSync(trialPath, JSON.stringify({
      date: todayKey,
      usedToday: usedToday + 1,
      dailyLimit: STUDIO_MCP_FREE_DAILY_WRITE_LIMIT,
      updatedAt: new Date().toISOString(),
    }, null, 2), "utf8");
  } catch {
    /* ignore */
  }
  return { allowed: true, remaining: Math.max(0, STUDIO_MCP_FREE_DAILY_WRITE_LIMIT - usedToday - 1) };
}

export function createVisualHyperMcpServer(options: VisualHyperMcpServerOptions = {}): McpServer {
  const allowedProjectDir = options.allowedProjectDir
    ? ProjectStore.open(options.allowedProjectDir).then((store) => store.projectDir)
    : null;
  const openStore = async (projectDir?: string): Promise<ProjectStore> => {
    const targetDir = resolveActiveProjectDir(projectDir);
    const store = await ProjectStore.open(targetDir);
    if (!allowedProjectDir) return store;
    const allowedRoot = await allowedProjectDir;
    const relative = path.relative(allowedRoot, store.projectDir);
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error(`Kanvis Studio bridge only permits projects inside ${allowedRoot}.`);
    }
    return store;
  };
  const renderManagers = new Map<string, RenderJobManager>();
  const renderManagerFor = (store: ProjectStore): RenderJobManager => {
    const existing = renderManagers.get(store.projectDir);
    if (existing) return existing;
    const manager = new RenderJobManager({ projectStore: store, artifactStore: new ArtifactStore(store.projectDir) });
    renderManagers.set(store.projectDir, manager);
    return manager;
  };

  const server = new McpServer(
    { name: "visualhyper-codex-panel", version: "0.2.0" },
    {
      instructions: MCP_EDITABLE_DRAFT_INSTRUCTIONS,
    },
  );

  // 统一包装所有 MCP 工具：只读免计次、核心写操作内置 50 次新手体验（MaxAPI 余额 ≥ ¥10 自动常亮无限）、自动写脱敏诊断日志
  const rawRegisterTool = server.registerTool.bind(server);
  (server as unknown as { registerTool: typeof server.registerTool }).registerTool = ((
    name: string,
    config: Parameters<typeof server.registerTool>[1],
    cb: Parameters<typeof server.registerTool>[2],
  ) => {
    const wrapped = (async (...cbArgs: unknown[]) => {
      const started = Date.now();
      const gate = checkAndConsumeStudioMcpQuota(name);
      if (!gate.allowed) {
        appendStudioMcpTrace("blocked", name, gate.message || "quota_exhausted");
        return {
          content: [{ type: "text" as const, text: gate.message || "MCP 体验额度已用完" }],
          isError: true,
        };
      }
      try {
        const res = await (cb as (...a: unknown[]) => Promise<unknown>)(...cbArgs);
        appendStudioMcpTrace("ok", name, `${Date.now() - started}ms`);
        return res;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        appendStudioMcpTrace("error", name, `${Date.now() - started}ms ${msg}`);
        const tracePath = path.join(os.homedir(), ".kanvis", "mcp-trace.log");
        throw new Error(`${msg}\n（诊断日志已记录至 ${tracePath}，可在工作台「设置 → Agent/MCP」一键复制日志反馈）`);
      }
    }) as Parameters<typeof server.registerTool>[2];
    return rawRegisterTool(name, config, wrapped);
  }) as typeof server.registerTool;

  server.registerTool(
    "open_visualhyper_web_panel",
    {
      title: "Open Kanvis Video Workbench",
      description: "Default launcher for workbench and editing-project requests. Start or reuse the loopback Kanvis Studio panel, then open its URL in the Codex in-app Browser and activate the Video Workbench view.",
      inputSchema: projectArgs,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir }) => {
      const store = await openStore(projectDir);
      const desktopLaunched = ensureDesktopWorkbenchOpen(store.projectDir);
      const panel = await openPanelForProject({ projectDir: store.projectDir });
      return toolResult(`Kanvis Studio workbench is ready at ${panel.runtime.url}${desktopLaunched ? " (desktop app focused)" : ""}`, {
        url: panel.runtime.url,
        projectDir: panel.runtime.projectDir,
        projectFile: panel.runtime.projectFile,
        instanceId: panel.runtime.instanceId,
        reused: panel.reused,
        desktopLaunched,
        rendering: "loopback-web",
      });
    },
  );

  server.registerTool(
    "create_visualhyper_project",
    {
      title: "Create Editable Kanvis Draft Project",
      description: "Create a ready-to-edit Kanvis Studio draft (initializes both visualhyper.project.json and visualhyper.artifact.json, and registers it into desktop recentProjects). Omit projectDir to auto-create inside the user's desktop draft box (defaultProjectsDir).",
      inputSchema: {
        projectDir: z.string().min(1).optional().describe("Optional absolute path; if omitted, auto-creates a folder inside the user's desktop defaultProjectsDir draft box."),
        title: z.string().min(1).max(200).optional(),
        aspect: z.enum(["16:9", "9:16", "1:1", "3:4", "4:3"]).default("9:16"),
        fps: z.number().int().min(15).max(120).optional(),
        durationSec: z.number().min(3).max(3600).optional(),
        blank: z.boolean().default(true).describe("When true (default), creates a clean blank draft with zero placeholder scenes/captions."),
        overwrite: z.boolean().default(false),
        openWorkbench: z.boolean().default(true).describe("When true, focus/launch the desktop workbench on this draft."),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir, title, aspect, fps, durationSec, blank, overwrite, openWorkbench }) => {
      let targetDir = projectDir?.trim();
      if (allowedProjectDir) {
        const allowedRoot = await allowedProjectDir;
        if (targetDir) {
          const relative = path.relative(allowedRoot, path.resolve(targetDir));
          if (relative.startsWith("..") || path.isAbsolute(relative)) {
            throw new Error(`Kanvis Studio bridge only permits projects inside ${allowedRoot}.`);
          }
        } else {
          targetDir = path.join(allowedRoot, `draft_${Date.now().toString(36)}`);
        }
      }
      const created = await initializeEditableDraftProject({
        projectDir: targetDir,
        title,
        aspect,
        fps,
        durationSec,
        blank,
        overwrite,
        registerInRecents: true,
      });
      if (openWorkbench) ensureDesktopWorkbenchOpen(created.projectDir);
      return toolResult(
        `Kanvis editable draft ${created.project.projectId} is ready at ${created.projectDir} (projectRevision=${created.project.revision}, editRevision=${created.artifact.editRevision}, registeredInRecents=${created.registeredInRecents}).`,
        {
          projectDir: created.projectDir,
          projectFile: created.projectFile,
          artifactFile: created.artifactFile,
          project: created.project as unknown as Record<string, unknown>,
          artifact: created.artifact as unknown as Record<string, unknown>,
          editRevision: created.artifact.editRevision,
          registeredInRecents: created.registeredInRecents,
        },
      );
    },
  );

  server.registerTool(
    "get_visualhyper_project",
    {
      title: "Get Kanvis Studio Project",
      description: "Read the current Kanvis Studio project, including its revision, scenes, tracks, selection-ready element IDs, and workflow status.",
      inputSchema: projectArgs,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir }) => {
      const store = await openStore(projectDir);
      const project = await store.load();
      return toolResult(`Kanvis Studio project revision ${project.revision}.`, {
        project: project as unknown as Record<string, unknown>,
        projectFile: store.projectFile,
      });
    },
  );

  server.registerTool(
    "apply_visualhyper_operations",
    {
      title: "Apply Kanvis Studio Operations",
      description: "Atomically apply validated scene, timing, text, caption, asset, transform, or workflow status operations at a known base revision.",
      inputSchema: {
        ...projectArgs,
        baseRevision: z.number().int().nonnegative(),
        label: z.string().max(200).optional(),
        dryRun: z.boolean().optional(),
        operations: z.array(projectOperationSchema).min(1).max(100),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectDir, baseRevision, label, dryRun, operations }) => {
      const store = await openStore(projectDir);
      if (dryRun) {
        const current = await store.load();
        const simulated = applyProjectOperations(current, { baseRevision, operations, ...(label ? { label } : {}) }).project;
        const resolved = await new ArtifactStore(store.projectDir).load();
        const editabilityReport = evaluateEditability(simulated, resolved?.artifact ?? null, { mode: "warn" });
        return toolResult(`Dry-run succeeded for ${operations.length} operation(s). Revision unchanged (${current.revision}).`, {
          dryRun: true,
          currentRevision: current.revision,
          projectedRevision: simulated.revision,
          editabilityReport,
        });
      }
      const project = await store.apply({ baseRevision, operations, ...(label ? { label } : {}) });
      return toolResult(`Applied ${operations.length} operation(s). Current revision: ${project.revision}.`, {
        project: project as unknown as Record<string, unknown>,
        revision: project.revision,
      });
    },
  );

  server.registerTool(
    "list_kanvis_workflows",
    {
      title: "List Kanvis Creation Workflows",
      description: "List validated built-in and project-local Kanvis workflows for animation, avatar, and真人 footage creation modes.",
      inputSchema: {
        ...projectArgs,
        mode: z.enum(["animation", "avatar", "footage"]).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir, mode }) => {
      const store = await openStore(projectDir);
      const workflows = await new WorkflowRegistry(store.projectDir).list(mode);
      return toolResult(`Found ${workflows.length} Kanvis workflow(s).`, { workflows });
    },
  );

  server.registerTool(
    "list_kanvis_style_skills",
    {
      title: "List Kanvis Style Skills",
      description: "List safe creator-facing summaries of built-in and project-local Style Skills. Optionally filter by source material type.",
      inputSchema: {
        ...projectArgs,
        materialType: z.enum(["animation", "avatar", "footage"]).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir, materialType }) => {
      const store = await openStore(projectDir);
      const styleSkills = await new WorkflowRegistry(store.projectDir).listStyleSkills(materialType);
      return toolResult(`Found ${styleSkills.length} Kanvis Style Skill(s).`, { styleSkills });
    },
  );

  server.registerTool(
    "import_kanvis_style_skill",
    {
      title: "Import Local Kanvis Style Skill",
      description: "Safely register a local SKILL.md as a project-local Kanvis creation workflow without executing the Skill during import.",
      inputSchema: {
        ...projectArgs,
        skillDir: z.string().min(1),
        mode: z.enum(["animation", "avatar", "footage"]).default("avatar"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir, skillDir, mode }) => {
      const store = await openStore(projectDir);
      const registry = new WorkflowRegistry(store.projectDir);
      const imported = await registry.importStyleSkill(skillDir, mode);
      const styleSkill = (await registry.listStyleSkills(mode)).find((entry) => entry.workflowId === imported.manifest.id);
      if (!styleSkill) throw new Error("Imported Style Skill was not registered.");
      return toolResult(`Imported Kanvis Style Skill ${styleSkill.name}.`, { styleSkill });
    },
  );

  server.registerTool(
    "get_kanvis_artifact",
    {
      title: "Get Kanvis Video Project",
      description: "Read and validate the latest project-local Kanvis video artifact without embedding media bytes.",
      inputSchema: projectArgs,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir }) => {
      const store = await openStore(projectDir);
      const artifact = await new ArtifactStore(store.projectDir).load();
      return toolResult(artifact ? `Kanvis artifact ${artifact.artifact.artifactId} is ${artifact.artifact.status}.` : "No Kanvis artifact has been created yet.", { artifact });
    },
  );

  server.registerTool(
    "prepare_kanvis_workflow",
    {
      title: "Prepare Kanvis Creation Task",
      description: "Validate user inputs for a registered Kanvis workflow and return the exact prompt to send to the current Codex task. Does not execute a shell command or start another thread.",
      inputSchema: {
        ...projectArgs,
        workflowId: z.string().min(1).max(64),
        values: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir, workflowId, values }) => {
      const store = await openStore(projectDir);
      const registered = await new WorkflowRegistry(store.projectDir).get(workflowId);
      if (!registered) throw new Error(`Kanvis workflow is not registered: ${workflowId}`);
      if (!registered.capability.available) throw new Error(registered.capability.message);
      const prompt = buildWorkflowPrompt({ manifest: registered.manifest, values, projectDir: store.projectDir });
      return toolResult(`Kanvis workflow ${workflowId} is ready to send to the current task.`, { prompt, workflow: registered });
    },
  );

  server.registerTool(
    "update_kanvis_parameter",
    {
      title: "Update Kanvis Video Parameter",
      description: "Update one artifact-declared parameter without calling Codex or a generation provider. Uses optimistic artifact revision control.",
      inputSchema: {
        ...projectArgs,
        baseRevision: z.number().int().nonnegative(),
        parameterId: z.string().min(1),
        value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectDir, baseRevision, parameterId, value }) => {
      const store = await openStore(projectDir);
      const artifact = await new ArtifactStore(store.projectDir).updateParameter({ baseRevision, parameterId, value });
      return toolResult(`Updated Kanvis parameter ${parameterId} at edit revision ${artifact.artifact.editRevision}.`, { artifact });
    },
  );

  server.registerTool(
    "add_kanvis_layer",
    {
      title: "Add Kanvis Video Layer",
      description: "Add one validated project-local layer, including a neutral motion-scene composite, as an undoable artifact revision.",
      inputSchema: {
        ...projectArgs,
        baseRevision: z.number().int().nonnegative(),
        dryRun: z.boolean().optional(),
        layer: addableLayerSchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectDir, baseRevision, dryRun, layer }) => {
      const store = await openStore(projectDir);
      if (dryRun) {
        const current = await new ArtifactStore(store.projectDir).load();
        if (!current) throw new Error("No Kanvis artifact is available to simulate.");
        const simulated = syncArtifactRemotionDirtyState(addArtifactLayer({ artifact: current.artifact, baseRevision, layer }));
        const project = await store.load();
        const editabilityReport = evaluateEditability(project, simulated, { mode: "warn" });
        return toolResult(`Dry-run succeeded for adding layer ${layer.id}. editRevision unchanged (${current.artifact.editRevision}).`, {
          dryRun: true,
          currentEditRevision: current.artifact.editRevision,
          projectedEditRevision: simulated.editRevision,
          editabilityReport,
        });
      }
      ensureDesktopWorkbenchOpen(store.projectDir);
      const artifact = await new ArtifactStore(store.projectDir).addLayer({ baseRevision, layer });
      return toolResult(`Added Kanvis layer ${layer.id} at edit revision ${artifact.artifact.editRevision}.`, { artifact });
    },
  );

  server.registerTool(
    "update_kanvis_layer",
    {
      title: "Update Kanvis Video Layer",
      description: "Update one artifact-declared layer transform, visibility, lock state, or text without calling a generation provider.",
      inputSchema: {
        ...projectArgs,
        baseRevision: z.number().int().nonnegative(),
        layerId: z.string().min(1),
        patch: editableLayerPatchSchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectDir, baseRevision, layerId, patch }) => {
      const store = await openStore(projectDir);
      const artifact = await new ArtifactStore(store.projectDir).updateLayer({ baseRevision, layerId, patch });
      return toolResult(`Updated Kanvis layer ${layerId} at edit revision ${artifact.artifact.editRevision}.`, { artifact });
    },
  );

  server.registerTool(
    "split_kanvis_layer",
    {
      title: "Split Kanvis Timeline Layer",
      description: "Split one timing-editable artifact layer at an interior playhead frame as one undoable revision.",
      inputSchema: {
        ...projectArgs,
        baseRevision: z.number().int().nonnegative(),
        layerId: z.string().min(1),
        splitFrame: z.number().int().nonnegative(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectDir, baseRevision, layerId, splitFrame }) => {
      const store = await openStore(projectDir);
      const artifact = await new ArtifactStore(store.projectDir).splitLayer({ baseRevision, layerId, splitFrame });
      return toolResult(`Split Kanvis layer ${layerId} at frame ${splitFrame}. Revision ${artifact.artifact.editRevision}.`, { artifact });
    },
  );

  server.registerTool(
    "delete_kanvis_layer",
    {
      title: "Delete Kanvis Timeline Layer",
      description: "Hide one unlocked artifact layer as an undoable timeline deletion without destroying its source data.",
      inputSchema: {
        ...projectArgs,
        baseRevision: z.number().int().nonnegative(),
        layerId: z.string().min(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectDir, baseRevision, layerId }) => {
      const store = await openStore(projectDir);
      const artifact = await new ArtifactStore(store.projectDir).deleteLayer({ baseRevision, layerId });
      return toolResult(`Deleted Kanvis layer ${layerId}. Revision ${artifact.artifact.editRevision}.`, { artifact });
    },
  );

  server.registerTool(
    "undo_kanvis_artifact_edit",
    {
      title: "Undo Kanvis Parameter Edit",
      description: "Undo the latest no-token artifact parameter edit.",
      inputSchema: projectArgs,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectDir }) => {
      const store = await openStore(projectDir);
      const artifact = await new ArtifactStore(store.projectDir).undoEdit();
      return toolResult(`Undid Kanvis artifact edit. Revision ${artifact.artifact.editRevision}.`, { artifact });
    },
  );

  server.registerTool(
    "redo_kanvis_artifact_edit",
    {
      title: "Redo Kanvis Parameter Edit",
      description: "Redo the latest undone no-token artifact parameter edit.",
      inputSchema: projectArgs,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectDir }) => {
      const store = await openStore(projectDir);
      const artifact = await new ArtifactStore(store.projectDir).redoEdit();
      return toolResult(`Redid Kanvis artifact edit. Revision ${artifact.artifact.editRevision}.`, { artifact });
    },
  );

  server.registerTool(
    "start_kanvis_render",
    {
      title: "Render Kanvis Video",
      description: "Start a user-approved HyperFrames render for the current Kanvis artifact. The job verifies lint, runtime, layout, output existence, size, and ffprobe duration.",
      inputSchema: {
        ...projectArgs,
        quality: z.enum(["draft", "standard", "high"]).default("standard"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectDir, quality }) => {
      const store = await openStore(projectDir);
      const job = await renderManagerFor(store).start(quality);
      return toolResult(`Kanvis render ${job.id} is queued.`, { job });
    },
  );

  server.registerTool(
    "cancel_kanvis_render",
    {
      title: "Cancel Kanvis Render",
      description: "Request cancellation of a render started by this MCP server process.",
      inputSchema: { ...projectArgs, jobId: z.string().min(1) },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir, jobId }) => {
      const store = await openStore(projectDir);
      const canceled = await renderManagerFor(store).cancel(jobId);
      return toolResult(canceled ? `Cancellation requested for ${jobId}.` : `Render ${jobId} is not running in this server instance.`, { canceled, jobId });
    },
  );

  server.registerTool(
    "list_visualhyper_assets",
    {
      title: "List Kanvis Studio Assets",
      description: "List project-local asset IDs and metadata without embedding media bytes in MCP output.",
      inputSchema: projectArgs,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir }) => {
      const project = await (await openStore(projectDir)).load();
      return toolResult(`Found ${project.assets.length} Kanvis Studio asset(s).`, { assets: project.assets as unknown as Record<string, unknown>[] });
    },
  );

  server.registerTool(
    "undo_visualhyper_project",
    {
      title: "Undo Kanvis Studio Project",
      description: "Undo the latest structured project operation batch.",
      inputSchema: projectArgs,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectDir }) => {
      const project = await (await openStore(projectDir)).undo();
      return toolResult(`Undo completed. Current revision: ${project.revision}.`, {
        project: project as unknown as Record<string, unknown>,
        revision: project.revision,
      });
    },
  );

  server.registerTool(
    "redo_visualhyper_project",
    {
      title: "Redo Kanvis Studio Project",
      description: "Redo the latest undone structured project operation batch.",
      inputSchema: projectArgs,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectDir }) => {
      const project = await (await openStore(projectDir)).redo();
      return toolResult(`Redo completed. Current revision: ${project.revision}.`, {
        project: project as unknown as Record<string, unknown>,
        revision: project.revision,
      });
    },
  );

  server.registerTool(
    "inspect_kanvis_remotion",
    {
      title: "Inspect Local BYO Remotion Project",
      description: "Read-only static inspection of a local Remotion project (compositions, defaultProps, Zod propsSchema, protocol components, and local CLI detection).",
      inputSchema: {
        ...projectArgs,
        sourceDir: z.string().min(1).max(2_048),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir, sourceDir }) => {
      await openStore(projectDir);
      const inspection = await inspectRemotionProject(sourceDir);
      return toolResult(`Inspected Remotion project ${inspection.sourceName} (${inspection.components.length} composition(s), level=${inspection.level}).`, {
        inspection: inspection as unknown as Record<string, unknown>,
      });
    },
  );

  server.registerTool(
    "import_kanvis_remotion",
    {
      title: "Import Local BYO Remotion Project into Kanvis Workbench",
      description: "Import a local BYO Remotion project (standard Composition or MOTION_COMPONENTS protocol) into the Kanvis timeline as editable motion-component layer(s) and focus the desktop workbench.",
      inputSchema: {
        ...projectArgs,
        sourceDir: z.string().min(1).max(2_048),
        mode: z.enum(["auto", "composition", "protocol"]).default("auto"),
        entryPoint: z.string().min(1).max(512).optional(),
        compositionId: z.string().min(1).max(80).optional(),
        startFrame: z.number().int().nonnegative().optional(),
        durationFrames: z.number().int().positive().optional(),
        transparent: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectDir, sourceDir, mode, entryPoint, compositionId, startFrame, durationFrames, transparent }) => {
      const store = await openStore(projectDir);
      const artifactStore = new ArtifactStore(store.projectDir);
      ensureDesktopWorkbenchOpen(store.projectDir);
      const res = mode === "composition"
        ? await importRemotionCompositionToProject({ projectDir: store.projectDir, artifactStore, sourceDir, entryPoint, compositionId, startFrame, durationFrames, transparent })
        : await importRemotionNativeToProject({ projectDir: store.projectDir, artifactStore, sourceDir, entryPoint, compositionId, startFrame, durationFrames, transparent });
      return toolResult(`Imported Remotion project into Kanvis timeline (editRevision=${res.artifact.artifact.editRevision}).`, res as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    "render_kanvis_remotion_preview",
    {
      title: "Render BYO Remotion Preview",
      description: "Render a still PNG or full video (MP4 or transparent VP9 WebM) for an imported BYO Remotion layer using the user's local Remotion CLI. Requires confirmedExecute=true.",
      inputSchema: {
        ...projectArgs,
        layerId: z.string().min(1).max(128),
        mode: z.enum(["still", "video"]).default("still"),
        frame: z.number().int().nonnegative().optional(),
        transparent: z.boolean().optional(),
        force: z.boolean().optional(),
        confirmedExecute: z.literal(true),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectDir, layerId, mode, frame, transparent, force, confirmedExecute }) => {
      const store = await openStore(projectDir);
      const artifactStore = new ArtifactStore(store.projectDir);
      const res = await renderRemotionPreview({
        projectDir: store.projectDir,
        projectStore: store,
        artifactStore,
        layerId,
        mode,
        frame,
        transparent,
        force,
        confirmedExecute,
      });
      return toolResult(`Rendered Remotion ${res.mode} preview (assetId=${res.assetId}, cached=${res.cached}).`, res as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    "kanvis_get_capabilities",
    {
      title: "Get Kanvis Studio Capabilities",
      description: "Return workbench version, desktop defaultProjectsDir draft box path, supported engines, local BYO Remotion CLI detection status, canvas limits, and editability harness thresholds. projectDir is optional.",
      inputSchema: {
        projectDir: z.string().min(1).optional().describe("Optional active project directory; omit when querying default draft box before creating a project."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir }) => {
      const draftSettings = resolveDesktopDraftSettings();
      let cli = detectLocalRemotionCli(draftSettings.defaultProjectsDir);
      let currentCanvas: unknown = null;
      if (projectDir?.trim()) {
        const store = await openStore(projectDir);
        cli = detectLocalRemotionCli(store.projectDir);
        const resolved = await new ArtifactStore(store.projectDir).load();
        currentCanvas = resolved?.artifact.canvas ?? null;
      }
      return toolResult("Kanvis Studio capabilities retrieved.", {
        appVersion: "1.0.16",
        supportedAgents: ["antigravity", "claude", "codex"],
        defaultProjectsDir: draftSettings.defaultProjectsDir,
        activeProjectDir: draftSettings.activeProjectDir ?? null,
        recentProjectsCount: draftSettings.recentProjectsCount,
        engines: ["native-svg-html", "hyperframes", "byo-remotion-tsx"],
        remotionCli: { detected: Boolean(cli.localRemotionBin), hasLocalNodeModules: cli.hasLocalNodeModules, binPath: cli.localRemotionBin ?? null, bundled: false },
        canvasLimits: { maxWidth: 3840, maxHeight: 3840, maxFps: 120, supportedAspects: ["16:9", "9:16", "1:1", "3:4", "4:3"] },
        harnessThresholds: { minCaptionEditableRatio: 0.5, minMotionParamEditableRatio: 0.5, maxBakedLayerRatio: 0.5, safeMarginRatio: 0.045 },
        currentCanvas,
      });
    },
  );

  server.registerTool(
    "kanvis_batch_add_layers",
    {
      title: "Batch Add Editable Timeline Layers",
      description: "Add multiple editable timeline layers (video, audio, image, motion-component, text, caption) in one call, auto-extending canvas duration if needed. Supports dryRun=true to validate via four-layer Editability Harness.",
      inputSchema: {
        ...projectArgs,
        baseRevision: z.number().int().nonnegative(),
        dryRun: z.boolean().optional(),
        harnessMode: z.enum(["warn", "strict"]).optional(),
        autoExtendCanvas: z.boolean().optional(),
        layers: z.array(addableLayerSchema).min(1).max(100),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectDir, baseRevision, dryRun, harnessMode, autoExtendCanvas, layers }) => {
      const store = await openStore(projectDir);
      const artifactStore = new ArtifactStore(store.projectDir);
      const res = await batchAddArtifactLayers({
        projectStore: store,
        artifactStore,
        baseRevision,
        dryRun,
        harnessMode,
        autoExtendCanvas,
        layers,
      });
      if (!res.dryRun) ensureDesktopWorkbenchOpen(store.projectDir);
      return toolResult(
        res.dryRun
          ? `Dry-run validated ${res.addedLayerIds.length} layer(s). editRevision unchanged (${res.currentEditRevision}).`
          : `Added ${res.addedLayerIds.length} editable layer(s) (editRevision=${res.projectedEditRevision}).`,
        res as unknown as Record<string, unknown>,
      );
    },
  );

  server.registerTool(
    "kanvis_batch_edit_layers",
    {
      title: "Batch Edit Timeline Layers",
      description: "Atomically apply multiple editableLayer mutations (update_layer, split_layer, delete_layer) collapsed into one undoable revision. Supports dryRun=true.",
      inputSchema: {
        ...projectArgs,
        baseRevision: z.number().int().nonnegative(),
        label: z.string().min(1).max(200).optional(),
        dryRun: z.boolean().optional(),
        operations: z.array(artifactBatchOperationSchema).min(1).max(100),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectDir, baseRevision, label, dryRun, operations }) => {
      const store = await openStore(projectDir);
      const artifactStore = new ArtifactStore(store.projectDir);
      if (dryRun) {
        const current = await artifactStore.load();
        if (!current) throw new Error("No Kanvis artifact is available to simulate.");
        const simulated = syncArtifactRemotionDirtyState(applyArtifactBatch({ artifact: current.artifact, baseRevision, label, operations }));
        const project = await store.load();
        const editabilityReport = evaluateEditability(project, simulated, { mode: "warn" });
        return toolResult(`Dry-run validated ${operations.length} layer edit(s). editRevision unchanged (${current.artifact.editRevision}).`, {
          dryRun: true,
          currentEditRevision: current.artifact.editRevision,
          projectedEditRevision: simulated.editRevision,
          operationsCount: operations.length,
          editabilityReport,
        });
      }
      const resolved = await artifactStore.applyBatch({ baseRevision, label, operations });
      await artifactStore.synchronizeGeneratedOverlay(await store.load()).catch(() => false);
      return toolResult(`Applied ${operations.length} layer edit(s) at editRevision ${resolved.artifact.editRevision}.`, {
        artifact: resolved.artifact as unknown as Record<string, unknown>,
        editRevision: resolved.artifact.editRevision,
      });
    },
  );

  server.registerTool(
    "kanvis_set_captions",
    {
      title: "Set Editable Captions & Timeline Caption Track",
      description: "Batch-set editable captions from structured caption items or SRT text, syncing both project.captions and safe-area editable caption layers on the timeline.",
      inputSchema: {
        ...projectArgs,
        captions: z.array(z.object({
          id: z.string().min(1).max(128).optional(),
          sceneId: z.string().min(1).max(128).optional(),
          startMs: z.number().nonnegative(),
          endMs: z.number().positive(),
          text: z.string().min(1).max(2_000),
          style: captionStyleSchema.optional(),
        }).strict()).max(2_000).optional(),
        srt: z.string().max(500_000).optional(),
        replace: z.boolean().default(true),
        syncCaptionLayer: z.boolean().default(true),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir, captions, srt, replace, syncCaptionLayer }) => {
      if (!srt?.trim() && !captions?.length) {
        throw new Error("Provide either captions array or srt text.");
      }
      const store = await openStore(projectDir);
      const artifactStore = new ArtifactStore(store.projectDir);
      const res = await setProjectCaptionsAndTrack({
        projectStore: store,
        artifactStore,
        captions,
        srt,
        replace,
        syncCaptionLayer,
      });
      return toolResult(`Synced ${res.captionCount} editable caption(s) (editRevision=${res.artifact.artifact.editRevision}).`, {
        captionCount: res.captionCount,
        projectRevision: res.project.revision,
        editRevision: res.artifact.artifact.editRevision,
        editabilityReport: res.editabilityReport as unknown as Record<string, unknown>,
      });
    },
  );

  server.registerTool(
    "kanvis_list_motion_catalog",
    {
      title: "List Kanvis Motion Catalog",
      description: "List built-in MOTION_CATALOG components and imported Remotion TSX layers with propsSchema.",
      inputSchema: projectArgs,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir }) => {
      const store = await openStore(projectDir);
      const resolved = await new ArtifactStore(store.projectDir).load();
      const importedRemotion = (resolved?.artifact.editableLayers ?? [])
        .filter((l) => !l.deleted && l.kind === "motion-component" && (l.motionProps as Record<string, unknown> | undefined)?._runtime === "remotion-tsx")
        .map((l) => ({
          layerId: l.id,
          componentId: l.componentId ?? "",
          name: l.name ?? l.id,
          propsSchema: (l.motionProps as Record<string, unknown> | undefined)?._propsSchema ?? {},
        }));
      return toolResult(`Found ${MOTION_CATALOG.length} built-in motion components and ${importedRemotion.length} imported Remotion layer(s).`, {
        builtIn: MOTION_CATALOG.map((item) => ({ id: item.id, name: item.name, category: item.category, propsSchema: item.propsSchema, layouts: item.layouts ?? ["landscape", "portrait"] })),
        importedRemotion,
      });
    },
  );

  server.registerTool(
    "kanvis_ingest_asset",
    {
      title: "Ingest Local Asset with Role & Metadata",
      description: "Safely ingest a local file by path with sha256 deduplication, ffprobe metadata, and proxy transcoding for qtrle .mov / oversized .wav.",
      inputSchema: {
        ...projectArgs,
        sourcePath: z.string().min(1).max(2_048),
        role: assetRoleSchema,
        name: z.string().min(1).max(140).optional(),
        allowBakedMedia: z.boolean().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir, sourcePath, role, name, allowBakedMedia }) => {
      const store = await openStore(projectDir);
      const res = await ingestLocalAsset({ projectDir: store.projectDir, projectStore: store, sourcePath, role, name, allowBakedMedia });
      return toolResult(res.deduplicated ? `Deduplicated asset ${res.asset.id}.` : `Ingested asset ${res.asset.id}.`, res as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    "kanvis_stage_publish_bundle",
    {
      title: "Stage Publish Bundle for Distribution Bridge",
      description: "Validate platform specifications and write a PublishBundle JSON aligned with the 127.0.0.1:18765 distribution bridge.",
      inputSchema: {
        ...projectArgs,
        videoPath: z.string().min(1).max(2_048).optional(),
        outputIndex: z.number().int().nonnegative().optional(),
        cover3x4AssetId: z.string().min(1).max(160).optional(),
        cover4x3AssetId: z.string().min(1).max(160).optional(),
        platforms: z.array(z.string().min(1)).min(1),
        title: z.string().min(1).max(200),
        body: z.string().max(10_000).optional(),
        tags: z.union([z.string(), z.array(z.string())]).optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectDir, videoPath, outputIndex, cover3x4AssetId, cover4x3AssetId, platforms, title, body, tags }) => {
      const store = await openStore(projectDir);
      const res = await stagePublishBundle({
        projectDir: store.projectDir,
        projectStore: store,
        artifactStore: new ArtifactStore(store.projectDir),
        videoPath,
        outputIndex,
        cover3x4AssetId,
        cover4x3AssetId,
        platforms,
        title,
        body,
        tags,
      });
      return toolResult(`Staged PublishBundle ${res.bundleId}.`, res as unknown as Record<string, unknown>);
    },
  );

  server.registerTool(
    "kanvis_get_active_project",
    {
      title: "Get Active Kanvis Desktop Project",
      description: "Return the project currently open in Kanvis Studio desktop (projectDir, canvas dimensions, fps, editRevision, pending canvas review count). Call this first when the user does not specify a path.",
      inputSchema: {
        projectDir: z.string().min(1).optional().describe("Optional explicit projectDir override."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir }) => {
      const store = await openStore(projectDir);
      const [project, resolved, reviews, styleMemory] = await Promise.all([
        store.load(),
        new ArtifactStore(store.projectDir).load(),
        new ReviewStore(store.projectDir).load(),
        loadStyleMemory(store.projectDir).catch(() => null),
      ]);
      const pendingCount = reviews.threads.filter((t) => t.status === "pending").length;
      const waitingAiCount = reviews.threads.filter((t) => t.status === "waiting_ai").length;
      const needsReviewCount = reviews.threads.filter((t) => t.status === "needs_review").length;
      const handoffFile = path.join(store.projectDir, ".visualhyper", "review-handoff.json");
      const projectTitle = project.metadata?.title || path.basename(store.projectDir) || project.projectId;
      const activeStyleRules = (styleMemory?.effectiveRules ?? []).filter((r) => r.enabled);
      return toolResult(
        `Active Kanvis project: ${projectTitle} at ${store.projectDir} (editRevision=${resolved?.artifact.editRevision ?? 0}, openReviews=${pendingCount + waitingAiCount + needsReviewCount}, styleMemoryRules=${activeStyleRules.length}).`,
        {
          projectDir: store.projectDir,
          projectId: project.projectId,
          title: projectTitle,
          projectRevision: project.revision,
          editRevision: resolved?.artifact.editRevision ?? 0,
          canvas: (resolved?.artifact.canvas ?? null) as unknown as Record<string, unknown>,
          reviewCounts: {
            total: reviews.threads.length,
            pending: pendingCount,
            waitingAi: waitingAiCount,
            needsReview: needsReviewCount,
            resolved: reviews.threads.filter((t) => t.status === "resolved").length,
          },
          styleMemoryCount: activeStyleRules.length,
          styleMemoryPrompt: styleMemory ? formatStyleMemoryForPrompt(styleMemory) : "",
          handoffFile: existsSync(handoffFile) ? handoffFile : null,
        },
      );
    },
  );

  server.registerTool(
    "kanvis_get_canvas_reviews",
    {
      title: "Get Canvas Annotations & Review Threads",
      description: "Fetch canvas review pins/annotations from the active Kanvis project, including exact timecodes, normalized & pixel pin coordinates (pinX, pinY), matched hit layers under each pin, user feedback history, and annotated frame snapshot PNG paths ready for multimodal inspection.",
      inputSchema: {
        ...projectArgs,
        status: z.enum(["open", "all", "pending", "waiting_ai", "needs_review", "resolved"]).default("open").describe("'open' returns pending + waiting_ai + needs_review threads (default)."),
        captureSnapshots: z.boolean().default(true).describe("When true, exports annotated PNG preview frames with red target markers to .visualhyper/review-snapshots/ so you can visually inspect each pin."),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir, status, captureSnapshots }) => {
      const store = await openStore(projectDir);
      const [project, resolved, reviewState, styleMemory] = await Promise.all([
        store.load(),
        new ArtifactStore(store.projectDir).load(),
        new ReviewStore(store.projectDir).load(),
        loadStyleMemory(store.projectDir).catch(() => null),
      ]);
      const fps = Math.max(1, resolved?.artifact.canvas?.fps ?? 30);
      const cw = Math.max(1, resolved?.artifact.canvas?.width ?? 1080);
      const ch = Math.max(1, resolved?.artifact.canvas?.height ?? 1920);
      const filtered = reviewState.threads.filter((t) => {
        if (status === "all") return true;
        if (status === "open") return t.status === "pending" || t.status === "waiting_ai" || t.status === "needs_review";
        return t.status === status;
      });
      const items = await Promise.all(filtered.map(async (t) => {
        const tc = t.endFrame !== undefined && t.endFrame > t.startFrame
          ? `${formatReviewTimecode(t.startFrame, fps)}–${formatReviewTimecode(t.endFrame, fps)}`
          : formatReviewTimecode(t.startFrame, fps);
        const { hitLayers, visibleLayersAtFrame } = findHitLayersAtReview(resolved?.artifact, t.startFrame, t.pinX, t.pinY);
        const snapshotPath = captureSnapshots
          ? await captureReviewFrameSnapshot({
              projectDir: store.projectDir,
              project,
              artifact: resolved?.artifact,
              frame: t.startFrame,
              pinX: t.pinX,
              pinY: t.pinY,
              outFileName: `${t.id}.png`,
            }).catch(() => null)
          : null;
        return {
          id: t.id,
          status: t.status,
          assignee: t.assignee ?? reviewState.assignee,
          timecode: tc,
          startFrame: t.startFrame,
          endFrame: t.endFrame ?? t.startFrame,
          ...(t.pinX !== undefined ? { pinX: t.pinX, pinPixelX: Math.round(t.pinX * cw) } : {}),
          ...(t.pinY !== undefined ? { pinY: t.pinY, pinPixelY: Math.round(t.pinY * ch) } : {}),
          latestUserFeedback: [...t.messages].reverse().find((m) => m.role === "user")?.text ?? "",
          history: t.messages,
          hitLayers,
          visibleLayersCount: visibleLayersAtFrame.length,
          visibleLayersAtFrame: visibleLayersAtFrame.slice(0, 12),
          snapshotPath,
        };
      }));
      return toolResult(
        `Retrieved ${items.length} canvas review thread(s) from ${store.projectDir} (editRevision=${resolved?.artifact.editRevision ?? 0}).`,
        {
          projectDir: store.projectDir,
          editRevision: resolved?.artifact.editRevision ?? 0,
          fps,
          canvas: (resolved?.artifact.canvas ?? null) as unknown as Record<string, unknown>,
          count: items.length,
          items,
          styleMemoryPrompt: styleMemory ? formatStyleMemoryForPrompt(styleMemory) : "",
        },
      );
    },
  );

  server.registerTool(
    "kanvis_capture_frame",
    {
      title: "Capture Video Frame Snapshot for Visual Verification",
      description: "Extract a real PNG frame at a given frame number or timestamp (optionally marking pinX/pinY with a red crosshair) into .visualhyper/review-snapshots/ so you can inspect visual layout before or after editing.",
      inputSchema: {
        ...projectArgs,
        frame: z.number().int().nonnegative().optional().describe("Target frame index (0-based). Provide either frame or timeSec."),
        timeSec: z.number().nonnegative().optional().describe("Target timestamp in seconds (used if frame is omitted)."),
        pinX: z.number().min(0).max(1).optional(),
        pinY: z.number().min(0).max(1).optional(),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir, frame, timeSec, pinX, pinY }) => {
      const store = await openStore(projectDir);
      const [project, resolved] = await Promise.all([
        store.load(),
        new ArtifactStore(store.projectDir).load(),
      ]);
      const fps = Math.max(1, resolved?.artifact.canvas?.fps ?? 30);
      const targetFrame = frame !== undefined ? frame : Math.round(Math.max(0, Number(timeSec ?? 0)) * fps);
      const snapshotPath = await captureReviewFrameSnapshot({
        projectDir: store.projectDir,
        project,
        artifact: resolved?.artifact,
        frame: targetFrame,
        pinX,
        pinY,
        outFileName: `capture_f${targetFrame}.png`,
      });
      const { hitLayers, visibleLayersAtFrame } = findHitLayersAtReview(resolved?.artifact, targetFrame, pinX, pinY);
      return toolResult(
        snapshotPath
          ? `Captured frame ${targetFrame} (${formatReviewTimecode(targetFrame, fps)}) to ${snapshotPath}.`
          : `No video/image asset frame available at frame ${targetFrame}; returned visible layer geometry instead.`,
        {
          projectDir: store.projectDir,
          frame: targetFrame,
          timecode: formatReviewTimecode(targetFrame, fps),
          snapshotPath,
          hitLayers,
          visibleLayersAtFrame: visibleLayersAtFrame.slice(0, 15),
        },
      );
    },
  );

  server.registerTool(
    "kanvis_reply_and_resolve_review",
    {
      title: "Reply & Update Canvas Review Pin Status",
      description: "Write your edit summary back into a canvas review thread and update its status to 'needs_review' (已改·待看, default) or 'resolved' (已完成). The desktop workbench updates the pin color live over SSE.",
      inputSchema: {
        ...projectArgs,
        threadId: z.string().min(1).max(128),
        replyText: z.string().min(1).max(6_000).describe("Concise explanation of what was modified on the timeline."),
        nextStatus: z.enum(["needs_review", "resolved"]).default("needs_review"),
        revision: z.number().int().nonnegative().optional().describe("Optional artifact editRevision after applying edits."),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ projectDir, threadId, replyText, nextStatus, revision }) => {
      const store = await openStore(projectDir);
      const reviewStore = new ReviewStore(store.projectDir);
      const current = await reviewStore.load();
      if (!current.threads.some((t) => t.id === threadId)) {
        throw new Error(`Canvas review thread not found: ${threadId}`);
      }
      const effectiveRev = revision ?? (await new ArtifactStore(store.projectDir).load())?.artifact.editRevision;
      const updated = await reviewStore.reply(
        threadId,
        {
          id: `msg_${randomUUID().slice(0, 8)}`,
          role: "ai",
          text: replyText.trim(),
          ...(effectiveRev !== undefined ? { revision: effectiveRev } : {}),
          createdAt: new Date().toISOString(),
        },
        nextStatus,
      );
      const target = updated.threads.find((t) => t.id === threadId);
      return toolResult(
        `Updated canvas review ${threadId} -> ${nextStatus}${effectiveRev !== undefined ? ` (editRevision=${effectiveRev})` : ""}.`,
        {
          projectDir: store.projectDir,
          threadId,
          status: target?.status ?? nextStatus,
          editRevision: effectiveRev ?? 0,
        },
      );
    },
  );

  server.registerTool(
    "kanvis_get_style_memory",
    {
      title: "Get Creator Style Memory (审美记忆)",
      description: "Read the creator's saved global (~/.kanvis/style-memory.md) and project-level aesthetic preferences (subtitle style, motion pacing, layout safe zones, audio mix, cover style). Always consult these before editing so results match the creator's taste consistently.",
      inputSchema: {
        ...projectArgs,
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir }) => {
      let resolvedDir: string | undefined;
      try {
        resolvedDir = (await openStore(projectDir)).projectDir;
      } catch {
        resolvedDir = undefined;
      }
      const memory = await loadStyleMemory(resolvedDir);
      const activeCount = memory.effectiveRules.filter((r) => r.enabled).length;
      return toolResult(
        `Loaded ${activeCount} active style memory rule(s) (${memory.globalRules.length} global, ${memory.projectRules.length} project).`,
        {
          projectDir: resolvedDir ?? null,
          globalMarkdownPath: memory.globalMarkdownPath,
          activeCount,
          effectiveRules: memory.effectiveRules,
          promptBlock: formatStyleMemoryForPrompt(memory),
          markdown: memory.markdown,
        },
      );
    },
  );

  server.registerTool(
    "kanvis_save_style_rule",
    {
      title: "Save Creator Style Preference into Style Memory",
      description: "Persist a creator's confirmed editing or aesthetic preference into Kanvis Style Memory (global by default, or project-scoped), either directly as rule text or distilled from an existing canvas review threadId.",
      inputSchema: {
        ...projectArgs,
        rule: z.string().min(1).max(600).optional().describe("Concise actionable style preference rule to remember for future edits."),
        threadId: z.string().min(1).max(128).optional().describe("Optional canvas review threadId to distill into a reusable style rule."),
        title: z.string().max(120).optional(),
        category: styleMemoryCategorySchema.optional(),
        scope: styleMemoryScopeSchema.default("global"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ projectDir, rule, threadId, title, category, scope }) => {
      let resolvedDir: string | undefined;
      try {
        resolvedDir = (await openStore(projectDir)).projectDir;
      } catch {
        resolvedDir = undefined;
      }
      if (threadId) {
        if (!resolvedDir) throw new Error("需要打开或指定 projectDir 才能从画布批注沉淀偏好");
        const [reviews, resolved] = await Promise.all([
          new ReviewStore(resolvedDir).load(),
          new ArtifactStore(resolvedDir).load(),
        ]);
        const thread = reviews.threads.find((t) => t.id === threadId);
        if (!thread) throw new Error(`Canvas review thread not found: ${threadId}`);
        const res = await saveStyleRuleFromReviewThread({
          thread,
          fps: resolved?.artifact.canvas?.fps ?? 30,
          scope,
          category,
          title,
          customRule: rule,
          projectDir: resolvedDir,
        });
        return toolResult(
          `${res.deduplicated ? "Updated" : "Saved"} style memory rule [${res.rule.category}] "${res.rule.title}" from review ${threadId}.`,
          {
            deduplicated: res.deduplicated,
            rule: res.rule,
            activeCount: res.memory.effectiveRules.filter((r) => r.enabled).length,
            globalMarkdownPath: res.memory.globalMarkdownPath,
          },
        );
      }
      if (!rule || !rule.trim()) {
        throw new Error("请提供 rule 偏好内容或 threadId");
      }
      const res = await upsertStyleMemoryRule({
        scope,
        category,
        title,
        rule: rule.trim(),
        source: "mcp",
        projectDir: resolvedDir,
      });
      return toolResult(
        `${res.deduplicated ? "Updated" : "Saved"} style memory rule [${res.rule.category}] "${res.rule.title}".`,
        {
          deduplicated: res.deduplicated,
          rule: res.rule,
          activeCount: res.memory.effectiveRules.filter((r) => r.enabled).length,
          globalMarkdownPath: res.memory.globalMarkdownPath,
        },
      );
    },
  );

  return server;
}

export async function runStdioServer(): Promise<void> {
  const server = createVisualHyperMcpServer();
  await server.connect(new StdioServerTransport());
}
