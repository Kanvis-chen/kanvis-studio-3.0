import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, watch, type FSWatcher } from "node:fs";
import { cp, mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

import {
  DomainError,
  MARKER_COLORS,
  REVIEW_STATUSES,
  RevisionConflictError,
  applyOperationsInputSchema,
  artifactBatchOperationSchema,
  buildWorkflowPrompt,
  cutRangeSchema,
  cutSuggestionSchema,
  editableLayerPatchSchema,
  exportArtifactToFcpxml,
  exportArtifactToOpenFilmHtml,
} from "@visualhyper/core";
import { ffmpegExecutable, ffprobeExecutable, npxArguments, npxExecutable, runCommand } from "@visualhyper/hyperframes-adapter";
import { z } from "zod";

import {
  cancelAsrModelDownload,
  deleteManagedAsrModel,
  getAsrStatus,
  loadAsrConfig,
  onAsrDownloadEvent,
  onAsrTranscribeEvent,
  saveAsrConfig,
  startAsrModelDownload,
  transcribeLayerWithLocalAsr,
} from "./asr-service.js";
import { ArtifactStore } from "./artifact-store.js";
import { ArtifactWatcher } from "./artifact-watcher.js";
import { CollabBridge } from "./collab-bridge.js";
import { EXTERNAL_MCP_PATH, handleExternalMcpRequest } from "./external-mcp.js";
import { exportTimelineAudio, exportTimelineCaptions, getExportDiskInfo, type ExportedMediaFile } from "./media-export.js";
import {
  cancelVoiceIsolateInstall,
  getVoiceIsolateStatus,
  onVoiceIsolateInstallEvent,
  saveVoiceIsolateConfig,
  scanVoiceIsolateDir,
  startVoiceIsolateInstall,
} from "./voice-isolate-service.js";
import { MarkerStore } from "./marker-store.js";
import {
  buildAgentReviewDispatchPrompt,
  captureReviewFrameSnapshot,
  findHitLayersAtReview,
  formatReviewTimecode,
  ReviewStore,
} from "./review-store.js";
import { CutSuggestionStore } from "./cut-suggestion-store.js";
import { detectCutSuggestions } from "./silence-detector.js";
import {
  deleteStyleMemoryRule,
  formatStyleMemoryForPrompt,
  loadStyleMemory,
  saveStyleRuleFromReviewThread,
  setStyleMemoryEnabled,
  styleMemoryCategorySchema,
  styleMemoryScopeSchema,
  updateStyleMemoryRule,
  upsertStyleMemoryRule,
} from "./style-memory.js";
import { assertPathInside, canonicalProjectDir } from "./paths.js";
import { ProjectStore } from "./project-store.js";
import { PreviewManager } from "./preview-manager.js";
import { RenderJobManager } from "./render-job-manager.js";
import { inspectRemotionProject } from "./remotion-intake.js";
import {
  extractRemotionPropsWithAI,
  importRemotionCompositionToProject,
  importRemotionNativeToProject,
  renderRemotionPreview,
  resolveLocalRemotionBin,
} from "./remotion-renderer.js";
import { activateAIRelayProfile, deleteAIRelayProfile, fetchRelayModels, getPublicAIRelayConfig, runAIChatEdit, saveAIRelayConfig, testRelayConnection } from "./ai-relay.js";
import {
  applyDropoffQuickFix,
  applyViralDnaToProject,
  detectClapNgCuts,
  detectDualModalCuts,
  executeOmniDirectorCommand,
  executeReviewsWithOmniAI,
  extractAudioFromLayer,
  extractViralDnaFromVideo,
  generateHighlightMotionCard,
  generateMultiPlatformPublishCopy,
  generateOmniPublishPack,
  getOmniWorkspaceSnapshot,
  ingestMultiTrackRecording,
  resolvePrimaryMediaPath,
  rollbackOmniTransaction,
  runAutoEditRecipe,
  runCaptionAiEnhance,
  runStudioAudioPurify,
  simulateAudienceDropoff,
  switchCanvasAspect,
  type OmniServices,
} from "./omni-director.js";
import {
  aiEditDualCovers,
  discoverProjectCovers,
  generateDualCovers,
  saveManualCover,
  sendPackageToMatrix,
  type CoverRatio,
} from "./cover-handoff.js";
import { planCaptionsWithModel } from "./semantic-ai.js";
import { getShowcaseExportJob, startShowcaseExport } from "./showcase-exporter.js";
import { clearRuntime, probeRuntime, readRuntime, writeRuntime, type PanelRuntime } from "./runtime.js";
import { WorkflowRegistry } from "./workflow-registry.js";

const DEFAULT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024 * 1024; // 50 GB

export function resolveMaxUploadBytes(): number {
  const raw = process.env.KANVIS_MAX_UPLOAD_BYTES;
  if (raw === undefined || raw.trim() === "") return DEFAULT_MAX_UPLOAD_BYTES;
  const parsed = Number(raw);
  if (parsed === 0) return Number.POSITIVE_INFINITY;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_UPLOAD_BYTES;
}

function formatUploadLimitLabel(bytes: number): string {
  if (!Number.isFinite(bytes)) return "无限制";
  if (bytes >= 1024 ** 3) return `${Number((bytes / (1024 ** 3)).toFixed(1))} GB`;
  if (bytes >= 1024 ** 2) return `${Number((bytes / (1024 ** 2)).toFixed(1))} MB`;
  return `${bytes} bytes`;
}

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const defaultUiDir = [
  path.resolve(moduleDir, "../../ui/dist"),
  path.resolve(moduleDir, "../packages/ui/dist"),
].find((candidate) => existsSync(path.join(candidate, "index.html")))
  ?? path.resolve(moduleDir, "../../ui/dist");
const contentTypes: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

async function streamFileWithRange(request: IncomingMessage, response: ServerResponse, filePath: string, mime: string, cacheControl = "private, max-age=3600", allowCors = false): Promise<void> {
  const info = await stat(filePath);
  if (!info.isFile()) throw new DomainError("ASSET_NOT_FOUND", "Media file was not found.");
  const isHead = request.method === "HEAD";
  const corsHeaders: Record<string, string> = allowCors
    ? { "access-control-allow-origin": "*", "cross-origin-resource-policy": "cross-origin" }
    : {};
  const range = request.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) throw new DomainError("INVALID_RANGE", "Invalid media byte range.");
    const start = match[1] ? Number(match[1]) : 0;
    const MAX_OPEN_RANGE_CHUNK = 8 * 1024 * 1024;
    const end = match[2]
      ? Math.min(Number(match[2]), info.size - 1)
      : Math.min(start + MAX_OPEN_RANGE_CHUNK - 1, info.size - 1);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= info.size) {
      response.writeHead(416, { "content-range": `bytes */${info.size}`, ...corsHeaders });
      response.end();
      return;
    }
    response.writeHead(206, {
      "content-type": mime,
      "content-range": `bytes ${start}-${end}/${info.size}`,
      "content-length": end - start + 1,
      "accept-ranges": "bytes",
      "cache-control": cacheControl,
      "x-content-type-options": "nosniff",
      ...corsHeaders,
    });
    if (isHead) {
      response.end();
      return;
    }
    const stream = createReadStream(filePath, { start, end });
    response.on("close", () => stream.destroy());
    stream.on("error", () => { if (!response.writableEnded) response.end(); });
    stream.pipe(response);
    return;
  }
  response.writeHead(200, {
    "content-type": mime,
    "content-length": info.size,
    "accept-ranges": "bytes",
    "cache-control": cacheControl,
    "x-content-type-options": "nosniff",
    ...corsHeaders,
  });
  if (isHead) {
    response.end();
    return;
  }
  const stream = createReadStream(filePath);
  response.on("close", () => stream.destroy());
  stream.on("error", () => { if (!response.writableEnded) response.end(); });
  stream.pipe(response);
}

async function serveArtifactOutput(request: IncomingMessage, response: ServerResponse, artifacts: ArtifactStore, index: number): Promise<void> {
  const resolved = await artifacts.load();
  const output = resolved?.outputs[index];
  if (!output) throw new DomainError("OUTPUT_NOT_FOUND", `Artifact output does not exist at index ${index}.`);
  const mime = output.mimeType ?? contentTypes[path.extname(output.absolutePath).toLowerCase()] ?? "application/octet-stream";
  await streamFileWithRange(request, response, output.absolutePath, mime, "private, max-age=60");
}

export type PanelHandle = {
  runtime: PanelRuntime;
  reused: boolean;
  close: () => Promise<void>;
};

const localPanels = new Map<string, PanelHandle>();

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
  });
  response.end(JSON.stringify(body));
}

async function readJson(request: IncomingMessage, maxBytes = 2 * 1024 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    total += buffer.length;
    if (total > maxBytes) throw new DomainError("REQUEST_TOO_LARGE", `Request exceeds ${maxBytes} bytes.`);
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function requireLocalWrite(request: IncomingMessage, origin: string): void {
  const requestOrigin = request.headers.origin;
  if (requestOrigin && requestOrigin !== origin) throw new DomainError("INVALID_ORIGIN", "Cross-origin write request rejected.");
  const fetchSite = String(request.headers["sec-fetch-site"] ?? "").toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    throw new DomainError("INVALID_FETCH_SITE", "Cross-site write request rejected.");
  }
}

function requireJsonWrite(request: IncomingMessage, origin: string): void {
  requireLocalWrite(request, origin);
  const contentType = String(request.headers["content-type"] ?? "");
  if (!contentType.toLowerCase().startsWith("application/json")) {
    throw new DomainError("UNSUPPORTED_MEDIA_TYPE", "Write requests require application/json.");
  }
}

async function serveStatic(response: ServerResponse, uiDir: string, pathname: string, mediaOrigin = ""): Promise<void> {
  const requested = pathname === "/" ? "index.html" : pathname.slice(1);
  let candidate: string;
  try {
    candidate = assertPathInside(uiDir, path.join(uiDir, requested));
  } catch {
    sendJson(response, 403, { error: "Forbidden" });
    return;
  }
  let info = await stat(candidate).catch(() => null);
  if (!info?.isFile() && !path.extname(requested)) {
    candidate = path.join(uiDir, "index.html");
    info = await stat(candidate).catch(() => null);
  }
  if (!info?.isFile()) {
    sendJson(response, 503, { error: "Kanvis Studio UI has not been built. Run pnpm build." });
    return;
  }
  const isHtml = candidate.endsWith("index.html");
  response.writeHead(200, {
    "content-type": contentTypes[path.extname(candidate).toLowerCase()] ?? "application/octet-stream",
    "cache-control": isHtml ? "no-cache" : "public, max-age=31536000, immutable",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' http://127.0.0.1:*; img-src 'self' http://127.0.0.1:* data: blob:; media-src 'self' http://127.0.0.1:* blob:; font-src 'self' data:; frame-src http://127.0.0.1:* https://kanvis-chen.github.io; object-src 'none'; base-uri 'none'; frame-ancestors 'self'",
  });
  if (isHtml && mediaOrigin) {
    const rawHtml = await readFile(candidate, "utf8");
    const metaTag = `<meta name="kanvis-media-origin" content="${mediaOrigin}" />`;
    const injected = rawHtml.includes("</head>")
      ? rawHtml.replace("</head>", `  ${metaTag}\n  </head>`)
      : `${metaTag}\n${rawHtml}`;
    response.end(injected);
    return;
  }
  createReadStream(candidate).pipe(response);
}

