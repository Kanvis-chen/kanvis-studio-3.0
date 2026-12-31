// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License - https://opensource.org/licenses/MIT
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import {
  addArtifactLayer,
  DomainError,
  evaluateEditability,
  type Caption,
  type CaptionStyle,
  type EditabilityMode,
  type EditabilityReport,
  type EditableLayer,
  type VisualArtifact,
  type VisualHyperProject,
} from "@visualhyper/core";

import { ArtifactStore, type ResolvedArtifact } from "./artifact-store.js";
import { ProjectStore } from "./project-store.js";
import { syncArtifactRemotionDirtyState } from "./remotion-renderer.js";

export type DraftAspectPreset = "16:9" | "9:16" | "1:1" | "3:4" | "4:3";

const ASPECT_DIMENSIONS: Record<DraftAspectPreset, { width: number; height: number }> = {
  "16:9": { width: 1920, height: 1080 },
  "9:16": { width: 1080, height: 1920 },
  "1:1": { width: 1080, height: 1080 },
  "3:4": { width: 1080, height: 1440 },
  "4:3": { width: 1440, height: 1080 },
};

function buildEditableDraftInstructions(mode: "stdio" | "external"): string {
  const isStdio = mode === "stdio";
  const openStep = isStdio
    ? "Call kanvis_get_active_project (or kanvis_get_capabilities / create_visualhyper_project with projectDir omitted to auto-create inside defaultProjectsDir). Most tools accept an optional projectDir and automatically target the project currently open in Kanvis Studio desktop! When the user says '按画布批注改' or asks to handle canvas annotations/reviews, call kanvis_get_canvas_reviews first to inspect timecodes, pin coordinates, matched hit layers, and frame snapshot PNGs, apply edits, then call kanvis_reply_and_resolve_review so the desktop pins immediately turn blue (needs_review)."
    : "Call kanvis_list_projects and kanvis_get_capabilities first, then kanvis_get_artifact to read current project/edit revisions before writing.";
  const listAssets = isStdio ? "list_visualhyper_assets" : "kanvis_list_assets";
  const addLayers = isStdio ? "kanvis_batch_add_layers / add_kanvis_layer" : "kanvis_batch_add_layers / kanvis_add_layer";
  const editLayers = isStdio ? "apply_visualhyper_operations / kanvis_batch_edit_layers" : "kanvis_apply_operations / kanvis_batch_edit_layers";
  const inspectRemotion = isStdio ? "inspect_kanvis_remotion" : "kanvis_inspect_remotion";
  const importRemotion = isStdio ? "import_kanvis_remotion" : "kanvis_import_remotion";
  const renderRemotion = isStdio ? "render_kanvis_remotion_preview" : "kanvis_render_remotion_preview";
  const openPreview = isStdio ? "open_visualhyper_web_panel" : "kanvis_get_preview (with start=true)";
  const startRender = isStdio ? "start_kanvis_render" : "kanvis_start_render";

  return [
    "Operate Kanvis Studio to produce 100% editable multi-track video drafts. Never flatten a finished video into one opaque MP4 track, and never edit generated HyperFrames HTML directly.",
    `1) Project & Revisions: ${openStep} Always pass the latest baseRevision on write operations; on revision conflicts, reload and rebase instead of overwriting newer edits.`,
    `2) Ingest Assets First: Before referencing any new local file in a layer, call kanvis_ingest_asset with its local path and semantic role ('host_aroll', 'voice_master', 'broll', 'motion_card', 'bgm', 'sfx', 'brand_overlay', 'cover_3x4', 'cover_4x3', or 'other'). It deduplicates by sha256, probes metadata, and auto-transcodes qtrle .mov / oversized .wav proxies. Use ${listAssets} to discover existing assets; never invent raw file paths or pass Base64 media. Do not mount pre-baked card MP4/PNG files as editable motion unless allowBakedMedia=true is explicitly intended (e.g. real B-roll).`,
    `3) Catalog-First Motion & Layering: Before adding motion-component layers, call kanvis_list_motion_catalog to inspect available built-in MOTION_CATALOG items (including InkPress*) and imported component propsSchema; never invent unknown componentId values. Add layers with ${addLayers}, and sync editable captions inside safe margins (non-overlapping) via kanvis_set_captions (structured array or SRT). For opaque full/half-screen stage motion cards, set motionProps._trackRole='stage' so they stay behind overlay B-roll and camera PiP layers (motionProps._trackRole='cam').`,
    `4) Dry-Run & Harness Gate: Before committing large or structural edits (${addLayers}, ${editLayers}), run with dryRun=true to simulate in memory and inspect the four-layer Editability Harness report (schema, motion_intake, timeline_invariant, editability). Fix reported errors before persisting.`,
    `5) BYO-Remotion Requirements: Kanvis Studio does NOT bundle the Remotion runtime. Users must install @remotion/cli locally (or set KANVIS_REMOTION_BIN, and optionally KANVIS_BROWSER_BIN for a local Chromium binary) and comply with the Remotion license. Always run ${inspectRemotion} before ${importRemotion}. Templates must statically declare <Composition> (with defaultProps or Zod schema) or export the MOTION_COMPONENTS protocol (with flat propsSchema), and must NOT call setTimeout, setInterval, requestAnimationFrame, fetch, XMLHttpRequest, or WebSocket (which forces 'media'-only level). Hooks such as useState/useEffect/delayRender are allowed only in 'hosted' mode. To render a frame (mode='still') or clip (mode='video'; set transparent=true for VP9 WebM alpha), call ${renderRemotion} with confirmedExecute=true only after explicit user confirmation.`,
    `6) Preview, Render & Handoff: Call ${openPreview} to inspect the draft, ${startRender} to export (auto-runs Harness and Remotion pre-renders), and kanvis_stage_publish_bundle when preparing validated multi-platform distribution packages.`,
  ].join(" ");
}