export async function startPanelServer(options: { projectDir: string; port?: number; uiDir?: string }): Promise<PanelHandle> {
  const projectDir = await canonicalProjectDir(options.projectDir);
  const store = await ProjectStore.open(projectDir);
  if (!await store.exists()) await store.create();
  const workflows = new WorkflowRegistry(projectDir);
  const artifacts = new ArtifactStore(projectDir);
  const markerStore = new MarkerStore(projectDir);
  const reviewStore = new ReviewStore(projectDir);
  const cutSuggestionStore = new CutSuggestionStore(projectDir);
  const instanceId = randomUUID();
  const uiDir = options.uiDir ?? defaultUiDir;
  const thumbInFlight = new Map<string, Promise<string | null>>();
  const eventClients = new Set<ServerResponse>();
  const broadcastSse = (eventName: string, payload: unknown) => {
    const wire = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of eventClients) {
      try {
        client.write(wire);
      } catch {
        eventClients.delete(client);
      }
    }
  };
  const renderJobs = new RenderJobManager({
    projectStore: store,
    artifactStore: artifacts,
    onJobUpdated: (job) => {
      broadcastSse("project", { jobId: job.id, status: job.status, progress: job.progress });
    },
    onArtifactUpdated: (artifact) => {
      broadcastSse("artifact", {
        artifactId: artifact.artifactId,
        sourceRevision: artifact.sourceRevision,
        editRevision: artifact.editRevision,
        status: artifact.status,
      });
    },
  });
  const previews = new PreviewManager();
  await renderJobs.recover();

  type LayerSnap = {
    id: string;
    name: string;
    kind: string;
    deleted: boolean;
    visible: boolean;
    startFrame: number;
    durationFrames: number;
    x: number;
    y: number;
    width: number;
    height: number;
    assetId?: string;
    text?: string;
  };
  const uiOwnedRevisions = new Set<number>();
  let activeAiAgent = "";
  let lastDiffedRevision = -1;
  let lastDiffedLayers = new Map<string, LayerSnap>();

  const toLayerSnapMap = (art: { editableLayers: Array<Record<string, unknown>> }): Map<string, LayerSnap> => {
    const map = new Map<string, LayerSnap>();
    for (const raw of art.editableLayers) {
      const id = String(raw.id ?? "");
      if (!id) continue;
      map.set(id, {
        id,
        name: String(raw.name ?? id),
        kind: String(raw.kind ?? "video"),
        deleted: Boolean(raw.deleted),
        visible: Boolean(raw.visible ?? true),
        startFrame: Number(raw.startFrame ?? 0),
        durationFrames: Number(raw.durationFrames ?? 0),
        x: Number(raw.x ?? 0),
        y: Number(raw.y ?? 0),
        width: Number(raw.width ?? 0),
        height: Number(raw.height ?? 0),
        ...(typeof raw.assetId === "string" ? { assetId: raw.assetId } : {}),
        ...(typeof raw.text === "string" ? { text: raw.text } : {}),
      });
    }
    return map;
  };

  const syncUiOwnedArtifact = (art?: { editRevision: number; editableLayers: Array<Record<string, unknown>> } | null) => {
    if (!art) return;
    uiOwnedRevisions.add(art.editRevision);
    if (uiOwnedRevisions.size > 60) {
      const oldest = uiOwnedRevisions.values().next().value;
      if (typeof oldest === "number") uiOwnedRevisions.delete(oldest);
    }
    if (art.editRevision >= lastDiffedRevision) {
      lastDiffedRevision = art.editRevision;
      lastDiffedLayers = toLayerSnapMap(art);
    }
  };

  const roleMetaForLayer = (snap: LayerSnap): { role: string; color: string; trackId: string } => {
    if (snap.kind === "caption") return { role: "字幕师", color: "#FACC15", trackId: "subtitles" };
    if (snap.kind === "audio") return { role: "混音师", color: "#4ADE80", trackId: "audio-mic" };
    if (snap.kind === "motion-component" || snap.kind === "motion-graphic") return { role: "动效师", color: "#A78BFA", trackId: "zoom-focus" };
    if (/^layer-(overlay|pip|cam)-/i.test(snap.id) || snap.kind === "image") return { role: "画中画", color: "#22D3EE", trackId: "overlay-pip-1" };
    return { role: "主轨剪辑", color: "#38BDF8", trackId: "main-video" };
  };

  const emitArtifactDiffTraces = (
    art: { editRevision: number; editableLayers: Array<Record<string, unknown>> },
    agentLabel: string,
  ) => {
    if (lastDiffedRevision < 0) {
      lastDiffedRevision = art.editRevision;
      lastDiffedLayers = toLayerSnapMap(art);
      return;
    }
    if (art.editRevision <= lastDiffedRevision) return;
    const nextMap = toLayerSnapMap(art);
    if (uiOwnedRevisions.has(art.editRevision)) {
      lastDiffedRevision = art.editRevision;
      lastDiffedLayers = nextMap;
      return;
    }

    const diffs: Array<{ action: "add" | "update" | "delete"; snap: LayerSnap }> = [];
    for (const [id, next] of nextMap.entries()) {
      const prev = lastDiffedLayers.get(id);
      if (!prev || (prev.deleted && !next.deleted)) {
        if (!next.deleted) diffs.push({ action: "add", snap: next });
        continue;
      }
      if (!prev.deleted && next.deleted) {
        diffs.push({ action: "delete", snap: prev });
        continue;
      }
      if (
        prev.startFrame !== next.startFrame
        || prev.durationFrames !== next.durationFrames
        || prev.x !== next.x
        || prev.y !== next.y
        || prev.width !== next.width
        || prev.height !== next.height
        || prev.visible !== next.visible
        || prev.text !== next.text
      ) {
        diffs.push({ action: "update", snap: next });
      }
    }

    lastDiffedRevision = art.editRevision;
    lastDiffedLayers = nextMap;

    const batch = diffs.slice(0, 14);
    batch.forEach(({ action, snap }, idx) => {
      const meta = roleMetaForLayer(snap);
      const verb = action === "add" ? "编排" : action === "delete" ? "删除" : "精调";
      broadcastSse("ai-trace", {
        id: `tr-${Date.now().toString(36)}-${idx}`,
        at: new Date().toISOString(),
        code: `layer.${action}`,
        action,
        agent: agentLabel,
        tag: meta.role,
        color: meta.color,
        layerId: snap.id,
        trackId: meta.trackId,
        startFrame: snap.startFrame,
        durationFrames: snap.durationFrames,
        label: snap.name,
        log: `${verb}「${snap.name.slice(0, 26)}」`,
        opIndex: idx,
        totalOps: batch.length,
        progress: Math.round(((idx + 1) / Math.max(1, batch.length)) * 100),
      });
    });
  };

  const withAiSession = async <T>(agent: string, label: string, fn: () => Promise<T>): Promise<T> => {
    const prevAgent = activeAiAgent;
    activeAiAgent = agent;
    broadcastSse("ai-trace", {
      id: `tr-s-${Date.now().toString(36)}`,
      at: new Date().toISOString(),
      code: "session.start",
      action: "session",
      agent,
      tag: agent,
      color: "#38BDF8",
      log: label,
    });
    try {
      const result = await fn();
      const latest = await artifacts.load().catch(() => null);
      if (latest?.artifact) {
        broadcastSse("artifact", {
          artifactId: latest.artifact.artifactId,
          sourceRevision: latest.artifact.sourceRevision,
          editRevision: latest.artifact.editRevision,
          status: latest.artifact.status,
        });
        emitArtifactDiffTraces(latest.artifact as unknown as { editRevision: number; editableLayers: Array<Record<string, unknown>> }, agent);
      }
      return result;
    } finally {
      activeAiAgent = prevAgent;
      broadcastSse("ai-trace", {
        id: `tr-e-${Date.now().toString(36)}`,
        at: new Date().toISOString(),
        code: "session.end",
        action: "session",
        agent,
        tag: agent,
        color: "#38BDF8",
        log: "编排完成",
      });
    }
  };

  const unsubAsrDownload = onAsrDownloadEvent((state) => {
    broadcastSse("asr-download", state);
  });
  const unsubAsrTranscribe = onAsrTranscribeEvent((state) => {
    broadcastSse("asr-transcribe", state);
  });
  const unsubVoiceIsolate = onVoiceIsolateInstallEvent((state) => {
    broadcastSse("voice-isolate-install", state);
  });

  const artifactWatcher = new ArtifactWatcher({
    store: artifacts,
    onUpdate: (artifact) => {
      broadcastSse("artifact", {
        artifactId: artifact.artifact.artifactId,
        sourceRevision: artifact.artifact.sourceRevision,
        editRevision: artifact.artifact.editRevision,
        status: artifact.artifact.status,
      });
      emitArtifactDiffTraces(
        artifact.artifact as unknown as { editRevision: number; editableLayers: Array<Record<string, unknown>> },
        activeAiAgent || "外部 MCP Agent",
      );
      if (collabBridge.hasCollabDir()) {
        void collabBridge.refreshState().catch(() => undefined);
      }
    },
    onError: (error) => {
      broadcastSse("artifact-error", { message: error.message });
    },
  });
  const collabBridge = new CollabBridge({
    projectDir,
    projectStore: store,
    artifactStore: artifacts,
    renderJobManager: renderJobs,
    withAiSession,
    onProjectUpdated: (revision) => {
      broadcastSse("project", { revision });
    },
    onCopilotEvent: (payload) => {
      broadcastSse("copilot-sync", payload);
    },
    onError: (error) => {
      broadcastSse("artifact-error", { message: `本地协作指令错误：${error.message}` });
    },
  });
  let baseUrl = "";
  let mediaOrigin = "";
  let traceWriteQueue: Promise<unknown> = Promise.resolve();

  // 独立本地媒体流端口：与主面板 API / SSE 彻底隔离 HTTP/1.1 6-连接池，防止多轨视频+音频切镜饿死
  const mediaServer = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://visualhyper.local");
      if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/api/assets/file") {
        const assetId = url.searchParams.get("id") ?? "";
        const project = await store.load();
        const asset = project.assets.find((item) => item.id === assetId);
        if (!asset) {
          response.writeHead(404, { "access-control-allow-origin": "*" });
          response.end("Asset not found");
          return;
        }
        const assetFile = assertPathInside(projectDir, path.join(projectDir, asset.relativePath));
        const mime = asset.mimeType || contentTypes[path.extname(assetFile).toLowerCase()] || "application/octet-stream";
        await streamFileWithRange(request, response, assetFile, mime, "private, max-age=3600", true);
        return;
      }
      response.writeHead(404, { "access-control-allow-origin": "*" });
      response.end("Not found");
    } catch {
      if (!response.headersSent) response.writeHead(500, { "access-control-allow-origin": "*" });
      if (!response.writableEnded) response.end();
    }
  });

  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? "/", "http://visualhyper.local");
      if (url.pathname === EXTERNAL_MCP_PATH) {
        const mcpAgent = String(request.headers["x-kanvis-agent"] || "外部 MCP Agent").slice(0, 48);
        const isPost = request.method === "POST";
        if (isPost) {
          await withAiSession(mcpAgent, "正在通过 MCP 操控时间轴…", async () => {
            await handleExternalMcpRequest(request, response, {
              projectStore: store,
              artifactStore: artifacts,
              markerStore,
              previewManager: previews,
              renderJobManager: renderJobs,
              panelUrl: baseUrl,
            });
          });
        } else {
          await handleExternalMcpRequest(request, response, {
            projectStore: store,
            artifactStore: artifacts,
            markerStore,
            previewManager: previews,
            renderJobManager: renderJobs,
            panelUrl: baseUrl,
          });
        }
        return;
      }
      if (request.method === "GET" && url.pathname === "/favicon.ico") {
        response.writeHead(204, { "cache-control": "public, max-age=86400" });
        response.end();
        return;
      }
      if (request.method === "GET" && url.pathname === "/healthz") {
        sendJson(response, 200, { ok: true, instanceId, projectDir, projectFile: store.projectFile });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/project") {
        sendJson(response, 200, await store.load());
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/assets") {
        sendJson(response, 200, { assets: (await store.load()).assets });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/workflows") {
        const mode = url.searchParams.get("mode") ?? undefined;
        if (mode && !["animation", "avatar", "footage"].includes(mode)) throw new DomainError("INVALID_MODE", `Unknown creation mode: ${mode}`);
        sendJson(response, 200, { workflows: await workflows.list(mode as "animation" | "avatar" | "footage" | undefined) });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/style-skills") {
        const materialType = url.searchParams.get("materialType") ?? undefined;
        if (materialType && !["animation", "avatar", "footage"].includes(materialType)) {
          throw new DomainError("INVALID_MATERIAL_TYPE", `Unknown material type: ${materialType}`);
        }
        sendJson(response, 200, {
          styleSkills: await workflows.listStyleSkills(materialType as "animation" | "avatar" | "footage" | undefined),
        });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/style-skills/import") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          skillDir: z.string().min(1).max(2_048),
          mode: z.enum(["animation", "avatar", "footage"]).default("avatar"),
        }).strict().parse(await readJson(request));
        const imported = await workflows.importStyleSkill(input.skillDir, input.mode);
        const summary = (await workflows.listStyleSkills(input.mode)).find((entry) => entry.workflowId === imported.manifest.id);
        if (!summary) throw new DomainError("STYLE_SKILL_IMPORT_FAILED", "Imported Style Skill was not registered.");
        sendJson(response, 201, { styleSkill: summary });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/remotion/inspect") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({ sourceDir: z.string().min(1).max(2_048) }).strict().parse(await readJson(request));
        const inspection = await inspectRemotionProject(input.sourceDir);
        sendJson(response, 200, { inspection });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/remotion/import-media") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          sourceDir: z.string().min(1).max(2_048),
          entryPoint: z.string().min(1).max(512),
          compositionId: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,79}$/),
          confirmedExecute: z.literal(true),
        }).strict().parse(await readJson(request));
        const inspection = await inspectRemotionProject(input.sourceDir);
        if (!inspection.entryPoints.includes(input.entryPoint)) throw new DomainError("REMOTION_ENTRY_INVALID", "入口文件不在已检查的 Remotion 工程中。");
        const component = inspection.components.find((item) => item.id === input.compositionId);
        if (!component) throw new DomainError("REMOTION_COMPOSITION_NOT_FOUND", "未找到所选 Remotion Composition。");
        const sourceDir = await realpath(path.resolve(input.sourceDir));
        const entryPoint = await realpath(assertPathInside(sourceDir, path.resolve(sourceDir, input.entryPoint)));
        assertPathInside(sourceDir, entryPoint);
        const remotionBin = resolveLocalRemotionBin(sourceDir);
        const assetId = `asset-remotion-${randomUUID()}`;
        const assetsDir = assertPathInside(projectDir, path.join(projectDir, "assets"));
        await mkdir(assetsDir, { recursive: true });
        const targetFile = assertPathInside(assetsDir, path.join(assetsDir, `${assetId}.mp4`));
        const result = await runCommand(remotionBin, ["render", entryPoint, input.compositionId, targetFile, "--codec", "h264", "--overwrite"], { cwd: sourceDir, maxOutputBytes: 8 * 1024 * 1024 });
        if (result.exitCode !== 0) {
          await unlink(targetFile).catch(() => undefined);
          throw new DomainError("REMOTION_RENDER_FAILED", `Remotion 媒体导入失败：${(result.stderr || result.stdout).trim().slice(-1_500)}`);
        }
        await store.addAsset({ asset: { id: assetId, kind: "video", name: `${inspection.sourceName}-${input.compositionId}.mp4`, relativePath: `assets/${assetId}.mp4`, mimeType: "video/mp4", role: "motion_card", allowBakedMedia: true, ...(component.durationInFrames && component.fps ? { durationMs: Math.round(component.durationInFrames / component.fps * 1_000) } : {}) } });
        const resolved = await artifacts.load();
        if (!resolved?.artifact.canvas) throw new DomainError("ARTIFACT_CANVAS_MISSING", "Kanvis 工程缺少画布。");
        const canvas = resolved.artifact.canvas;
        const durationFrames = Math.min(canvas.durationFrames, component.durationInFrames && component.fps ? Math.max(3, Math.round(component.durationInFrames / component.fps * canvas.fps)) : canvas.durationFrames);
        const added = await artifacts.addLayer({ baseRevision: resolved.artifact.editRevision, layer: { id: `remotion-${input.compositionId.toLowerCase()}-${Date.now().toString(36)}`, name: `${inspection.sourceName} · ${input.compositionId}`, kind: "video", assetId, startFrame: 0, durationFrames, x: 0, y: 0, width: canvas.width, height: canvas.height, rotation: 0, opacity: 1, visible: true, locked: false } });
        broadcastSse("artifact", { artifactId: added.artifact.artifactId, editRevision: added.artifact.editRevision, status: added.artifact.status });
        sendJson(response, 201, { artifact: added, assetId, level: "media", editable: ["timing", "position", "size", "opacity", "effects"] });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/remotion/import-composition") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          sourceDir: z.string().min(1).max(2_048),
          entryPoint: z.string().min(1).max(512).optional(),
          compositionId: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,79}$/).optional(),
          startFrame: z.number().int().nonnegative().optional(),
          durationFrames: z.number().int().positive().optional(),
          transparent: z.boolean().optional(),
        }).strict().parse(await readJson(request));
        const res = await importRemotionCompositionToProject({ projectDir, artifactStore: artifacts, ...input });
        broadcastSse("artifact", { artifactId: res.artifact.artifact.artifactId, editRevision: res.artifact.artifact.editRevision, status: res.artifact.artifact.status });
        sendJson(response, 201, res);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/remotion/import-native") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          sourceDir: z.string().min(1).max(2_048),
          entryPoint: z.string().min(1).max(512).optional(),
          compositionId: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,79}$/).optional(),
          startFrame: z.number().int().nonnegative().optional(),
          durationFrames: z.number().int().positive().optional(),
          transparent: z.boolean().optional(),
        }).strict().parse(await readJson(request));
        const res = await importRemotionNativeToProject({ projectDir, artifactStore: artifacts, ...input });
        broadcastSse("artifact", { artifactId: res.artifact.artifact.artifactId, editRevision: res.artifact.artifact.editRevision, status: res.artifact.artifact.status });
        sendJson(response, 201, res);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/remotion/render-native-preview") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          layerId: z.string().min(1).max(128).optional(),
          sourceDir: z.string().min(1).max(2_048).optional(),
          componentId: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,79}$/).optional(),
          props: z.record(z.string(), z.unknown()).optional(),
          mode: z.enum(["video", "still"]).default("video"),
          frame: z.number().int().nonnegative().optional(),
          transparent: z.boolean().optional(),
          force: z.boolean().optional(),
          confirmedExecute: z.literal(true),
        }).strict().parse(await readJson(request));
        const rendered = await renderRemotionPreview({
          projectDir,
          projectStore: store,
          artifactStore: artifacts,
          ...input,
          onArtifactUpdated: (updated) => {
            broadcastSse("artifact", { artifactId: updated.artifact.artifactId, editRevision: updated.artifact.editRevision, status: updated.artifact.status });
          },
        });
        sendJson(response, 201, rendered);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/remotion/extract-props") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          layerId: z.string().min(1).max(128),
        }).strict().parse(await readJson(request));
        const extracted = await extractRemotionPropsWithAI({
          projectDir,
          artifactStore: artifacts,
          layerId: input.layerId,
          onArtifactUpdated: (updated) => {
            broadcastSse("artifact", { artifactId: updated.artifact.artifactId, editRevision: updated.artifact.editRevision, status: updated.artifact.status });
          },
        });
        sendJson(response, 200, extracted);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/remotion/export-roundtrip") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        z.object({}).strict().parse(await readJson(request));
        const current = await artifacts.load();
        if (!current?.artifact.canvas) throw new DomainError("ARTIFACT_CANVAS_MISSING", "Kanvis 工程缺少画布。");
        const layers = current.artifact.editableLayers.filter((layer) => !layer.deleted && layer.kind === "motion-component" && layer.motionProps?._runtime === "remotion-tsx");
        if (!layers.length) throw new DomainError("REMOTION_NATIVE_EMPTY", "当前工程没有可导出的原生 TSX 组件。");
        const sourceHashes = [...new Set(layers.map((layer) => String(layer.motionProps?._sourceHash ?? "")).filter(Boolean))];
        const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
        const exportDir = assertPathInside(projectDir, path.join(projectDir, "exports", `kanvis-remotion-roundtrip-${stamp}`));
        await mkdir(exportDir, { recursive: true });
        for (const sourceHash of sourceHashes) {
          const sourceDir = assertPathInside(projectDir, path.join(projectDir, ".visualhyper", "remotion-packages", sourceHash));
          if (existsSync(sourceDir)) await cp(sourceDir, path.join(exportDir, "sources", sourceHash), { recursive: true, filter: (source) => !source.endsWith("kanvis.manifest.json") });
        }
        const timeline = layers.map((layer) => ({ id: layer.id, componentId: layer.componentId, startFrame: layer.startFrame, durationInFrames: layer.durationFrames, position: { x: layer.x, y: layer.y, width: layer.width, height: layer.height, rotation: layer.rotation }, opacity: layer.opacity, backgroundOpacity: layer.backgroundOpacity, props: Object.fromEntries(Object.entries(layer.motionProps ?? {}).filter(([key]) => !key.startsWith("_"))), sourceHash: layer.motionProps?._sourceHash }));
        await writeFile(path.join(exportDir, "kanvis.motion-project.json"), JSON.stringify({ schemaVersion: "1.0", exportedAt: new Date().toISOString(), canvas: current.artifact.canvas, sources: sourceHashes, timeline }, null, 2), "utf8");
        await writeFile(path.join(exportDir, "README.md"), "# Kanvis Remotion Roundtrip\n\n`sources/` 保留原始 TSX 工程，`kanvis.motion-project.json` 保留 Kanvis 中的时间线和参数修改。AI 修改源码后，在 Kanvis 中重新检查并使用“原生导入”。\n", "utf8");
        sendJson(response, 201, { exportDir, sourceCount: sourceHashes.length, instanceCount: timeline.length });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/ai/semantic-captions") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({ captions: z.array(z.object({ id: z.string(), text: z.string(), startMs: z.number().nonnegative(), endMs: z.number().positive() }).strict()).max(10_000), fps: z.number().positive().max(240), density: z.number().min(0).max(1).default(.65) }).strict().parse(await readJson(request));
        sendJson(response, 200, await planCaptionsWithModel(input.captions, input.fps, input.density));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/motion-packages/versions") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({ baseRevision: z.number().int().nonnegative(), name: z.string().min(1).max(160), payload: z.string().min(1).max(1_000_000) }).strict().parse(await readJson(request));
        JSON.parse(input.payload);
        const registered = await artifacts.registerMotionPackageVersion(input);
        sendJson(response, 201, { artifact: registered.resolved, versionId: registered.versionId });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/projects/open") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({ projectDir: z.string().min(1).max(2_048) }).strict().parse(await readJson(request));
        const targetDir = await canonicalProjectDir(input.projectDir).catch(() => {
          throw new DomainError("INVALID_PROJECT_DIR", `工程文件夹不存在或无法访问：${path.resolve(input.projectDir)}`);
        });
        const hasProject = await Promise.all([
          stat(path.join(targetDir, "visualhyper.project.json")).then((info) => info.isFile()).catch(() => false),
          stat(path.join(targetDir, "visualhyper.artifact.json")).then((info) => info.isFile()).catch(() => false),
        ]).then((results) => results.some(Boolean));
        if (!hasProject) throw new DomainError("NOT_A_KANVIS_PROJECT", "该目录不是 Kanvis 工程：未找到 visualhyper.project.json 或 visualhyper.artifact.json。只有 MP4 时请作为扁平视频素材导入。");
        const panel = await openPanelForProject({ projectDir: targetDir, uiDir });
        sendJson(response, 200, { projectDir: panel.runtime.projectDir, url: panel.runtime.url, reused: panel.reused });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/artifact") {
        sendJson(response, 200, { artifact: await artifacts.load() });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/preview") {
        sendJson(response, 200, { preview: previews.current() });
        return;
      }
      if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/api/artifact-output") {
        const index = Number(url.searchParams.get("index"));
        if (!Number.isInteger(index) || index < 0 || index > 99) throw new DomainError("INVALID_OUTPUT_INDEX", "Output index must be between 0 and 99.");
        await serveArtifactOutput(request, response, artifacts, index);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/events") {
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          connection: "keep-alive",
        });
        response.write(`event: connected\ndata: ${JSON.stringify({ instanceId })}\n\n`);
        eventClients.add(response);
        request.on("close", () => eventClients.delete(response));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/operations") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = applyOperationsInputSchema.parse(await readJson(request));
        const project = await store.apply(input);
        if (input.operations.some((operation) => operation.type !== "project.setStatus")) await artifacts.markRenderDirty();
        for (const client of eventClients) client.write(`event: project\ndata: ${JSON.stringify({ revision: project.revision })}\n\n`);
        sendJson(response, 200, project);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/workflow-prompt") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          workflowId: z.string().min(1).max(64),
          values: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
        }).strict().parse(await readJson(request));
        const registered = await workflows.get(input.workflowId);
        if (!registered) throw new DomainError("WORKFLOW_NOT_FOUND", `Workflow is not registered: ${input.workflowId}`);
        if (!registered.capability.available) throw new DomainError("WORKFLOW_UNAVAILABLE", registered.capability.message);
        sendJson(response, 200, {
          prompt: buildWorkflowPrompt({ manifest: registered.manifest, values: input.values, projectDir }),
        });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/assets/upload") {
        requireLocalWrite(request, new URL(baseUrl).origin);
        const name = url.searchParams.get("name") ?? "untitled";
        const kind = url.searchParams.get("kind") ?? "image";
        const mime = url.searchParams.get("mime") ?? "application/octet-stream";
        if (!["image", "video", "audio"].includes(kind)) throw new DomainError("INVALID_ASSET_KIND", `Asset kind must be image, video, or audio.`);
        if (name.includes("/") || name.includes("\\") || name.includes("..") || name.length > 200) {
          throw new DomainError("INVALID_ASSET_NAME", "Asset name must be a simple file name.");
        }
        const assetId = `asset-${randomUUID()}`;
        const allowedExtensions: Record<string, Set<string>> = {
          image: new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]),
          video: new Set([".mp4", ".mov", ".webm", ".m4v"]),
          audio: new Set([".mp3", ".wav", ".m4a", ".aac", ".ogg", ".flac"]),
        };
        const safeExt = path.extname(name).toLowerCase();
        if (!allowedExtensions[kind]?.has(safeExt)) throw new DomainError("INVALID_ASSET_EXTENSION", `Unsupported ${kind} file extension: ${safeExt || "missing"}.`);
        const normalizedMime = mime.trim().toLowerCase() || "application/octet-stream";
        const extraAllowedMimes = new Set([
          "application/octet-stream",
          ...(safeExt === ".mov" ? ["application/quicktime", "video/quicktime"] : []),
          ...(safeExt === ".m4a" ? ["audio/mp4", "audio/x-m4a", "application/mp4", "video/mp4"] : []),
          ...(safeExt === ".ogg" ? ["application/ogg", "audio/ogg", "video/ogg"] : []),
          ...(safeExt === ".flac" ? ["audio/flac", "audio/x-flac"] : []),
          ...(safeExt === ".mp3" ? ["audio/mpeg", "audio/mp3"] : []),
          ...(safeExt === ".wav" ? ["audio/wav", "audio/x-wav", "audio/wave"] : []),
          ...(safeExt === ".aac" ? ["audio/aac", "audio/x-aac"] : []),
          ...(safeExt === ".m4v" ? ["video/x-m4v", "video/mp4"] : []),
        ]);
        if (!extraAllowedMimes.has(normalizedMime) && !normalizedMime.startsWith(`${kind}/`)) {
          throw new DomainError("INVALID_ASSET_MIME", `File MIME type does not match ${kind}: ${normalizedMime}`);
        }
        const safeName = `${assetId}${safeExt}`;
        const assetsDir = assertPathInside(projectDir, path.join(projectDir, "assets"));
        await mkdir(assetsDir, { recursive: true });
        const targetFile = assertPathInside(assetsDir, path.join(assetsDir, safeName));
        const partialFile = assertPathInside(assetsDir, `${targetFile}.part`);
        request.setTimeout(0);
        response.setTimeout(0);
        const MAX_UPLOAD = resolveMaxUploadBytes();
        const contentLengthHeader = Number(request.headers["content-length"]);
        if (Number.isFinite(contentLengthHeader) && contentLengthHeader > MAX_UPLOAD) {
          throw new DomainError("UPLOAD_TOO_LARGE", `素材文件超过单文件上限（${formatUploadLimitLabel(MAX_UPLOAD)}）。`, 413);
        }
        const writeStream = createWriteStream(partialFile, { flags: "wx", highWaterMark: 1024 * 1024 });
        let totalBytes = 0;
        const sizeLimiter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            totalBytes += chunk.length;
            if (totalBytes > MAX_UPLOAD) {
              callback(new DomainError("UPLOAD_TOO_LARGE", `素材文件超过单文件上限（${formatUploadLimitLabel(MAX_UPLOAD)}）。`, 413));
              return;
            }
            callback(null, chunk);
          },
        });
        try {
          await pipeline(request, sizeLimiter, writeStream);
        } catch (error) {
          await unlink(partialFile).catch(() => undefined);
          throw error;
        }
        await rename(partialFile, targetFile);
        const info = await stat(targetFile);
        if (!info.isFile() || info.size === 0) {
          await unlink(targetFile).catch(() => undefined);
          throw new DomainError("UPLOAD_EMPTY", "Uploaded file is empty.");
        }
        let durationMs: number | undefined;
        if (kind === "video" || kind === "audio") {
          try {
            const probe = await runCommand(ffprobeExecutable(), ["-v", "error", "-show_entries", "format=duration", "-of", "json", targetFile], { cwd: projectDir });
            const seconds = probe.exitCode === 0 ? Number(JSON.parse(probe.stdout).format?.duration) : NaN;
            if (!Number.isFinite(seconds) || seconds <= 0) throw new DomainError("MEDIA_DURATION_INVALID", "无法读取媒体时长，请确认文件完整且格式受支持。");
            durationMs = Math.round(seconds * 1000);
          } catch (error) {
            await unlink(targetFile).catch(() => undefined);
            throw error;
          }
        }
        const project = await store.addAsset({ asset: { id: assetId, kind: kind as "image" | "video" | "audio", name, relativePath: `assets/${safeName}`, mimeType: normalizedMime, ...(durationMs === undefined ? {} : {durationMs}) } });
        for (const client of eventClients) client.write(`event: project\ndata: ${JSON.stringify({ revision: project.revision })}\n\n`);
        sendJson(response, 201, { asset: { id: assetId, name, kind, relativePath: `assets/${safeName}`, mimeType: normalizedMime, ...(durationMs === undefined ? {} : {durationMs}) }, sizeBytes: info.size });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/collab/prepare") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        sendJson(response, 200, await collabBridge.prepare());
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/collab/state") {
        const revs = await collabBridge.refreshState();
        sendJson(response, 200, { ...collabBridge.getPaths(), ...revs });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/collab/chat") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const payload = z.object({
          sessionId: z.string().max(128).optional(),
          agent: z.string().max(64).optional(),
          userMessage: z.string().max(4000).optional(),
          assistantMessage: z.string().max(8000).optional(),
          status: z.enum(["thinking", "working", "done", "error"]).optional(),
          stepLog: z.string().max(300).optional(),
          progress: z.number().min(0).max(100).optional(),
          seekFrame: z.number().int().nonnegative().optional(),
        }).parse(await readJson(request));
        broadcastSse("copilot-sync", {
          source: "http",
          ...payload,
          updatedAt: new Date().toISOString(),
        });
        sendJson(response, 200, { ok: true });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/ai/config") {
        sendJson(response, 200, { config: await getPublicAIRelayConfig() });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/ai/config") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          baseUrl: z.string().max(512),
          apiKey: z.string().max(512).optional(),
          model: z.string().max(160),
          modelName: z.string().max(160).optional(),
          preset: z.string().max(64).optional(),
          reasoningEffort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
          saveAsProfile: z.boolean().optional(),
          profileId: z.string().max(64).optional(),
        }).strict().parse(await readJson(request));
        sendJson(response, 200, { config: await saveAIRelayConfig(input) });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/ai/profile") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          action: z.enum(["activate", "delete"]),
          profileId: z.string().min(1).max(64),
        }).strict().parse(await readJson(request));
        const config = input.action === "activate"
          ? await activateAIRelayProfile(input.profileId)
          : await deleteAIRelayProfile(input.profileId);
        sendJson(response, 200, { config });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/ai/models") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          baseUrl: z.string().max(512).optional(),
          apiKey: z.string().max(512).optional(),
        }).strict().parse(await readJson(request));
        const res = await fetchRelayModels(input);
        sendJson(response, res.ok ? 200 : 400, res);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/ai/test") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          baseUrl: z.string().max(512).optional(),
          apiKey: z.string().max(512).optional(),
          model: z.string().max(160).optional(),
        }).strict().parse(await readJson(request));
        const res = await testRelayConnection(input);
        sendJson(response, res.ok ? 200 : 400, res);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/ai/chat") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          message: z.string().min(1).max(4_000),
          currentFrame: z.number().int().nonnegative().default(0),
          selectedLayerId: z.string().max(128).optional(),
          history: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().max(2_000) })).max(8).optional(),
        }).strict().parse(await readJson(request));
        const resolved = await artifacts.load();
        if (!resolved?.artifact) throw new DomainError("ARTIFACT_NOT_FOUND", "当前工程尚未生成可编辑工程快照。");
        const currentMarkers = await markerStore.load();
        const chatRes = await runAIChatEdit({
          message: input.message,
          artifact: resolved.artifact,
          currentFrame: input.currentFrame,
          markers: currentMarkers,
          ...(input.selectedLayerId ? { selectedLayerId: input.selectedLayerId } : {}),
          ...(input.history ? { historyMessages: input.history } : {}),
        });
        sendJson(response, 200, chatRes);
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/markers") {
        sendJson(response, 200, { markers: await markerStore.load() });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/markers") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          action: z.enum(["upsert", "delete"]).default("upsert"),
          id: z.string().min(1).max(128),
          frame: z.number().int().nonnegative().optional(),
          color: z.enum(MARKER_COLORS).default("yellow"),
          name: z.string().max(120).optional(),
          layerId: z.string().min(1).max(128).optional(),
        }).strict().parse(await readJson(request));
        const markers = input.action === "delete"
          ? await markerStore.remove(input.id)
          : await markerStore.upsert({
              id: input.id,
              frame: input.frame ?? 0,
              color: input.color,
              ...(input.name ? { name: input.name } : {}),
              ...(input.layerId ? { layerId: input.layerId } : {}),
              createdAt: new Date().toISOString(),
            });
        for (const client of eventClients) client.write(`event: markers\ndata: ${JSON.stringify({ count: markers.length })}\n\n`);
        sendJson(response, 200, { markers });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/cuts/suggestions") {
        sendJson(response, 200, { suggestions: await cutSuggestionStore.load() });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/cuts/detect") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          noiseDb: z.number().min(-80).max(-10).optional(),
          minDurationSec: z.number().min(0.25).max(10).optional(),
          padSec: z.number().min(0).max(0.4).optional(),
        }).strict().parse(await readJson(request));
        const resolved = await artifacts.load();
        if (!resolved?.artifact) throw new DomainError("ARTIFACT_NOT_FOUND", "当前工程尚未生成可编辑工程快照。");
        const project = await store.load();
        const detected = await detectCutSuggestions({ resolved, project, options: input });
        const saved = await cutSuggestionStore.replaceAll(detected.suggestions);
        for (const client of eventClients) client.write(`event: cuts\ndata: ${JSON.stringify({ count: saved.length })}\n\n`);
        sendJson(response, 200, { ...detected, suggestions: saved });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/cuts/suggestions") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.discriminatedUnion("action", [
          z.object({ action: z.literal("replace"), suggestions: z.array(cutSuggestionSchema).max(500) }).strict(),
          z.object({ action: z.literal("toggle"), id: z.string().min(1).max(128), selected: z.boolean() }).strict(),
          z.object({ action: z.literal("selectAll"), selected: z.boolean() }).strict(),
          z.object({ action: z.literal("clear") }).strict(),
        ]).parse(await readJson(request));
        let suggestions;
        if (input.action === "replace") suggestions = await cutSuggestionStore.replaceAll(input.suggestions);
        else if (input.action === "toggle") suggestions = await cutSuggestionStore.setSelected(input.id, input.selected);
        else if (input.action === "selectAll") {
          const cur = await cutSuggestionStore.load();
          suggestions = await cutSuggestionStore.replaceAll(cur.map((item) => ({ ...item, selected: input.selected })));
        } else suggestions = await cutSuggestionStore.clear();
        for (const client of eventClients) client.write(`event: cuts\ndata: ${JSON.stringify({ count: suggestions.length })}\n\n`);
        sendJson(response, 200, { suggestions });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/cuts/apply") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          baseRevision: z.number().int().nonnegative(),
          ranges: z.array(cutRangeSchema).min(1).max(500),
          label: z.string().max(160).optional(),
        }).strict().parse(await readJson(request));
        const updated = await artifacts.applyRangeCuts({
          baseRevision: input.baseRevision,
          ranges: input.ranges,
          ...(input.label ? { label: input.label } : {}),
        });
        // 同步按波纹切除区间前移项目字幕，确保剪气口后音画与字幕 100% 对齐
        const fps = Math.max(1, updated.artifact.canvas?.fps ?? 30);
        const mergedMsRanges = [...input.ranges]
          .map((r) => ({
            startMs: Math.round((r.startFrame / fps) * 1000),
            endMs: Math.round((r.endFrame / fps) * 1000),
          }))
          .filter((r) => r.endMs > r.startMs)
          .sort((a, b) => a.startMs - b.startMs)
          .reduce<Array<{ startMs: number; endMs: number }>>((acc, cur) => {
            const last = acc[acc.length - 1];
            if (last && cur.startMs <= last.endMs) {
              last.endMs = Math.max(last.endMs, cur.endMs);
            } else {
              acc.push({ ...cur });
            }
            return acc;
          }, []);
        if (mergedMsRanges.length > 0) {
          const proj = await store.load();
          const cutMsBefore = (tMs: number) => {
            let sum = 0;
            for (const c of mergedMsRanges) {
              if (c.startMs >= tMs) break;
              sum += Math.max(0, Math.min(tMs, c.endMs) - c.startMs);
            }
            return sum;
          };
          const captionOps: Array<
            | { type: "caption.delete"; captionId: string }
            | { type: "caption.updateTiming"; captionId: string; startMs: number; endMs: number }
          > = [];
          for (const cap of proj.captions) {
            const cutStart = cutMsBefore(cap.startMs);
            const cutEnd = cutMsBefore(cap.endMs);
            const nextStart = Math.max(0, Math.round(cap.startMs - cutStart));
            const nextEnd = Math.max(nextStart, Math.round(cap.endMs - cutEnd));
            if (nextEnd - nextStart < 80) {
              captionOps.push({ type: "caption.delete", captionId: cap.id });
            } else if (nextStart !== cap.startMs || nextEnd !== cap.endMs) {
              captionOps.push({ type: "caption.updateTiming", captionId: cap.id, startMs: nextStart, endMs: nextEnd });
            }
          }
          if (captionOps.length > 0) {
            const nextProj = await store.apply({
              baseRevision: proj.revision,
              label: input.label ? `${input.label}（字幕同步）` : "粗剪气口字幕同步",
              operations: captionOps,
            }).catch(() => null);
            if (nextProj) {
              for (const client of eventClients) {
                client.write(`event: project\ndata: ${JSON.stringify({ revision: nextProj.revision })}\n\n`);
              }
            }
          }
        }
        await cutSuggestionStore.clear();
        for (const client of eventClients) {
          client.write(`event: artifact\ndata: ${JSON.stringify({ artifactId: updated.artifact.artifactId, editRevision: updated.artifact.editRevision })}\n\n`);
          client.write(`event: cuts\ndata: ${JSON.stringify({ count: 0 })}\n\n`);
        }
        sendJson(response, 200, { artifact: updated, appliedCount: input.ranges.length });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/reviews") {
        sendJson(response, 200, await reviewStore.load());
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/reviews") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.discriminatedUnion("action", [
          z.object({
            action: z.literal("create"),
            startFrame: z.number().int().nonnegative(),
            endFrame: z.number().int().nonnegative().optional(),
            pinX: z.number().min(0).max(1).optional(),
            pinY: z.number().min(0).max(1).optional(),
            text: z.string().min(1).max(6_000),
            revision: z.number().int().nonnegative().optional(),
            assignee: z.string().max(120).optional(),
          }).strict(),
          z.object({
            action: z.literal("reply"),
            id: z.string().min(1).max(128),
            role: z.enum(["user", "ai"]).default("user"),
            text: z.string().min(1).max(6_000),
            revision: z.number().int().nonnegative().optional(),
            nextStatus: z.enum(REVIEW_STATUSES).optional(),
          }).strict(),
          z.object({
            action: z.literal("status"),
            id: z.string().min(1).max(128),
            status: z.enum(REVIEW_STATUSES),
          }).strict(),
          z.object({
            action: z.literal("assignee"),
            assignee: z.string().min(1).max(120),
          }).strict(),
          z.object({
            action: z.literal("delete"),
            id: z.string().min(1).max(128),
          }).strict(),
        ]).parse(await readJson(request));
        const now = new Date().toISOString();
        let state;
        if (input.action === "create") {
          const rev = input.revision ?? (await artifacts.load())?.artifact.editRevision ?? 0;
          state = await reviewStore.upsertThread({
            id: `rev-${Date.now()}-${randomUUID().slice(0, 6)}`,
            startFrame: input.startFrame,
            ...(input.endFrame !== undefined ? { endFrame: Math.max(input.startFrame, input.endFrame) } : {}),
            ...(input.pinX !== undefined ? { pinX: input.pinX } : {}),
            ...(input.pinY !== undefined ? { pinY: input.pinY } : {}),
            status: "pending",
            createdRevision: rev,
            ...(input.assignee ? { assignee: input.assignee } : {}),
            messages: [{ id: `msg-${randomUUID().slice(0, 8)}`, role: "user", text: input.text.trim(), revision: rev, createdAt: now }],
            createdAt: now,
            updatedAt: now,
          });
        } else if (input.action === "reply") {
          const rev = input.revision ?? (await artifacts.load())?.artifact.editRevision ?? 0;
          const nextStatus = input.nextStatus ?? (input.role === "user" ? "pending" : "needs_review");
          state = await reviewStore.reply(
            input.id,
            { id: `msg-${randomUUID().slice(0, 8)}`, role: input.role, text: input.text.trim(), revision: rev, createdAt: now },
            nextStatus,
          );
        } else if (input.action === "status") {
          state = await reviewStore.setStatus(input.id, input.status);
        } else if (input.action === "assignee") {
          state = await reviewStore.setAssignee(input.assignee);
        } else {
          state = await reviewStore.remove(input.id);
        }
        for (const client of eventClients) client.write(`event: reviews\ndata: ${JSON.stringify({ count: state.threads.length })}\n\n`);
        sendJson(response, 200, state);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/reviews/submit-to-ai") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          assignee: z.string().max(120).optional(),
          threadIds: z.array(z.string().min(1).max(128)).max(100).optional(),
          extraInstruction: z.string().max(4_000).optional(),
          mode: z.enum(["auto", "ai-relay", "mcp-handoff"]).optional(),
        }).strict().parse(await readJson(request));
        const current = await reviewStore.load();
        const assignee = input.assignee?.trim() || current.assignee || "Kanvis 内置 AI 剪辑师";
        const targetIds = new Set(
          input.threadIds?.length
            ? input.threadIds
            : current.threads.filter((t) => t.status === "pending" || t.status === "needs_review").map((t) => t.id),
        );
        if (targetIds.size === 0) {
          sendJson(response, 200, { ...current, submittedCount: 0, mode: "noop", message: "当前没有待提交的审片意见。" });
          return;
        }
        const now = new Date().toISOString();
        const waitingThreads = current.threads.map((t) =>
          targetIds.has(t.id) ? { ...t, status: "waiting_ai" as const, assignee, updatedAt: now } : t,
        );
        let state = await reviewStore.replaceAll({ ...current, assignee, threads: waitingThreads });

        // Persist a structured handoff file (+ hit layers & frame PNG snapshots) for external MCP agents (Antigravity / Claude Code / Codex)
        const [project, resolved] = await Promise.all([
          store.load().catch(() => null),
          artifacts.load(),
        ]);
        const fps = Math.max(1, resolved?.artifact.canvas?.fps ?? 30);
        const cw = Math.max(1, resolved?.artifact.canvas?.width ?? 1080);
        const ch = Math.max(1, resolved?.artifact.canvas?.height ?? 1920);
        const submittedThreads = state.threads.filter((t) => targetIds.has(t.id));
        const handoffItems = await Promise.all(submittedThreads.map(async (t) => {
          const tc = t.endFrame !== undefined && t.endFrame > t.startFrame
            ? `${formatReviewTimecode(t.startFrame, fps)}–${formatReviewTimecode(t.endFrame, fps)}`
            : formatReviewTimecode(t.startFrame, fps);
          const { hitLayers } = findHitLayersAtReview(resolved?.artifact, t.startFrame, t.pinX, t.pinY);
          const snapshotPath = await captureReviewFrameSnapshot({
            projectDir,
            project,
            artifact: resolved?.artifact,
            frame: t.startFrame,
            pinX: t.pinX,
            pinY: t.pinY,
            outFileName: `${t.id}.png`,
          }).catch(() => null);
          return {
            id: t.id,
            timecode: tc,
            startFrame: t.startFrame,
            endFrame: t.endFrame ?? t.startFrame,
            ...(t.pinX !== undefined ? { pinX: t.pinX, pinPixelX: Math.round(t.pinX * cw) } : {}),
            ...(t.pinY !== undefined ? { pinY: t.pinY, pinPixelY: Math.round(t.pinY * ch) } : {}),
            hitLayers,
            ...(snapshotPath ? { snapshotPath } : {}),
            latestUserFeedback: [...t.messages].reverse().find((m) => m.role === "user")?.text ?? "",
            history: t.messages,
          };
        }));
        const handoffPath = assertPathInside(projectDir, path.join(projectDir, ".visualhyper", "review-handoff.json"));
        await mkdir(path.dirname(handoffPath), { recursive: true });
        await writeFile(
          handoffPath,
          `${JSON.stringify({
            submittedAt: now,
            projectDir,
            assignee,
            artifactRevision: resolved?.artifact.editRevision ?? 0,
            fps,
            items: handoffItems,
          }, null, 2)}\n`,
          "utf8",
        );

        const styleMemory = await loadStyleMemory(projectDir).catch(() => null);
        const styleMemoryPrompt = styleMemory ? formatStyleMemoryForPrompt(styleMemory) : "";
        const dispatchPrompt = buildAgentReviewDispatchPrompt({
          items: handoffItems.map((it) => ({
            timecode: it.timecode,
            feedback: it.latestUserFeedback || "画面批注",
            pinX: it.pinX,
            pinY: it.pinY,
            hitLayerNames: it.hitLayers.map((l) => l.name),
          })),
          extraInstruction: [input.extraInstruction, styleMemoryPrompt].filter(Boolean).join("\n\n") || undefined,
        });

        const relayCfg = await getPublicAIRelayConfig();
        const forceMcpHandoff = input.mode === "mcp-handoff"
          || /MCP|Antigravity|Claude|Codex/i.test(assignee);
        let mode: "ai-relay" | "mcp-handoff" = "mcp-handoff";
        let message = `已将 ${submittedThreads.length} 条画布批注打包给「${assignee}」（含命中图层与帧截图），等待外部 Agent 接单修改。`;

        if (!forceMcpHandoff && relayCfg.hasApiKey && resolved?.artifact) {
          const omniServices: OmniServices = {
            projectDir,
            store,
            artifacts,
            markerStore,
            cutSuggestionStore,
            reviewStore,
            notify: (ev, payload) => {
              for (const client of eventClients) client.write(`event: ${ev}\ndata: ${JSON.stringify(payload)}\n\n`);
            },
          };
          const batchRes = await withAiSession(
            "AI 剪辑助手",
            `正在逐条落实 ${submittedThreads.length} 条画面批注…`,
            () => executeReviewsWithOmniAI(omniServices, {
              assignee,
              threadIds: [...targetIds],
              extraInstruction: input.extraInstruction,
            }),
          );
          mode = "ai-relay";
          state = batchRes.state;
          message = batchRes.message;
        }

        broadcastSse("reviews", { count: state.threads.length });
        sendJson(response, 200, {
          ...state,
          submittedCount: submittedThreads.length,
          mode,
          handoffFile: ".visualhyper/review-handoff.json",
          dispatchPrompt,
          items: handoffItems,
          message,
        });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/style-memory") {
        const memory = await loadStyleMemory(projectDir);
        sendJson(response, 200, memory);
        return;
      }
      if (request.method === "PATCH" && url.pathname === "/api/style-memory/settings") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          enabled: z.boolean(),
        }).strict().parse(await readJson(request));
        const memory = await setStyleMemoryEnabled(input.enabled, projectDir);
        broadcastSse("style-memory", {
          enabled: memory.enabled,
          count: memory.enabled ? memory.effectiveRules.filter((r) => r.enabled).length : 0,
        });
        sendJson(response, 200, { memory });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/style-memory/rules") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          id: z.string().min(1).max(64).optional(),
          scope: styleMemoryScopeSchema.optional(),
          category: styleMemoryCategorySchema.optional(),
          title: z.string().max(120).optional(),
          rule: z.string().min(1).max(600),
          source: z.enum(["review", "manual", "mcp"]).optional(),
          sourceReviewId: z.string().max(128).optional(),
          sourceTimecode: z.string().max(48).optional(),
          enabled: z.boolean().optional(),
        }).strict().parse(await readJson(request));
        const res = await upsertStyleMemoryRule({ ...input, projectDir });
        broadcastSse("style-memory", { count: res.memory.effectiveRules.filter((r) => r.enabled).length });
        sendJson(response, 200, res);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/style-memory/from-review") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          threadId: z.string().min(1).max(128),
          scope: styleMemoryScopeSchema.optional(),
          category: styleMemoryCategorySchema.optional(),
          title: z.string().max(120).optional(),
          customRule: z.string().max(600).optional(),
        }).strict().parse(await readJson(request));
        const [reviewState, resolved] = await Promise.all([
          reviewStore.load(),
          artifacts.load(),
        ]);
        const thread = reviewState.threads.find((t) => t.id === input.threadId);
        if (!thread) {
          sendJson(response, 404, { error: `未找到画布批注：${input.threadId}` });
          return;
        }
        const fps = Math.max(1, resolved?.artifact.canvas?.fps ?? 30);
        const res = await saveStyleRuleFromReviewThread({
          thread,
          fps,
          scope: input.scope,
          category: input.category,
          title: input.title,
          customRule: input.customRule,
          projectDir,
        });
        broadcastSse("style-memory", { count: res.memory.effectiveRules.filter((r) => r.enabled).length });
        sendJson(response, 200, res);
        return;
      }
      if (request.method === "PATCH" && url.pathname.startsWith("/api/style-memory/rules/")) {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const ruleId = decodeURIComponent(url.pathname.slice("/api/style-memory/rules/".length));
        const input = z.object({
          scope: styleMemoryScopeSchema.optional(),
          enabled: z.boolean().optional(),
          title: z.string().max(120).optional(),
          rule: z.string().min(1).max(600).optional(),
          category: styleMemoryCategorySchema.optional(),
        }).strict().parse(await readJson(request));
        const res = await updateStyleMemoryRule({ id: ruleId, ...input, projectDir });
        broadcastSse("style-memory", { count: res.memory.effectiveRules.filter((r) => r.enabled).length });
        sendJson(response, 200, res);
        return;
      }
      if (request.method === "DELETE" && url.pathname.startsWith("/api/style-memory/rules/")) {
        requireLocalWrite(request, new URL(baseUrl).origin);
        const ruleId = decodeURIComponent(url.pathname.slice("/api/style-memory/rules/".length));
        const scopeParam = url.searchParams.get("scope");
        const scope = scopeParam === "global" || scopeParam === "project" ? scopeParam : undefined;
        const res = await deleteStyleMemoryRule({ id: ruleId, scope, projectDir });
        broadcastSse("style-memory", { count: res.memory.effectiveRules.filter((r) => r.enabled).length });
        sendJson(response, 200, res);
        return;
      }
      // ── 本地离线字幕识别（whisper.cpp MIT + 本机 faster-whisper 自动发现与后台下载） ──
      if (request.method === "GET" && url.pathname === "/api/asr/status") {
        const refresh = url.searchParams.get("refresh") === "1";
        sendJson(response, 200, await getAsrStatus({ forceRefreshRuntime: refresh }));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/asr/scan") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          extraDir: z.string().max(1_024).optional(),
        }).strict().parse(await readJson(request));
        if (input.extraDir?.trim()) {
          const cur = await loadAsrConfig();
          const resolvedDir = path.resolve(input.extraDir.trim());
          if (!existsSync(resolvedDir)) {
            throw new DomainError("ASR_DIR_NOT_FOUND", `目录或模型文件不存在：${resolvedDir}`);
          }
          await saveAsrConfig({ customDirs: [...cur.customDirs, resolvedDir] });
        }
        sendJson(response, 200, await getAsrStatus({ forceRefreshRuntime: true }));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/asr/config") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          activeModelId: z.string().max(256).optional(),
          modelsDir: z.string().max(1_024).optional(),
          customDirs: z.array(z.string().max(1_024)).max(32).optional(),
          preferredLanguage: z.string().max(24).optional(),
        }).strict().parse(await readJson(request));
        await saveAsrConfig(input);
        sendJson(response, 200, await getAsrStatus());
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/asr/download") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          modelId: z.string().min(1).max(128),
          modelsDir: z.string().max(1_024).optional(),
        }).strict().parse(await readJson(request));
        const state = await startAsrModelDownload(input);
        sendJson(response, 202, { download: state });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/asr/download/cancel") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        await readJson(request);
        sendJson(response, 200, { download: cancelAsrModelDownload() });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/asr/model/delete") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({ modelId: z.string().min(1).max(256) }).strict().parse(await readJson(request));
        sendJson(response, 200, await deleteManagedAsrModel(input.modelId));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/asr/transcribe") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        request.setTimeout(0);
        response.setTimeout(0);
        const input = z.object({
          layerId: z.string().max(128).optional(),
          modelId: z.string().max(256).optional(),
          language: z.string().max(24).optional(),
          replaceExisting: z.boolean().default(true),
        }).strict().parse(await readJson(request));
        const project = await store.load();
        const resolved = await artifacts.load();
        const asr = await transcribeLayerWithLocalAsr({
          projectDir,
          project,
          artifact: resolved?.artifact ?? null,
          layerId: input.layerId,
          modelId: input.modelId,
          language: input.language,
        });
        const ops: Array<
          | { type: "caption.delete"; captionId: string }
          | { type: "caption.restore"; captionId: string; caption: typeof asr.captions[number]; index: number }
        > = [];
        if (input.replaceExisting && project.captions.length > 0) {
          for (const existingCap of project.captions) {
            ops.push({ type: "caption.delete", captionId: existingCap.id });
          }
        }
        const baseIdx = input.replaceExisting ? 0 : project.captions.length;
        asr.captions.forEach((cap, idx) => {
          ops.push({ type: "caption.restore", captionId: cap.id, caption: cap, index: baseIdx + idx });
        });
        const updatedProject = ops.length > 0
          ? await store.apply({ baseRevision: project.revision, label: `离线识别字幕（${asr.layerName}）`, operations: ops })
          : project;
        if (resolved?.artifact?.canvas) {
          const hasCaptionLayer = resolved.artifact.editableLayers.some((l) => !l.deleted && l.kind === "caption");
          if (!hasCaptionLayer && asr.captions.length > 0) {
            const canvas = resolved.artifact.canvas;
            const addedCap = await artifacts.addLayer({
              baseRevision: resolved.artifact.editRevision,
              layer: {
                id: `layer-caption-asr-${Date.now().toString(36)}`,
                name: "中文字幕",
                kind: "caption",
                x: Math.round(canvas.width * 0.08),
                y: Math.round(canvas.height * 0.8),
                width: Math.round(canvas.width * 0.84),
                height: Math.round(canvas.height * 0.14),
                startFrame: 0,
                durationFrames: canvas.durationFrames,
                rotation: 0,
                opacity: 1,
                visible: true,
                locked: false,
                textStyle: {
                  color: "#ffffff",
                  backgroundColor: "rgba(10, 12, 16, 0.72)",
                  fontSize: 44,
                  fontWeight: 700,
                  textAlign: "center",
                },
              },
            }).catch(() => resolved);
            syncUiOwnedArtifact(addedCap.artifact as unknown as { editRevision: number; editableLayers: Array<Record<string, unknown>> });
            broadcastSse("artifact", { artifactId: addedCap.artifact.artifactId, editRevision: addedCap.artifact.editRevision });
          }
        }
        await artifacts.markRenderDirty();
        for (const client of eventClients) client.write(`event: project\ndata: ${JSON.stringify({ revision: updatedProject.revision })}\n\n`);
        sendJson(response, 200, {
          ok: true,
          count: asr.captions.length,
          elapsedMs: asr.elapsedMs,
          layerName: asr.layerName,
          modelUsed: {
            id: asr.modelUsed.id,
            name: asr.modelUsed.name,
            engine: asr.modelUsed.engine,
            source: asr.modelUsed.source,
          },
          captions: asr.captions,
          message: asr.captions.length > 0
            ? `离线识别完成：生成 ${asr.captions.length} 条字幕（用时 ${(asr.elapsedMs / 1000).toFixed(1)}s · ${asr.modelUsed.name}）`
            : "识别完成，但未检测到有效人声对白。",
        });
        return;
      }
      // ── AI 人声隔离与降噪模型管理（ClearerVoice Apache-2.0 · 支持新用户一键安装与老用户目录关联复用） ──
      if (request.method === "GET" && url.pathname === "/api/voice-isolate/status") {
        const refresh = url.searchParams.get("refresh") === "1";
        sendJson(response, 200, await getVoiceIsolateStatus({ forceRefresh: refresh, projectDir }));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/voice-isolate/config") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          modelsDir: z.string().max(400).optional(),
          pythonPath: z.string().max(400).optional(),
          extraScanDirs: z.array(z.string().max(400)).max(20).optional(),
        }).strict().parse(await readJson(request));
        await saveVoiceIsolateConfig(input);
        sendJson(response, 200, await getVoiceIsolateStatus({ forceRefresh: true, projectDir }));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/voice-isolate/scan") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          extraDir: z.string().max(400).optional(),
          pythonHint: z.string().max(400).optional(),
        }).strict().parse(await readJson(request));
        sendJson(response, 200, await scanVoiceIsolateDir(input.extraDir, input.pythonHint));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/voice-isolate/install") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          mode: z.enum(["se_only", "full"]).default("full"),
          modelsDir: z.string().max(400).optional(),
        }).strict().parse(await readJson(request));
        sendJson(response, 200, await startVoiceIsolateInstall(input));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/voice-isolate/install/cancel") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        sendJson(response, 200, cancelVoiceIsolateInstall());
        return;
      }
      // ── 导出目录磁盘空间检测（导出前提前预警，支持自定义导出目录） ──
      if (request.method === "GET" && url.pathname === "/api/export/disk-info") {
        const dirParam = url.searchParams.get("dir");
        const diskInfo = await getExportDiskInfo(projectDir, dirParam);
        sendJson(response, 200, diskInfo);
        return;
      }
      // ── 多项独立导出（支持只导音频 MP3/WAV/M4A、只导字幕 SRT/TXT，或随视频同步导出） ──
      if (request.method === "POST" && url.pathname === "/api/export/media") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        request.setTimeout(0);
        response.setTimeout(0);
        const input = z.object({
          includeAudio: z.boolean().default(false),
          audioFormat: z.enum(["mp3", "wav", "m4a"]).default("mp3"),
          includeCaptions: z.boolean().default(false),
          captionFormat: z.enum(["srt", "txt"]).default("srt"),
          baseName: z.string().max(120).optional(),
          outputDir: z.string().max(400).optional(),
        }).strict().parse(await readJson(request));
        if (!input.includeAudio && !input.includeCaptions) {
          throw new DomainError("EXPORT_EMPTY_SELECTION", "请至少选择一项要导出的内容（视频、音频或字幕）。");
        }
        const project = await store.load();
        const resolved = await artifacts.load();
        const sharedStem = input.baseName?.trim() || `${path.basename(projectDir) || "kanvis"}_${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}`;
        const customOutDir = input.outputDir?.trim() || undefined;
        const outputs: ExportedMediaFile[] = [];
        if (input.includeAudio) {
          outputs.push(await exportTimelineAudio({
            projectDir,
            project,
            artifact: resolved?.artifact ?? null,
            format: input.audioFormat,
            baseName: sharedStem,
            outputDir: customOutDir,
          }));
        }
        if (input.includeCaptions) {
          outputs.push(await exportTimelineCaptions({
            projectDir,
            project,
            artifact: resolved?.artifact ?? null,
            format: input.captionFormat,
            baseName: sharedStem,
            outputDir: customOutDir,
          }));
        }
        sendJson(response, 200, { ok: true, outputs });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/export/render-file") {
        const name = path.basename(url.searchParams.get("name") ?? "");
        const ext = path.extname(name).toLowerCase();
        const allowed: Record<string, string> = {
          ".mp3": "audio/mpeg",
          ".wav": "audio/wav",
          ".m4a": "audio/mp4",
          ".srt": "application/x-subrip; charset=utf-8",
          ".txt": "text/plain; charset=utf-8",
          ".mp4": "video/mp4",
          ".webm": "video/webm",
          ".mov": "video/quicktime",
          ".gif": "image/gif",
        };
        const mime = allowed[ext];
        if (!name || !mime) throw new DomainError("INVALID_FILE_NAME", "不支持下载该导出文件类型。");
        const rendersDir = assertPathInside(projectDir, path.join(projectDir, "renders"));
        const target = assertPathInside(rendersDir, path.join(rendersDir, name));
        const info = await stat(target);
        response.writeHead(200, {
          "content-type": mime,
          "content-length": info.size,
          "content-disposition": `attachment; filename="${encodeURIComponent(name)}"`,
          "cache-control": "no-store",
        });
        createReadStream(target).pipe(response);
        return;
      }
      if (url.pathname.startsWith("/api/omni/")) {
        const omniServices: OmniServices = {
          projectDir,
          store,
          artifacts,
          markerStore,
          cutSuggestionStore,
          reviewStore,
          notify: (ev, payload) => {
            for (const client of eventClients) client.write(`event: ${ev}\ndata: ${JSON.stringify(payload)}\n\n`);
          },
        };

        if (request.method === "GET" && url.pathname === "/api/omni/snapshot") {
          sendJson(response, 200, await getOmniWorkspaceSnapshot(omniServices));
          return;
        }
        if (request.method === "GET" && url.pathname === "/api/omni/media-stream") {
          const rel = url.searchParams.get("rel");
          const usePrimary = url.searchParams.get("primary") === "1";
          let targetAbs = "";
          if (usePrimary) {
            const r = await artifacts.load();
            const p = await store.load();
            const pm = r ? await resolvePrimaryMediaPath(r, p) : null;
            if (!pm) throw new DomainError("MEDIA_NOT_FOUND", "当前工程无主媒体文件。");
            targetAbs = pm.filePath;
          } else if (rel) {
            targetAbs = assertPathInside(projectDir, path.join(projectDir, rel));
          } else {
            throw new DomainError("INVALID_MEDIA_QUERY", "缺少媒体路径参数。");
          }
          const info = await stat(targetAbs).catch(() => null);
          if (!info?.isFile()) throw new DomainError("MEDIA_NOT_FOUND", "媒体文件不存在。");
          const ext = path.extname(targetAbs).toLowerCase();
          const mime = ext === ".wav" ? "audio/wav" : ext === ".mp3" ? "audio/mpeg" : ext === ".webm" ? "video/webm" : "video/mp4";
          response.writeHead(200, {
            "content-type": mime,
            "content-length": String(info.size),
            "accept-ranges": "bytes",
            "cache-control": "no-store",
          });
          createReadStream(targetAbs).pipe(response);
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/omni/execute") {
          requireJsonWrite(request, new URL(baseUrl).origin);
          const input = z.object({
            message: z.string().min(1).max(6_000),
            currentFrame: z.number().int().nonnegative().optional(),
            selectedLayerId: z.string().max(128).optional(),
            history: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string().max(3_000) })).max(12).optional(),
            source: z.string().max(64).optional(),
            reasoningEffort: z.enum(["low", "medium", "high", "xhigh"]).optional(),
            approvalMode: z.enum(["plan", "standard", "full"]).optional(),
            refImages: z.array(z.string().max(500_000)).max(6).optional(),
            attachments: z.array(z.object({
              name: z.string().max(260).optional(),
              kind: z.string().max(32).optional(),
              filePath: z.string().max(1_024).optional(),
            })).max(8).optional(),
          }).strict().parse(await readJson(request));
          if (input.reasoningEffort) {
            const curCfg = await getPublicAIRelayConfig();
            if (curCfg.baseUrl && curCfg.model && curCfg.reasoningEffort !== input.reasoningEffort) {
              await saveAIRelayConfig({
                baseUrl: curCfg.baseUrl,
                model: curCfg.model,
                modelName: curCfg.modelName,
                preset: curCfg.preset,
                reasoningEffort: input.reasoningEffort,
                saveAsProfile: false,
              }).catch(() => undefined);
            }
          }
          const previewMsg = input.message.replace(/\s+/g, " ").trim().slice(0, 28);
          const result = await withAiSession(
            "AI 剪辑助手",
            `正在执行：${previewMsg}${input.message.length > 28 ? "…" : ""}`,
            () => executeOmniDirectorCommand(omniServices, input),
          );
          sendJson(response, 200, result);
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/omni/rollback") {
          requireJsonWrite(request, new URL(baseUrl).origin);
          const input = z.object({ transactionId: z.string().min(1).max(128) }).strict().parse(await readJson(request));
          sendJson(response, 200, await rollbackOmniTransaction(omniServices, input.transactionId));
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/omni/aspect") {
          requireJsonWrite(request, new URL(baseUrl).origin);
          const input = z.object({ aspect: z.enum(["original", "16:9", "9:16", "1:1", "3:4", "4:3"]) }).strict().parse(await readJson(request));
          const res = await switchCanvasAspect(omniServices, input.aspect);
          syncUiOwnedArtifact(res.resolved.artifact as unknown as { editRevision: number; editableLayers: Array<Record<string, unknown>> });
          sendJson(response, 200, { ok: true, aspect: input.aspect, width: res.width, height: res.height, revision: res.resolved.artifact.editRevision });
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/omni/caption-ai-enhance") {
          requireJsonWrite(request, new URL(baseUrl).origin);
          const input = z.object({
            maxHighlights: z.number().int().min(1).max(8).optional(),
          }).strict().parse(await readJson(request).catch(() => ({})));
          const res = await runCaptionAiEnhance(omniServices, input);
          const latestAfter = await artifacts.load().catch(() => null);
          syncUiOwnedArtifact(latestAfter?.artifact as unknown as { editRevision: number; editableLayers: Array<Record<string, unknown>> } | null);
          sendJson(response, 200, res);
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/omni/generate-publish-copy") {
          requireJsonWrite(request, new URL(baseUrl).origin);
          const input = z.object({
            currentTitle: z.string().max(120).optional(),
          }).strict().parse(await readJson(request).catch(() => ({})));
          sendJson(response, 200, await generateMultiPlatformPublishCopy(omniServices, input));
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/omni/audio-purify") {
          requireJsonWrite(request, new URL(baseUrl).origin);
          const input = z.object({
            preset: z.enum(["standard", "clean", "studio_voice", "vocal_crystal", "vocal_isolate"]).optional(),
            applyToTimeline: z.boolean().optional(),
            layerId: z.string().max(128).optional(),
          }).strict().parse(await readJson(request));
          const normalizedPreset = input.preset === "clean" ? "standard" : input.preset;
          const purifyRes = await runStudioAudioPurify(omniServices, {
            preset: normalizedPreset,
            applyToTimeline: input.applyToTimeline,
            layerId: input.layerId,
          });
          const latestAfterPurify = await artifacts.load().catch(() => null);
          syncUiOwnedArtifact(latestAfterPurify?.artifact as unknown as { editRevision: number; editableLayers: Array<Record<string, unknown>> } | null);
          sendJson(response, 200, purifyRes);
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/omni/extract-audio") {
          requireJsonWrite(request, new URL(baseUrl).origin);
          const input = z.object({
            layerId: z.string().max(128).optional(),
          }).strict().parse(await readJson(request));
          const extractRes = await extractAudioFromLayer(omniServices, input);
          const latestAfterExtract = await artifacts.load().catch(() => null);
          syncUiOwnedArtifact(latestAfterExtract?.artifact as unknown as { editRevision: number; editableLayers: Array<Record<string, unknown>> } | null);
          sendJson(response, 200, extractRes);
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/omni/cuts-dual") {
          requireJsonWrite(request, new URL(baseUrl).origin);
          const input = z.object({
            tightness: z.enum(["tight", "natural", "relaxed"]).optional(),
            includeSemanticFillers: z.boolean().optional(),
          }).strict().parse(await readJson(request));
          sendJson(response, 200, await detectDualModalCuts(omniServices, input));
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/omni/clap-ng") {
          requireJsonWrite(request, new URL(baseUrl).origin);
          const input = z.object({
            autoApply: z.boolean().optional(),
            rewindWindowSec: z.number().min(1).max(15).optional(),
          }).strict().parse(await readJson(request));
          sendJson(response, 200, await detectClapNgCuts(omniServices, input));
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/omni/highlight-motion") {
          requireJsonWrite(request, new URL(baseUrl).origin);
          const input = z.object({
            text: z.string().min(1).max(1_000),
            startSec: z.number().nonnegative().optional(),
            durationSec: z.number().positive().max(60).optional(),
            preferredComponentId: z.string().max(80).optional(),
            layout: z.enum(["side-card", "center-hero", "bottom-banner"]).optional(),
            customProps: z.record(z.string(), z.string()).optional(),
          }).strict().parse(await readJson(request));
          sendJson(response, 200, await generateHighlightMotionCard(omniServices, input));
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/omni/viral-dna") {
          requireJsonWrite(request, new URL(baseUrl).origin);
          const input = z.discriminatedUnion("action", [
            z.object({ action: z.literal("extract"), videoPath: z.string().min(1).max(1_024), customName: z.string().max(120).optional() }).strict(),
            z.object({ action: z.literal("apply"), styleId: z.string().min(1).max(120) }).strict(),
          ]).parse(await readJson(request));
          if (input.action === "extract") {
            sendJson(response, 200, { ok: true, profile: await extractViralDnaFromVideo(omniServices, input.videoPath, input.customName) });
          } else {
            sendJson(response, 200, await applyViralDnaToProject(omniServices, input.styleId));
          }
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/omni/dropoff-sim") {
          requireJsonWrite(request, new URL(baseUrl).origin);
          sendJson(response, 200, await simulateAudienceDropoff(omniServices));
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/omni/dropoff-fix") {
          requireJsonWrite(request, new URL(baseUrl).origin);
          const input = z.object({
            fixAction: z.enum(["prepend_hook", "inject_broll_card"]),
            startSec: z.number().nonnegative(),
            hookText: z.string().max(200).optional(),
          }).strict().parse(await readJson(request));
          sendJson(response, 200, await applyDropoffQuickFix(omniServices, input));
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/omni/publish-pack") {
          requireJsonWrite(request, new URL(baseUrl).origin);
          const input = z.object({ topicHint: z.string().max(200).optional() }).strict().parse(await readJson(request));
          sendJson(response, 200, await generateOmniPublishPack(omniServices, input));
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/omni/ingest-recording") {
          requireJsonWrite(request, new URL(baseUrl).origin);
          const input = z.object({
            screenFile: z.string().max(1_024).optional(),
            cameraFile: z.string().max(1_024).optional(),
            durationMs: z.number().positive().max(24 * 60 * 60 * 1000).optional(),
            clapsSec: z.array(z.number().nonnegative()).max(200).optional(),
            clicksSec: z.array(z.number().nonnegative()).max(500).optional(),
            zoomPoints: z.array(z.object({
              sec: z.number().nonnegative(),
              x: z.number().min(0).max(1),
              y: z.number().min(0).max(1),
              zoom: z.number().min(1.2).max(4.5).optional(),
              durationSec: z.number().min(0.6).max(12).optional(),
            })).max(200).optional(),
            camPosition: z.enum(["bl", "br", "tl", "tr"]).optional(),
            camShape: z.enum(["circle", "rect"]).optional(),
            camMirror: z.boolean().optional(),
            replaceDuration: z.boolean().optional(),
          }).strict().parse(await readJson(request));
          sendJson(response, 200, await ingestMultiTrackRecording(omniServices, input));
          return;
        }
        if (request.method === "POST" && url.pathname === "/api/omni/auto-recipe") {
          requireJsonWrite(request, new URL(baseUrl).origin);
          const input = z.object({
            recipeId: z.enum(["talking_head", "screen_tutorial", "viral_highlight"]),
          }).strict().parse(await readJson(request));
          const recipeRes = await withAiSession(
            "AI 剪辑助手",
            "正在按一键配方自动编排时间轴…",
            () => runAutoEditRecipe(omniServices, input.recipeId),
          );
          sendJson(response, 200, recipeRes);
          return;
        }
      }
      if (request.method === "GET" && url.pathname === "/api/covers") {
        const proj = await store.load().catch(() => null);
        sendJson(response, 200, await discoverProjectCovers(projectDir, proj?.metadata?.title ?? ""));
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/covers/file") {
        const ratio = (url.searchParams.get("ratio") === "4:3" ? "4:3" : "3:4") as CoverRatio;
        const state = await discoverProjectCovers(projectDir);
        const rec = ratio === "4:3" ? state.landscape4x3 : state.portrait3x4;
        if (!rec) throw new DomainError("COVER_NOT_FOUND", `尚未生成 ${ratio} 封面。`);
        const mime = contentTypes[path.extname(rec.absolutePath).toLowerCase()] ?? "image/png";
        await streamFileWithRange(request, response, rec.absolutePath, mime, "no-store");
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/covers/generate") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          title: z.string().max(80).optional(),
          highlight: z.string().max(80).optional(),
          badge: z.string().max(40).optional(),
          timeSec: z.number().nonnegative().optional(),
        }).strict().parse(await readJson(request));
        const omniServices: OmniServices = {
          projectDir,
          store,
          artifacts,
          markerStore,
          cutSuggestionStore,
          reviewStore,
          notify: (ev, payload) => {
            for (const client of eventClients) client.write(`event: ${ev}\ndata: ${JSON.stringify(payload)}\n\n`);
          },
        };
        sendJson(response, 200, await generateDualCovers(omniServices, input));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/covers/ai-edit") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          instruction: z.string().min(1).max(2_000),
          refImagePath: z.string().max(1_024).optional(),
          title: z.string().max(80).optional(),
          highlight: z.string().max(80).optional(),
          badge: z.string().max(40).optional(),
          timeSec: z.number().nonnegative().optional(),
        }).strict().parse(await readJson(request));
        const omniServices: OmniServices = {
          projectDir,
          store,
          artifacts,
          markerStore,
          cutSuggestionStore,
          reviewStore,
          notify: (ev, payload) => {
            for (const client of eventClients) client.write(`event: ${ev}\ndata: ${JSON.stringify(payload)}\n\n`);
          },
        };
        sendJson(response, 200, await aiEditDualCovers(omniServices, input));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/covers/upload") {
        requireLocalWrite(request, new URL(baseUrl).origin);
        const ratio = (url.searchParams.get("ratio") === "4:3" ? "4:3" : "3:4") as CoverRatio;
        const name = url.searchParams.get("name") ?? (ratio === "4:3" ? "cover_4x3.png" : "cover_3x4.png");
        const chunks: Buffer[] = [];
        let total = 0;
        const MAX_COVER_BYTES = 25 * 1024 * 1024;
        await new Promise<void>((resolve, reject) => {
          request.on("data", (chunk: Buffer) => {
            total += chunk.length;
            if (total > MAX_COVER_BYTES) {
              reject(new DomainError("UPLOAD_TOO_LARGE", "封面图片不能超过 25MB。"));
              return;
            }
            chunks.push(chunk);
          });
          request.on("end", () => resolve());
          request.on("error", reject);
        });
        const state = await saveManualCover(projectDir, ratio, name, Buffer.concat(chunks));
        for (const client of eventClients) client.write(`event: covers\ndata: ${JSON.stringify({ updatedAt: state.updatedAt })}\n\n`);
        sendJson(response, 200, state);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/matrix/send") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          title: z.string().max(120).optional(),
          body: z.string().max(4_000).optional(),
          tags: z.array(z.string().max(40)).max(15).optional(),
          autoGenerateCovers: z.boolean().optional(),
        }).strict().parse(await readJson(request));
        const omniServices: OmniServices = {
          projectDir,
          store,
          artifacts,
          markerStore,
          cutSuggestionStore,
          reviewStore,
          notify: (ev, payload) => {
            for (const client of eventClients) client.write(`event: ${ev}\ndata: ${JSON.stringify(payload)}\n\n`);
          },
        };
        sendJson(response, 200, await sendPackageToMatrix(omniServices, input));
        return;
      }
      if (request.method === "GET" && (url.pathname === "/api/export/fcpxml" || url.pathname === "/api/export/openfilm-html")) {
        const resolved = await artifacts.load();
        if (!resolved?.artifact) throw new DomainError("ARTIFACT_NOT_FOUND", "当前工程尚未生成可编辑工程快照。");
        const project = await store.load();
        const isFcpxml = url.pathname.endsWith("/fcpxml");
        const content = isFcpxml
          ? exportArtifactToFcpxml({
              artifact: resolved.artifact,
              project,
              projectDir,
              markers: await markerStore.load(),
            })
          : exportArtifactToOpenFilmHtml({ artifact: resolved.artifact, project });
        const fileName = isFcpxml ? `${resolved.artifact.artifactId}.fcpxml` : "film.html";
        if (url.searchParams.get("download") === "1") {
          response.writeHead(200, {
            "content-type": isFcpxml ? "application/xml; charset=utf-8" : "text/html; charset=utf-8",
            "content-disposition": `attachment; filename="${encodeURIComponent(fileName)}"`,
            "cache-control": "no-store",
            "x-content-type-options": "nosniff",
          });
          response.end(content);
          return;
        }
        sendJson(response, 200, { fileName, content });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/ai-trace") {
        const tracePath = assertPathInside(projectDir, path.join(projectDir, ".visualhyper", "ai-trace.json"));
        let events: unknown[] = [];
        if (existsSync(tracePath)) {
          try {
            const parsed = JSON.parse(await readFile(tracePath, "utf8"));
            if (Array.isArray(parsed)) events = parsed;
          } catch {
            events = [];
          }
        }
        sendJson(response, 200, { events });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/ai-trace") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const payload = z.object({
          code: z.string().min(1).max(128),
          log: z.string().min(1).max(2_000),
          tag: z.string().min(1).max(64),
          color: z.string().max(32).default("#38BDF8"),
          agent: z.string().max(64).optional(),
          action: z.string().max(32).optional(),
          label: z.string().max(160).optional(),
          layerId: z.string().max(128).optional(),
          trackId: z.string().max(128).optional(),
          progress: z.number().min(0).max(100).optional(),
        }).strict().parse(await readJson(request));
        const event = { id: `tr-${Date.now().toString(36)}-${randomUUID().slice(0, 4)}`, at: new Date().toISOString(), ...payload };
        const traceDir = assertPathInside(projectDir, path.join(projectDir, ".visualhyper"));
        const tracePath = assertPathInside(traceDir, path.join(traceDir, "ai-trace.json"));
        traceWriteQueue = traceWriteQueue.catch(() => undefined).then(async () => {
          await mkdir(traceDir, { recursive: true });
          let existing: unknown[] = [];
          if (existsSync(tracePath)) {
            try {
              const parsed = JSON.parse(await readFile(tracePath, "utf8"));
              if (Array.isArray(parsed)) existing = parsed;
            } catch {
              existing = [];
            }
          }
          existing.push(event);
          const temp = `${tracePath}.${process.pid}.${Date.now()}.tmp`;
          await writeFile(temp, JSON.stringify(existing.slice(-120), null, 2), { encoding: "utf8", flag: "wx" });
          try {
            await rename(temp, tracePath);
          } catch (error) {
            await unlink(temp).catch(() => undefined);
            throw error;
          }
        });
        await traceWriteQueue;
        for (const client of eventClients) client.write(`event: ai-trace\ndata: ${JSON.stringify(event)}\n\n`);
        sendJson(response, 201, { ok: true, event });
        return;
      }
      if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/api/assets/file") {
        const assetId = url.searchParams.get("id") ?? "";
        const project = await store.load();
        const asset = project.assets.find((item) => item.id === assetId);
        if (!asset) throw new DomainError("ASSET_NOT_FOUND", "Asset was not found.");
        const assetFile = assertPathInside(projectDir, path.join(projectDir, asset.relativePath));
        const mime = asset.mimeType || contentTypes[path.extname(assetFile).toLowerCase()] || "application/octet-stream";
        await streamFileWithRange(request, response, assetFile, mime);
        return;
      }
      if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/api/assets/thumb") {
        const assetId = url.searchParams.get("id") ?? "";
        const project = await store.load();
        const asset = project.assets.find((item) => item.id === assetId);
        if (!asset) throw new DomainError("ASSET_NOT_FOUND", "Asset was not found.");
        const assetFile = assertPathInside(projectDir, path.join(projectDir, asset.relativePath));
        if (asset.kind === "image") {
          const mime = asset.mimeType || contentTypes[path.extname(assetFile).toLowerCase()] || "image/png";
          await streamFileWithRange(request, response, assetFile, mime, "private, max-age=86400");
          return;
        }
        if (asset.kind !== "video") {
          sendJson(response, 404, { error: "Thumbnail is only supported for video and image assets." });
          return;
        }
        const safeId = asset.id.replace(/[^a-zA-Z0-9._-]/g, "_");
        const thumbDir = assertPathInside(projectDir, path.join(projectDir, ".visualhyper", "thumbs"));
        const thumbFile = assertPathInside(thumbDir, path.join(thumbDir, `${safeId}.jpg`));
        const existingInfo = await stat(thumbFile).catch(() => null);
        if (!existingInfo?.isFile() || existingInfo.size === 0) {
          let pending = thumbInFlight.get(safeId);
          if (!pending) {
            pending = (async () => {
              await mkdir(thumbDir, { recursive: true });
              const tmpOut = `${thumbFile}.${process.pid}.${Date.now()}.tmp.jpg`;
              const ffBin = ffmpegExecutable();
              const tryExtract = async (seekSec: string) => runCommand(
                ffBin,
                ["-hide_banner", "-loglevel", "error", "-y", "-ss", seekSec, "-i", assetFile, "-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "5", tmpOut],
                { cwd: projectDir, maxOutputBytes: 256 * 1024 },
              );
              let res = await tryExtract("0.4").catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
              let tmpStat = await stat(tmpOut).catch(() => null);
              if (res.exitCode !== 0 || !tmpStat?.isFile() || tmpStat.size === 0) {
                res = await tryExtract("0").catch(() => ({ exitCode: 1, stdout: "", stderr: "" }));
                tmpStat = await stat(tmpOut).catch(() => null);
              }
              if (res.exitCode === 0 && tmpStat?.isFile() && tmpStat.size > 0) {
                await rename(tmpOut, thumbFile).catch(async () => {
                  await unlink(tmpOut).catch(() => undefined);
                });
                return thumbFile;
              }
              await unlink(tmpOut).catch(() => undefined);
              return null;
            })().finally(() => {
              thumbInFlight.delete(safeId);
            });
            thumbInFlight.set(safeId, pending);
          }
          const created = await pending;
          if (!created) {
            sendJson(response, 404, { error: "Could not extract video thumbnail." });
            return;
          }
        }
        await streamFileWithRange(request, response, thumbFile, "image/jpeg", "private, max-age=86400");
        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/media/")) {
        const rel = decodeURIComponent(url.pathname.slice(1));
        const mediaRoot = path.join(projectDir, "media");
        const mediaFile = assertPathInside(mediaRoot, path.join(projectDir, rel));
        const mime = contentTypes[path.extname(mediaFile).toLowerCase()] ?? "application/octet-stream";
        await streamFileWithRange(request, response, mediaFile, mime, "no-cache");
        return;
      }
      if (request.method === "GET" && (url.pathname === "/api/showcase/videos" || url.pathname === "/api/showcase/stream")) {
        const showcaseRoots = [
          ...(process.env.KANVIS_SHOWCASE_ROOT?.split(path.delimiter).map((dir) => dir.trim()).filter(Boolean) ?? []),
          path.resolve(projectDir, "outputs"),
          path.resolve(projectDir, "renders"),
        ].filter((dir): dir is string => typeof dir === "string" && dir.length > 0 && existsSync(dir));

        type ShowcaseItem = { id: string; name: string; folder: string; absPath: string; sizeMb: number; mtimeMs: number; aspect: "landscape" | "portrait" };
        const found: ShowcaseItem[] = [];
        for (const rootDir of showcaseRoots) {
          const entries = await readdir(rootDir, { withFileTypes: true }).catch(() => []);
          for (const entry of entries) {
            if (entry.isFile() && entry.name.toLowerCase().endsWith(".mp4")) {
              const absPath = path.join(rootDir, entry.name);
              const info = await stat(absPath).catch(() => null);
              if (info && info.size > 50_000) {
                const isPort = /1080x1920|竖屏|竖版|9x16/i.test(entry.name);
                found.push({
                  id: Buffer.from(absPath, "utf8").toString("base64url"),
                  name: entry.name,
                  folder: path.basename(rootDir),
                  absPath,
                  sizeMb: Number((info.size / 1_048_576).toFixed(1)),
                  mtimeMs: info.mtimeMs,
                  aspect: isPort ? "portrait" : "landscape",
                });
              }
            } else if (entry.isDirectory()) {
              const subDir = path.join(rootDir, entry.name);
              const subEntries = await readdir(subDir, { withFileTypes: true }).catch(() => []);
              for (const sub of subEntries) {
                if (sub.isFile() && sub.name.toLowerCase().endsWith(".mp4")) {
                  const absPath = path.join(subDir, sub.name);
                  const info = await stat(absPath).catch(() => null);
                  if (info && info.size > 50_000) {
                    const isPort = /1080x1920|竖屏|竖版|9x16/i.test(sub.name);
                    found.push({
                      id: Buffer.from(absPath, "utf8").toString("base64url"),
                      name: sub.name,
                      folder: entry.name,
                      absPath,
                      sizeMb: Number((info.size / 1_048_576).toFixed(1)),
                      mtimeMs: info.mtimeMs,
                      aspect: isPort ? "portrait" : "landscape",
                    });
                  }
                }
              }
            }
          }
        }
        found.sort((a, b) => {
          const pri = (name: string) =>
            /宣传V3_数字人动态编排/i.test(name) ? 8
              : /动效工作台V3_50特效全览宣传片/i.test(name) ? 7
              : /50特效与调用教程/i.test(name) ? 6
              : /50大口播高级动效/i.test(name) ? 5
              : /AI自动剪辑过程演示/i.test(name) ? 4
              : /Codex自动剪辑5个Skill|装完这5个Skill.*Codex/i.test(name) ? 3
              : /WorkBuddy操控微信.*横屏/i.test(name) ? 2
              : /WorkBuddy操控微信/i.test(name) ? 1 : 0;
          const aPri = pri(a.name);
          const bPri = pri(b.name);
          if (aPri !== bPri) return bPri - aPri;
          return b.mtimeMs - a.mtimeMs;
        });
        const unique = found.filter((item, idx, arr) => arr.findIndex((x) => x.absPath === item.absPath) === idx).slice(0, 20);

        if (url.pathname === "/api/showcase/videos") {
          sendJson(response, 200, {
            videos: unique.map(({ id, name, folder, sizeMb, aspect }) => ({
              id,
              name,
              folder,
              sizeMb,
              aspect,
              url: `/api/showcase/stream?id=${encodeURIComponent(id)}`,
            })),
          });
          return;
        }

        const reqId = url.searchParams.get("id") ?? "";
        const target = unique.find((item) => item.id === reqId);
        if (!target) throw new DomainError("ASSET_NOT_FOUND", "Showcase video not found.");
        const info = await stat(target.absPath);
        const range = request.headers.range;
        if (range) {
          const match = /^bytes=(\d*)-(\d*)$/.exec(range);
          if (!match) throw new DomainError("INVALID_RANGE", "Invalid media byte range.");
          const start = match[1] ? Number(match[1]) : 0;
          const end = match[2] ? Math.min(Number(match[2]), info.size - 1) : info.size - 1;
          if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || start >= info.size) {
            response.writeHead(416, { "content-range": `bytes */${info.size}` });
            response.end();
            return;
          }
          response.writeHead(206, {
            "content-type": "video/mp4",
            "content-range": `bytes ${start}-${end}/${info.size}`,
            "accept-ranges": "bytes",
            "content-length": end - start + 1,
            "cache-control": "private, max-age=3600",
          });
          createReadStream(target.absPath, { start, end }).pipe(response);
        } else {
          response.writeHead(200, {
            "content-type": "video/mp4",
            "content-length": info.size,
            "accept-ranges": "bytes",
            "cache-control": "private, max-age=3600",
          });
          createReadStream(target.absPath).pipe(response);
        }
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/showcase/export") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          visualMode: z.enum(["beams", "fusion", "swarm"]).default("beams"),
          speed: z.number().min(0.5).max(4).default(1),
          videoUrl: z.string().max(2_048).default(""),
          durationSec: z.number().min(4).max(60).optional(),
          fps: z.number().int().min(15).max(60).optional(),
          width: z.number().int().min(640).max(3840).optional(),
          height: z.number().int().min(360).max(2160).optional(),
        }).strict().parse(await readJson(request));
        const job = startShowcaseExport({
          baseUrl,
          projectDir,
          ...input,
        });
        sendJson(response, 202, { job });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/showcase/export/status") {
        const jobId = url.searchParams.get("jobId") ?? "";
        const job = getShowcaseExportJob(jobId);
        if (!job) throw new DomainError("JOB_NOT_FOUND", `Showcase export job not found: ${jobId}`);
        sendJson(response, 200, { job });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/showcase/export/file") {
        const name = path.basename(url.searchParams.get("name") ?? "");
        if (!name || !name.toLowerCase().endsWith(".mp4")) {
          throw new DomainError("INVALID_FILE_NAME", "Invalid showcase MP4 file name.");
        }
        const target = assertPathInside(path.join(projectDir, "renders"), path.join(projectDir, "renders", name));
        const info = await stat(target);
        response.writeHead(200, {
          "content-type": "video/mp4",
          "content-length": info.size,
          "content-disposition": `attachment; filename="${encodeURIComponent(name)}"`,
          "cache-control": "no-store",
        });
        createReadStream(target).pipe(response);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/render") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          quality: z.enum(["draft", "standard", "high"]).default("standard"),
          format: z.enum(["mp4", "webm", "gif", "prores", "webm-alpha", "prores-alpha"]).default("mp4"),
        }).strict().parse(await readJson(request));
        const job = await renderJobs.start(input.quality, input.format);
        sendJson(response, 202, { job });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/preview") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        await readJson(request);
        const resolved = await artifacts.load();
        if (!resolved?.artifact.capabilities.preview) throw new DomainError("PREVIEW_UNAVAILABLE", "This video project does not support preview.");
        sendJson(response, 200, { preview: await previews.start(resolved.engineProjectDir) });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/artifact/parameter") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          baseRevision: z.number().int().nonnegative(),
          parameterId: z.string().min(1),
          value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
        }).strict().parse(await readJson(request));
        sendJson(response, 200, { artifact: await artifacts.updateParameter(input) });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/artifact/quality-ignore") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          baseRevision: z.number().int().nonnegative(),
          issueKey: z.string().min(1).max(256),
          ignored: z.boolean(),
        }).strict().parse(await readJson(request));
        sendJson(response, 200, { artifact: await artifacts.setQualityIssueIgnored(input) });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/artifact/layer") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          baseRevision: z.number().int().nonnegative(),
          layerId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
          patch: editableLayerPatchSchema,
        }).strict().parse(await readJson(request));
        const artifact = await artifacts.updateLayer(input);
        syncUiOwnedArtifact(artifact.artifact as unknown as { editRevision: number; editableLayers: Array<Record<string, unknown>> });
        const engineHtmlPatched = await artifacts.synchronizeGeneratedOverlay(await store.load());
        sendJson(response, 200, { artifact: { ...artifact, engineHtmlPatched: artifact.engineHtmlPatched || engineHtmlPatched } });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/artifact/layer/split") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          baseRevision: z.number().int().nonnegative(),
          layerId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
          splitFrame: z.number().int().nonnegative(),
        }).strict().parse(await readJson(request));
        const artifact = await artifacts.splitLayer(input);
        syncUiOwnedArtifact(artifact.artifact as unknown as { editRevision: number; editableLayers: Array<Record<string, unknown>> });
        const engineHtmlPatched = await artifacts.synchronizeGeneratedOverlay(await store.load());
        sendJson(response, 200, { artifact: { ...artifact, engineHtmlPatched: artifact.engineHtmlPatched || engineHtmlPatched } });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/artifact/layer/delete") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          baseRevision: z.number().int().nonnegative(),
          layerId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
        }).strict().parse(await readJson(request));
        const artifact = await artifacts.deleteLayer(input);
        syncUiOwnedArtifact(artifact.artifact as unknown as { editRevision: number; editableLayers: Array<Record<string, unknown>> });
        const engineHtmlPatched = await artifacts.synchronizeGeneratedOverlay(await store.load());
        sendJson(response, 200, { artifact: { ...artifact, engineHtmlPatched: artifact.engineHtmlPatched || engineHtmlPatched } });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/artifact/layers") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          baseRevision: z.number().int().nonnegative(),
          layer: z.object({
            id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/),
            name: z.string().min(1).max(160).optional(),
            kind: z.enum(["video", "audio", "image", "text", "caption", "shape", "motion-graphic", "motion-component"]),
            assetId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/).optional(),
            text: z.string().max(20_000).optional(),
            textStyle: z.object({
              fontFamily: z.string().min(1).max(200).optional(),
              fontSize: z.number().finite().min(8).max(400).optional(),
              fontWeight: z.number().int().min(100).max(900).optional(),
              color: z.string().min(1).max(64).optional(),
              backgroundColor: z.string().min(1).max(64).optional(),
              textAlign: z.enum(["left", "center", "right"]).optional(),
            }).strict().optional(),
            startFrame: z.number().int().nonnegative(),
            durationFrames: z.number().int().positive(),
            x: z.number().finite(),
            y: z.number().finite(),
            width: z.number().finite().nonnegative(),
            height: z.number().finite().nonnegative(),
            rotation: z.number().finite().default(0),
            opacity: z.number().finite().min(0).max(1).default(1),
            visible: z.boolean().default(true),
            locked: z.boolean().default(false),
            borderRadius: z.string().max(40).optional(),
            objectFit: z.enum(["contain", "cover", "fill"]).optional(),
            objectPosition: z.string().max(40).optional(),
            componentId: z.string().min(1).max(80).optional(),
            motionProps: z.record(z.string(), z.unknown()).optional(),
            backgroundOpacity: z.number().finite().min(0).max(1).optional(),
          }).strict(),
        }).strict().parse(await readJson(request));
        const artifact = await artifacts.addLayer(input);
        syncUiOwnedArtifact(artifact.artifact as unknown as { editRevision: number; editableLayers: Array<Record<string, unknown>> });
        const engineHtmlPatched = await artifacts.synchronizeGeneratedOverlay(await store.load());
        sendJson(response, 200, { artifact: { ...artifact, engineHtmlPatched: artifact.engineHtmlPatched || engineHtmlPatched } });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/artifact/batch") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({
          baseRevision: z.number().int().nonnegative(),
          label: z.string().min(1).max(200).optional(),
          operations: z.array(artifactBatchOperationSchema).min(1).max(100),
        }).strict().parse(await readJson(request));
        const artifact = await artifacts.applyBatch(input);
        syncUiOwnedArtifact(artifact.artifact as unknown as { editRevision: number; editableLayers: Array<Record<string, unknown>> });
        const engineHtmlPatched = await artifacts.synchronizeGeneratedOverlay(await store.load());
        sendJson(response, 200, { artifact: { ...artifact, engineHtmlPatched: artifact.engineHtmlPatched || engineHtmlPatched } });
        return;
      }
      if (request.method === "POST" && (url.pathname === "/api/artifact/undo" || url.pathname === "/api/artifact/redo")) {
        requireJsonWrite(request, new URL(baseUrl).origin);
        await readJson(request);
        const artifact = url.pathname.endsWith("undo") ? await artifacts.undoEdit() : await artifacts.redoEdit();
        syncUiOwnedArtifact(artifact.artifact as unknown as { editRevision: number; editableLayers: Array<Record<string, unknown>> });
        const engineHtmlPatched = await artifacts.synchronizeGeneratedOverlay(await store.load());
        sendJson(response, 200, { artifact: { ...artifact, engineHtmlPatched: artifact.engineHtmlPatched || engineHtmlPatched } });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/render/cancel") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const input = z.object({ jobId: z.string().min(1) }).strict().parse(await readJson(request));
        const canceled = await renderJobs.cancel(input.jobId);
        if (!canceled) throw new DomainError("JOB_NOT_RUNNING", `Render job is not running: ${input.jobId}`);
        sendJson(response, 202, { canceled: true, jobId: input.jobId });
        return;
      }
      if (request.method === "POST" && (url.pathname === "/api/undo" || url.pathname === "/api/redo")) {
        requireJsonWrite(request, new URL(baseUrl).origin);
        await readJson(request);
        const project = url.pathname.endsWith("undo") ? await store.undo() : await store.redo();
        await artifacts.markRenderDirty();
        for (const client of eventClients) client.write(`event: project\ndata: ${JSON.stringify({ revision: project.revision })}\n\n`);
        sendJson(response, 200, project);
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/shutdown") {
        requireJsonWrite(request, new URL(baseUrl).origin);
        const body = await readJson(request) as { instanceId?: string };
        if (body.instanceId !== instanceId) throw new DomainError("INSTANCE_CHANGED", "Server instance changed; refresh status before stopping it.");
        sendJson(response, 200, { ok: true });
        setTimeout(() => server.close(), 25);
        return;
      }
      if (request.method === "GET") {
        await serveStatic(response, uiDir, url.pathname, mediaOrigin);
        return;
      }
      sendJson(response, 405, { error: "Method not allowed" });
    } catch (error) {
      const status = error instanceof RevisionConflictError ? 409
        : error instanceof DomainError && error.statusCode ? error.statusCode
          : error instanceof DomainError && error.code === "RENDER_IN_PROGRESS" ? 409
            : error instanceof DomainError && (error.code === "REQUEST_TOO_LARGE" || error.code === "UPLOAD_TOO_LARGE") ? 413
              : error instanceof DomainError && error.code === "UNSUPPORTED_MEDIA_TYPE" ? 415
                : error instanceof DomainError && ["INVALID_ORIGIN", "INVALID_FETCH_SITE"].includes(error.code) ? 403
                  : 400;
      sendJson(response, status, {
        error: error instanceof Error ? error.message : "Unknown server error",
        code: error instanceof DomainError ? error.code : "BAD_REQUEST",
      });
    }
  });

  // Local-only workbench server: disable Node's default 5-minute requestTimeout
  // so multi-GB media uploads and long local operations are never aborted mid-stream.
  server.requestTimeout = 0;

  // When no port is provided, bind to port 0 and let the OS pick a free port.
  // This lets multiple Kanvis Studio panels run side-by-side (one per project)
  // without EADDRINUSE collisions on the previously hard-coded 3000.
  // The actual port is read back from server.address() below and persisted
  // into runtime.json, so callers (MCP tool, UI, Codex Browser) still resolve
  // the correct URL for each project instance.
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  await new Promise<void>((resolve) => {
    mediaServer.once("error", () => resolve());
    mediaServer.listen(0, "127.0.0.1", () => {
      const mAddr = mediaServer.address();
      if (mAddr && typeof mAddr !== "string") {
        mediaOrigin = `http://127.0.0.1:${mAddr.port}`;
      }
      resolve();
    });
  });
  // 启动时即以当前工程快照初始化 lastDiffedRevision，确保外部 Agent 的第 1 次编辑也能立刻触发多光标与蓝框轨迹
  const bootArtifact = await artifacts.load().catch(() => null);
  if (bootArtifact?.artifact) {
    lastDiffedRevision = bootArtifact.artifact.editRevision;
    lastDiffedLayers = toLayerSnapMap(bootArtifact.artifact as unknown as { editableLayers: Array<Record<string, unknown>> });
  } else {
    lastDiffedRevision = 0;
  }

  await artifactWatcher.start();
  await collabBridge.start();

  // 监听 .visualhyper/reviews.json 外部变更（如 Antigravity / Claude / Codex 通过 Stdio MCP 回写批注状态）→ 实时推 SSE 刷新画布图钉
  let reviewsWatcher: FSWatcher | null = null;
  let reviewsWatchTimer: NodeJS.Timeout | null = null;
  try {
    const vhDir = path.join(projectDir, ".visualhyper");
    await mkdir(vhDir, { recursive: true });
    reviewsWatcher = watch(vhDir, (_eventType, filename) => {
      if (filename && !String(filename).includes("reviews.json")) return;
      if (reviewsWatchTimer) clearTimeout(reviewsWatchTimer);
      reviewsWatchTimer = setTimeout(() => {
        reviewsWatchTimer = null;
        void reviewStore.load().then((st) => {
          broadcastSse("reviews", { count: st.threads.length, external: true });
        }).catch(() => undefined);
      }, 160);
    });
  } catch {
    /* ignore watch error */
  }
  const stopReviewsWatcher = () => {
    if (reviewsWatchTimer) { clearTimeout(reviewsWatchTimer); reviewsWatchTimer = null; }
    if (reviewsWatcher) {
      try { reviewsWatcher.close(); } catch { /* ignore */ }
      reviewsWatcher = null;
    }
  };
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Kanvis Studio server did not receive a TCP address.");
  baseUrl = `http://127.0.0.1:${address.port}/`;
  const runtime: PanelRuntime = {
    pid: process.pid,
    instanceId,
    projectDir,
    projectFile: store.projectFile,
    url: baseUrl,
    startedAt: new Date().toISOString(),
  };
  await writeRuntime(runtime);

  const close = async (): Promise<void> => {
    unsubAsrDownload();
    unsubAsrTranscribe();
    unsubVoiceIsolate();
    stopReviewsWatcher();
    artifactWatcher.stop();
    collabBridge.stop();
    await previews.stop();
    for (const client of eventClients) client.end();
    try { mediaServer.closeAllConnections?.(); mediaServer.close(); } catch { /* ignore */ }
    try { server.closeAllConnections?.(); } catch { /* ignore */ }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await clearRuntime(projectDir, instanceId);
    localPanels.delete(projectDir);
  };
  const handle: PanelHandle = { runtime, reused: false, close };
  server.once("close", () => {
    unsubAsrDownload();
    unsubAsrTranscribe();
    unsubVoiceIsolate();
    stopReviewsWatcher();
    artifactWatcher.stop();
    collabBridge.stop();
    try { mediaServer.close(); } catch { /* ignore */ }
    void previews.stop();
    void clearRuntime(projectDir, instanceId);
    localPanels.delete(projectDir);
  });
  localPanels.set(projectDir, handle);
  return handle;
}

export async function openPanelForProject(options: { projectDir: string; port?: number; uiDir?: string }): Promise<PanelHandle> {
  const projectDir = await canonicalProjectDir(options.projectDir);
  const local = localPanels.get(projectDir);
  if (local) return { ...local, reused: true };
  const runtime = await readRuntime(projectDir);
  if (runtime && await probeRuntime(runtime)) {
    return { runtime, reused: true, close: async () => { await stopPanelForProject(projectDir); } };
  }
  if (runtime) await clearRuntime(projectDir, runtime.instanceId);
  return startPanelServer({ ...options, projectDir });
}

export async function getPanelStatus(projectDirInput: string): Promise<PanelRuntime | null> {
  const projectDir = await canonicalProjectDir(projectDirInput);
  const runtime = await readRuntime(projectDir);
  if (!runtime) return null;
  if (await probeRuntime(runtime)) return runtime;
  await clearRuntime(projectDir, runtime.instanceId);
  return null;
}

export async function stopPanelForProject(projectDirInput: string): Promise<boolean> {
  const projectDir = await canonicalProjectDir(projectDirInput);
  const local = localPanels.get(projectDir);
  if (local) {
    await local.close();
    return true;
  }
  const runtime = await readRuntime(projectDir);
  if (!runtime || !await probeRuntime(runtime)) {
    if (runtime) await clearRuntime(projectDir, runtime.instanceId);
    return false;
  }
  const response = await fetch(new URL("/api/shutdown", runtime.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ instanceId: runtime.instanceId }),
  });
  if (!response.ok) throw new Error(`Kanvis Studio shutdown failed with ${response.status}.`);
  await clearRuntime(projectDir, runtime.instanceId);
  return true;
}