export const MCP_EDITABLE_DRAFT_INSTRUCTIONS = buildEditableDraftInstructions("stdio");
export const MCP_EXTERNAL_MCP_INSTRUCTIONS = buildEditableDraftInstructions("external");

export type DesktopDraftSettings = {
  defaultProjectsDir: string;
  desktopStoreFile: string;
  recentProjectsCount: number;
  activeProjectDir?: string | undefined;
  execPath?: string | undefined;
};

function defaultElectronUserDataDir(): string {
  const home = os.homedir();
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    return path.join(appData, "kanvis-studio-desktop");
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "kanvis-studio-desktop");
  }
  const configHome = process.env.XDG_CONFIG_HOME || path.join(home, ".config");
  return path.join(configHome, "kanvis-studio-desktop");
}

function readJsonSafe(filePath: string): Record<string, unknown> | null {
  try {
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function resolveDesktopDraftSettings(): DesktopDraftSettings {
  const envDefaultDir = process.env.KANVIS_DEFAULT_PROJECTS_DIR?.trim();
  const envStoreFile = process.env.KANVIS_DESKTOP_STORE_FILE?.trim();
  const runtimeFile = path.join(os.homedir(), ".kanvis", "desktop-runtime.json");
  const runtimeInfo = readJsonSafe(runtimeFile);

  const userDataDir = typeof runtimeInfo?.userDataDir === "string" && runtimeInfo.userDataDir.trim()
    ? path.resolve(runtimeInfo.userDataDir.trim())
    : defaultElectronUserDataDir();

  const desktopStoreFile = envStoreFile ? path.resolve(envStoreFile) : path.join(userDataDir, "kanvis-desktop.json");
  const storeInfo = readJsonSafe(desktopStoreFile);

  const storeDefaultDir = typeof storeInfo?.defaultProjectsDir === "string" && storeInfo.defaultProjectsDir.trim()
    ? path.resolve(storeInfo.defaultProjectsDir.trim())
    : "";
  const runtimeDefaultDir = typeof runtimeInfo?.defaultProjectsDir === "string" && runtimeInfo.defaultProjectsDir.trim()
    ? path.resolve(runtimeInfo.defaultProjectsDir.trim())
    : "";
  const builtinFallback = path.join(os.homedir(), "Documents", "Kanvis剪辑工程");

  const defaultProjectsDir = envDefaultDir
    ? path.resolve(envDefaultDir)
    : (storeDefaultDir || runtimeDefaultDir || builtinFallback);

  const recents = Array.isArray(storeInfo?.recentProjects) ? storeInfo.recentProjects : [];
  const execPath = typeof runtimeInfo?.execPath === "string" && runtimeInfo.execPath.trim()
    ? runtimeInfo.execPath.trim()
    : undefined;
  const rawActive = (typeof runtimeInfo?.activeProjectDir === "string" && runtimeInfo.activeProjectDir.trim())
    || (typeof storeInfo?.projectDir === "string" && storeInfo.projectDir.trim())
    || "";
  const activeProjectDir = rawActive && existsSync(path.resolve(rawActive))
    ? path.resolve(rawActive)
    : undefined;

  return {
    defaultProjectsDir,
    desktopStoreFile,
    recentProjectsCount: recents.length,
    ...(activeProjectDir ? { activeProjectDir } : {}),
    ...(execPath ? { execPath } : {}),
  };
}

export function resolveActiveProjectDir(projectDir?: string): string {
  const explicit = typeof projectDir === "string" ? projectDir.trim() : "";
  if (explicit) return path.resolve(explicit);
  const { activeProjectDir } = resolveDesktopDraftSettings();
  if (activeProjectDir && existsSync(activeProjectDir)) {
    return activeProjectDir;
  }
  throw new DomainError(
    "NO_ACTIVE_PROJECT",
    "未检测到工作台当前打开的工程目录。请先在 Kanvis 剪辑工作台打开一个工程，或在调用 MCP 工具时显式传入 projectDir 参数。",
  );
}

export function registerProjectInDesktopRecents(projectDir: string): { registered: boolean; storeFile: string } {
  const resolved = path.resolve(projectDir);
  const { desktopStoreFile } = resolveDesktopDraftSettings();
  try {
    mkdirSync(path.dirname(desktopStoreFile), { recursive: true });
    const current = readJsonSafe(desktopStoreFile) ?? {};
    const prevRecent = Array.isArray(current.recentProjects)
      ? current.recentProjects.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
      : [];
    const norm = (p: string) => path.resolve(p).toLowerCase();
    const nextRecent = [resolved, ...prevRecent.filter((p) => norm(p) !== norm(resolved))].slice(0, 10);
    const next = {
      ...current,
      projectDir: resolved,
      recentProjects: nextRecent,
    };
    const temp = `${desktopStoreFile}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    renameSync(temp, desktopStoreFile);
    return { registered: true, storeFile: desktopStoreFile };
  } catch {
    return { registered: false, storeFile: desktopStoreFile };
  }
}

function sanitizeDraftFolderName(rawTitle: string): string {
  const clean = rawTitle
    .trim()
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, "_")
    .replace(/\s+/g, "_")
    .slice(0, 48);
  const now = new Date();
  const stamp = [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0"),
    "_",
    String(now.getHours()).padStart(2, "0"),
    String(now.getMinutes()).padStart(2, "0"),
    String(now.getSeconds()).padStart(2, "0"),
  ].join("");
  return clean ? `${stamp}_${clean}` : `AI草稿_${stamp}_${randomUUID().slice(0, 4)}`;
}

export async function initializeEditableDraftProject(input: {
  projectDir?: string | undefined;
  title?: string | undefined;
  aspect?: DraftAspectPreset | undefined;
  fps?: number | undefined;
  durationSec?: number | undefined;
  blank?: boolean | undefined;
  overwrite?: boolean | undefined;
  registerInRecents?: boolean | undefined;
}): Promise<{
  projectDir: string;
  projectFile: string;
  artifactFile: string;
  project: VisualHyperProject;
  artifact: VisualArtifact;
  registeredInRecents: boolean;
}> {
  const settings = resolveDesktopDraftSettings();
  const targetDir = input.projectDir?.trim()
    ? path.resolve(input.projectDir.trim())
    : path.join(settings.defaultProjectsDir, sanitizeDraftFolderName(input.title ?? "AI可编辑草稿"));

  await mkdir(targetDir, { recursive: true });
  const store = await ProjectStore.open(targetDir);
  const aspect: DraftAspectPreset = input.aspect ?? "9:16";
  const dim = ASPECT_DIMENSIONS[aspect];
  const fps = Math.max(15, Math.min(120, Math.round(input.fps ?? 30)));
  const durationSec = Math.max(3, Math.min(3600, Number(input.durationSec ?? 30)));
  const durationMs = Math.round(durationSec * 1000);
  const durationFrames = Math.max(30, Math.round(durationSec * fps));
  const blank = input.blank !== false;

  const projectExisted = await store.exists();
  let project = await store.create({
    ...(input.title ? { title: input.title } : {}),
    overwrite: Boolean(input.overwrite),
    blank,
    width: dim.width,
    height: dim.height,
    fps,
    durationMs,
  });

  // If reusing an existing project with overwrite=false, keep its data; otherwise ensure clean artifact exists
  const artifactStore = new ArtifactStore(store.projectDir);
  let resolvedArtifact = await artifactStore.load();
  if (!resolvedArtifact || input.overwrite || (!projectExisted && blank)) {
    const initialArtifact: VisualArtifact = {
      schemaVersion: "1",
      artifactId: `artifact-${project.projectId}`,
      workflowId: "kanvis-desktop-studio",
      mode: "avatar",
      engine: "hyperframes",
      projectDir: ".",
      compositionId: "main",
      sourceRevision: project.revision,
      editRevision: 1,
      status: "preview-ready",
      capabilities: {
        preview: true,
        render: true,
        editableParameters: [],
      },
      canvas: {
        width: project.settings.width,
        height: project.settings.height,
        fps: project.settings.fps,
        durationFrames: Math.max(durationFrames, Math.round((project.settings.durationMs / 1000) * project.settings.fps)),
      },
      editableLayers: [],
      outputs: [],
      history: [],
      redoStack: [],
      updatedAt: new Date().toISOString(),
    };
    resolvedArtifact = await artifactStore.write(initialArtifact);
    await artifactStore.synchronizeGeneratedOverlay(project).catch(() => false);
  }

  // Reload project in case anything normalized
  project = await store.load();
  const reg = input.registerInRecents !== false
    ? registerProjectInDesktopRecents(store.projectDir)
    : { registered: false, storeFile: "" };

  return {
    projectDir: store.projectDir,
    projectFile: store.projectFile,
    artifactFile: resolvedArtifact.artifactFile,
    project,
    artifact: resolvedArtifact.artifact,
    registeredInRecents: reg.registered,
  };
}

function parseSrtTimestampMs(raw: string): number {
  const m = String(raw || "").trim().match(/^(\d+):(\d+):(\d+)[,.](\d{1,3})$/);
  if (!m) return 0;
  return Number(m[1]) * 3_600_000 + Number(m[2]) * 60_000 + Number(m[3]) * 1_000 + Number(m[4]!.padEnd(3, "0"));
}

export function parseSrtCaptions(srtText: string, sceneId = "scene-01"): Caption[] {
  const blocks = String(srtText || "")
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .trim()
    .split(/\n{2,}/);
  const out: Caption[] = [];
  blocks.forEach((block, idx) => {
    const lines = block.split("\n").map((l) => l.trim()).filter(Boolean);
    const timeIdx = lines.findIndex((l) => l.includes("-->"));
    if (timeIdx < 0) return;
    const [startRaw, endRaw] = lines[timeIdx]!.split("-->");
    const startMs = Math.max(0, parseSrtTimestampMs(startRaw ?? ""));
    const endMs = Math.max(startMs + 150, parseSrtTimestampMs(endRaw ?? ""));
    const text = lines.slice(timeIdx + 1).join("\n").trim();
    if (!text) return;
    out.push({
      id: `cap-${idx + 1}-${randomUUID().slice(0, 6)}`,
      sceneId,
      startMs,
      endMs,
      text,
    });
  });
  return out;
}

export type CaptionDraftItem = {
  id?: string | undefined;
  sceneId?: string | undefined;
  startMs: number;
  endMs: number;
  text: string;
  style?: CaptionStyle | undefined;
};

export async function setProjectCaptionsAndTrack(input: {
  projectStore: ProjectStore;
  artifactStore: ArtifactStore;
  captions?: CaptionDraftItem[] | undefined;
  srt?: string | undefined;
  replace?: boolean | undefined;
  syncCaptionLayer?: boolean | undefined;
}): Promise<{
  project: VisualHyperProject;
  artifact: ResolvedArtifact;
  captionCount: number;
  editabilityReport: EditabilityReport;
}> {
  const currentProject = await input.projectStore.load();
  const defaultSceneId = currentProject.scenes[0]?.id ?? "scene-01";
  const incoming: Caption[] = [];

  if (input.srt && input.srt.trim()) {
    incoming.push(...parseSrtCaptions(input.srt, defaultSceneId));
  }
  if (input.captions?.length) {
    input.captions.forEach((c, idx) => {
      const text = c.text.trim();
      if (!text) return;
      const startMs = Math.max(0, Math.round(c.startMs));
      const endMs = Math.max(startMs + 100, Math.round(c.endMs));
      incoming.push({
        id: c.id?.trim() || `cap-${idx + 1}-${randomUUID().slice(0, 6)}`,
        sceneId: c.sceneId?.trim() || defaultSceneId,
        startMs,
        endMs,
        text,
        ...(c.style ? { style: c.style } : {}),
      });
    });
  }

  const sortedIncoming = incoming.sort((a, b) => a.startMs - b.startMs);
  // Prevent accidental overlapping captions by clamping prev.endMs <= next.startMs when tiny overlaps occur
  const normalized: Caption[] = sortedIncoming.map((item) => ({ ...item }));
  for (let i = 1; i < normalized.length; i += 1) {
    const prev = normalized[i - 1]!;
    const curr = normalized[i]!;
    if (curr.startMs < prev.endMs) {
      prev.endMs = Math.max(prev.startMs + 80, curr.startMs);
      if (curr.startMs < prev.endMs) {
        curr.startMs = prev.endMs;
        curr.endMs = Math.max(curr.startMs + 100, curr.endMs);
      }
    }
  }

  const nextCaptions = input.replace === false
    ? [...currentProject.captions, ...normalized].sort((a, b) => a.startMs - b.startMs)
    : normalized;

  const maxCaptionMs = nextCaptions.reduce((m, c) => Math.max(m, c.endMs), 0);
  const updatedProject = await input.projectStore.setCaptions({
    captions: nextCaptions,
    minDurationMs: maxCaptionMs > 0 ? maxCaptionMs : undefined,
  });

  let resolved = await input.artifactStore.load();
  if (!resolved) {
    throw new DomainError("ARTIFACT_NOT_FOUND", "当前工程尚未初始化时间轴 artifact，请先调用 create_visualhyper_project。");
  }

  const fps = Math.max(1, resolved.artifact.canvas?.fps ?? updatedProject.settings.fps ?? 30);
  const cw = resolved.artifact.canvas?.width ?? updatedProject.settings.width ?? 1080;
  const ch = resolved.artifact.canvas?.height ?? updatedProject.settings.height ?? 1920;
  const neededFrames = Math.max(
    resolved.artifact.canvas?.durationFrames ?? 300,
    Math.ceil((maxCaptionMs / 1000) * fps) + 15,
  );

  if (input.syncCaptionLayer !== false) {
    const safeX = Math.round(cw * 0.08);
    const safeW = Math.round(cw * 0.84);
    const safeH = Math.max(100, Math.round(ch * 0.09));
    const safeY = Math.max(0, Math.min(ch - safeH, Math.round(ch * 0.78)));

    const captionLayers: EditableLayer[] = nextCaptions.map((cap, idx) => {
      const startFrame = Math.max(0, Math.round((cap.startMs / 1000) * fps));
      const endFrame = Math.max(startFrame + 2, Math.round((cap.endMs / 1000) * fps));
      return {
        id: `layer-cap-${cap.id.replace(/[^a-zA-Z0-9._-]/g, "") || idx}`,
        name: `字幕 · ${cap.text.slice(0, 14)}`,
        kind: "caption",
        text: cap.text,
        startFrame,
        durationFrames: endFrame - startFrame,
        x: safeX,
        y: safeY,
        width: safeW,
        height: safeH,
        rotation: 0,
        opacity: 1,
        visible: true,
        locked: false,
        deleted: false,
        allowedEdits: ["startFrame", "durationFrames", "x", "y", "width", "height", "opacity", "visible", "locked", "text", "textStyle"],
      };
    });

    resolved = await input.artifactStore.update((art) => {
      const keptLayers = input.replace === false
        ? art.editableLayers
        : art.editableLayers.filter((l) => l.kind !== "caption");
      return {
        ...art,
        canvas: {
          width: cw,
          height: ch,
          fps,
          durationFrames: neededFrames,
        },
        editableLayers: [...keptLayers, ...captionLayers],
        editRevision: art.editRevision + 1,
        updatedAt: new Date().toISOString(),
      };
    });
    await input.artifactStore.synchronizeGeneratedOverlay(updatedProject).catch(() => false);
  }

  const editabilityReport = evaluateEditability(updatedProject, resolved.artifact, { mode: "warn" });
  return {
    project: updatedProject,
    artifact: resolved,
    captionCount: nextCaptions.length,
    editabilityReport,
  };
}

export async function batchAddArtifactLayers(input: {
  projectStore: ProjectStore;
  artifactStore: ArtifactStore;
  baseRevision: number;
  layers: Array<Parameters<typeof addArtifactLayer>[0]["layer"]>;
  dryRun?: boolean | undefined;
  harnessMode?: EditabilityMode | undefined;
  autoExtendCanvas?: boolean | undefined;
}): Promise<{
  dryRun: boolean;
  currentEditRevision: number;
  projectedEditRevision: number;
  addedLayerIds: string[];
  artifact?: ResolvedArtifact | undefined;
  editabilityReport: EditabilityReport;
}> {
  const current = await input.artifactStore.load();
  if (!current) {
    throw new DomainError("ARTIFACT_NOT_FOUND", "当前工程尚未初始化时间轴 artifact，请先调用 create_visualhyper_project。");
  }
  const project = await input.projectStore.load();
  const mode: EditabilityMode = input.harnessMode ?? "warn";

  // Simulate sequentially in memory first (for both dryRun and strict pre-validation)
  let sim: VisualArtifact = current.artifact;
  if (input.autoExtendCanvas !== false && sim.canvas) {
    const maxEndFrame = input.layers.reduce((m, l) => Math.max(m, l.startFrame + l.durationFrames), sim.canvas.durationFrames);
    if (maxEndFrame > sim.canvas.durationFrames) {
      sim = {
        ...sim,
        canvas: { ...sim.canvas, durationFrames: maxEndFrame },
      };
    }
  }
  let simRev = input.baseRevision;
  for (const layer of input.layers) {
    sim = syncArtifactRemotionDirtyState(addArtifactLayer({ artifact: sim, baseRevision: simRev, layer }));
    simRev = sim.editRevision;
  }

  const editabilityReport = evaluateEditability(project, sim, { mode });
  const addedLayerIds = input.layers.map((l) => l.id);

  if (input.dryRun) {
    return {
      dryRun: true,
      currentEditRevision: current.artifact.editRevision,
      projectedEditRevision: sim.editRevision,
      addedLayerIds,
      editabilityReport,
    };
  }

  if (mode === "strict" && !editabilityReport.passed) {
    const firstErr = editabilityReport.issues.find((i) => i.severity === "error");
    throw new DomainError(
      firstErr?.code ?? "HARNESS_STRICT_BLOCKED",
      firstErr?.message ?? "批量添加图层未通过四层可编辑性 Harness 严格校验。",
    );
  }

  // Persist atomically: extend canvas if needed, then add all layers
  let latest = current;
  let rev = input.baseRevision;
  if (input.autoExtendCanvas !== false && latest.artifact.canvas) {
    const maxEndFrame = input.layers.reduce((m, l) => Math.max(m, l.startFrame + l.durationFrames), latest.artifact.canvas.durationFrames);
    if (maxEndFrame > latest.artifact.canvas.durationFrames) {
      const fps = Math.max(1, latest.artifact.canvas.fps);
      latest = await input.artifactStore.update((art) => ({
        ...art,
        canvas: art.canvas ? { ...art.canvas, durationFrames: maxEndFrame } : art.canvas,
        updatedAt: new Date().toISOString(),
      }));
      await input.projectStore.updateCanvasSettings({ durationMs: Math.round((maxEndFrame / fps) * 1000) }).catch(() => undefined);
    }
  }

  for (const layer of input.layers) {
    latest = await input.artifactStore.addLayer({ baseRevision: rev, layer });
    rev = latest.artifact.editRevision;
  }
  await input.artifactStore.synchronizeGeneratedOverlay(await input.projectStore.load()).catch(() => false);

  return {
    dryRun: false,
    currentEditRevision: current.artifact.editRevision,
    projectedEditRevision: latest.artifact.editRevision,
    addedLayerIds,
    artifact: latest,
    editabilityReport: evaluateEditability(await input.projectStore.load(), latest.artifact, { mode }),
  };
}
