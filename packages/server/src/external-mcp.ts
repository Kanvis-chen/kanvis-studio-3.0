// Kanvis Video Copyright (c) 2026 Kanvis Chen MIT License

import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import {
  addArtifactLayer,
  applyArtifactBatch,
  applyOperationsInputSchema,
  applyProjectOperations,
  artifactBatchOperationSchema,
  assetRoleSchema,
  captionStyleSchema,
  editableLayerSchema,
  evaluateEditability,
  exportArtifactToFcpxml,
  exportArtifactToOpenFilmHtml,
  MARKER_COLORS,
  MOTION_CATALOG,
} from "@visualhyper/core";
import { z } from "zod";

import { ingestLocalAsset, stagePublishBundle } from "./asset-ingest.js";
import type { ArtifactStore } from "./artifact-store.js";
import {
  batchAddArtifactLayers,
  MCP_EXTERNAL_MCP_INSTRUCTIONS,
  resolveDesktopDraftSettings,
  setProjectCaptionsAndTrack,
} from "./draft-helpers.js";
import type { MarkerStore } from "./marker-store.js";
import type { PreviewManager } from "./preview-manager.js";
import type { ProjectStore } from "./project-store.js";
import { detectLocalRemotionCli, inspectRemotionProject } from "./remotion-intake.js";
import {
  importRemotionCompositionToProject,
  importRemotionNativeToProject,
  renderRemotionPreview,
  syncArtifactRemotionDirtyState,
} from "./remotion-renderer.js";
import type { RenderJobManager } from "./render-job-manager.js";

const SERVER_NAME = "kanvis-studio-external-mcp";
const SERVER_VERSION = "0.2.0";
const PROTOCOL_VERSION = "2025-06-18";
export const EXTERNAL_MCP_PATH = "/api/external-mcp/mcp";
const MAX_BODY_BYTES = 2 * 1024 * 1024;

export type ExternalMcpContext = {
  projectStore: ProjectStore;
  artifactStore: ArtifactStore;
  markerStore?: MarkerStore;
  previewManager: PreviewManager;
  renderJobManager: RenderJobManager;
  panelUrl: string;
};

type JsonRpcId = string | number | null;
type JsonRpcRequest = {
  jsonrpc: "2.0";
  id?: JsonRpcId;
  method: string;
  params?: unknown;
};
type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

type McpToolResult = {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: unknown;
  isError?: boolean;
};

type McpToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

type McpTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
  handler: (args: Record<string, unknown>, ctx: ExternalMcpContext) => Promise<McpToolResult>;
};

function safeEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a);
  const bBuf = Buffer.from(b);
  if (aBuf.length !== bBuf.length) return false;
  return timingSafeEqual(aBuf, bBuf);
}

export function validateBearerAuth(request: IncomingMessage): boolean {
  const expectedToken = process.env.KANVIS_MCP_TOKEN;
  if (!expectedToken) return false;
  const auth = request.headers.authorization;
  if (!auth || !auth.startsWith("Bearer ")) return false;
  return safeEqual(auth.slice(7), expectedToken);
}

function setCorsHeaders(response: ServerResponse): void {
  response.setHeader("Access-Control-Allow-Origin", "*");
  response.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  response.setHeader("Access-Control-Allow-Headers", "authorization, content-type");
  response.setHeader("Access-Control-Max-Age", "600");
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  response.end(payload);
}

function sendUnauthorized(response: ServerResponse): void {
  sendJson(response, 401, { error: "Unauthorized" });
}

async function readRequestBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    const buffer = Buffer.from(chunk);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) throw new Error(`Request body exceeds ${MAX_BODY_BYTES} bytes.`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function toolResult(text: string, structuredContent?: unknown, isError?: boolean): McpToolResult {
  const result: McpToolResult = { content: [{ type: "text", text }] };
  if (structuredContent !== undefined) result.structuredContent = structuredContent;
  if (isError !== undefined) result.isError = isError;
  return result;
}

const TOOLS: McpTool[] = [
  {
    name: "kanvis_list_projects",
    description:
      "List the Kanvis Studio project currently bound to this panel server. Returns project directory, id, revision, status, title, and panel URL. Always call this first to learn the current revision before applying operations.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async (_args, ctx) => {
      const project = await ctx.projectStore.load();
      return toolResult(
        `Kanvis project ${project.projectId} is at revision ${project.revision} (status: ${project.status}, title: "${project.metadata.title}").`,
        {
          projects: [
            {
              projectDir: ctx.projectStore.projectDir,
              projectFile: ctx.projectStore.projectFile,
              projectId: project.projectId,
              revision: project.revision,
              status: project.status,
              title: project.metadata.title,
              panelUrl: ctx.panelUrl,
            },
          ],
        },
      );
    },
  },
  {
    name: "kanvis_get_artifact",
    description:
      "Read the latest Kanvis video artifact (status, editRevision, sourceRevision, capabilities, editable layers, outputs) without embedding media bytes.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async (_args, ctx) => {
      const resolved = await ctx.artifactStore.load();
      if (!resolved) return toolResult("No Kanvis artifact has been created yet.", { artifact: null });
      return toolResult(
        `Kanvis artifact ${resolved.artifact.artifactId} is ${resolved.artifact.status} (editRevision: ${resolved.artifact.editRevision}, sourceRevision: ${resolved.artifact.sourceRevision}).`,
        { artifact: resolved.artifact },
      );
    },
  },
  {
    name: "kanvis_apply_operations",
    description:
      "Atomically apply a batch of Kanvis Studio ProjectOperations at a known base revision. Use kanvis_list_projects first to read the current revision. Operations are discriminated by 'type': 'scene.move', 'scene.setDuration', 'element.updateTransform', 'text.update', 'caption.update', 'asset.replace', 'project.setStatus'.",
    inputSchema: {
      type: "object",
      properties: {
        baseRevision: { type: "integer", minimum: 0, description: "Current project revision. Get this from kanvis_list_projects." },
        label: { type: "string", maxLength: 200, description: "Optional label for this edit batch." },
        dryRun: { type: "boolean", description: "If true, simulate in memory and return editabilityReport without persisting or incrementing revision." },
        operations: {
          type: "array",
          minItems: 1,
          maxItems: 100,
          items: {
            type: "object",
            description: "Kanvis ProjectOperation. Must include a 'type' field and the fields required by that operation type.",
            required: ["type"],
          },
        },
      },
      required: ["baseRevision", "operations"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: async (args, ctx) => {
      const { dryRun, ...rest } = z.object({ dryRun: z.boolean().optional() }).passthrough().parse(args);
      const input = applyOperationsInputSchema.parse(rest);
      if (dryRun) {
        const current = await ctx.projectStore.load();
        const simulated = applyProjectOperations(current, input).project;
        const resolved = await ctx.artifactStore.load();
        const editabilityReport = evaluateEditability(simulated, resolved?.artifact ?? null, { mode: "warn" });
        return toolResult(
          `Dry-run succeeded for ${input.operations.length} operation(s). Revision unchanged (${current.revision}).`,
          {
            dryRun: true,
            currentRevision: current.revision,
            projectedRevision: simulated.revision,
            operationsCount: input.operations.length,
            editabilityReport,
          },
        );
      }
      const project = await ctx.projectStore.apply(input);
      if (input.operations.some((operation) => operation.type !== "project.setStatus")) await ctx.artifactStore.markRenderDirty();
      return toolResult(
        `Applied ${input.operations.length} operation(s). Current revision: ${project.revision}.`,
        { project, revision: project.revision },
      );
    },
  },
  {
    name: "kanvis_get_preview",
    description:
      "Get the current Kanvis preview URL. Pass start=true to start a preview session if none is running (requires an artifact with preview capability).",
    inputSchema: {
      type: "object",
      properties: {
        start: { type: "boolean", description: "If true and no preview is running, attempt to start one." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async (args, ctx) => {
      const input = z.object({ start: z.boolean().default(false) }).strict().parse(args);
      let session = ctx.previewManager.current();
      if (!session && input.start) {
        const resolved = await ctx.artifactStore.load();
        if (!resolved) throw new Error("No Kanvis artifact is available to preview.");
        if (!resolved.artifact.capabilities.preview) throw new Error("This video project does not support preview.");
        session = await ctx.previewManager.start(resolved.engineProjectDir);
      }
      return toolResult(
        session ? `Preview URL: ${session.url}` : "No preview is running.",
        { preview: session },
      );
    },
  },
  {
    name: "kanvis_start_render",
    description:
      "Start a Kanvis Studio render job at the requested quality. Returns the queued job. Use kanvis_get_artifact to inspect the rendered output later.",
    inputSchema: {
      type: "object",
      properties: {
        quality: { type: "string", enum: ["draft", "standard", "high"], description: "Render quality. Defaults to 'standard' for fast delivery." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: async (args, ctx) => {
      const input = z.object({ quality: z.enum(["draft", "standard", "high"]).default("standard") }).strict().parse(args);
      const job = await ctx.renderJobManager.start(input.quality);
      return toolResult(`Kanvis render ${job.id} is queued.`, { job });
    },
  },
  {
    name: "kanvis_batch_edit_layers",
    description:
      "Atomically apply one or more editableLayer mutations (update_layer, split_layer, delete_layer) at a known artifact editRevision, collapsed into a single undo step.",
    inputSchema: {
      type: "object",
      properties: {
        baseRevision: { type: "integer", minimum: 0, description: "Current artifact.editRevision from kanvis_get_artifact." },
        label: { type: "string", maxLength: 200, description: "Optional human-readable label for the undo history." },
        dryRun: { type: "boolean", description: "If true, simulate in memory and return editabilityReport without persisting." },
        operations: {
          type: "array",
          minItems: 1,
          maxItems: 100,
          items: { type: "object", required: ["type"] },
        },
      },
      required: ["baseRevision", "operations"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: async (args, ctx) => {
      const input = z.object({
        baseRevision: z.number().int().nonnegative(),
        label: z.string().min(1).max(200).optional(),
        dryRun: z.boolean().optional(),
        operations: z.array(artifactBatchOperationSchema).min(1).max(100),
      }).strict().parse(args);
      if (input.dryRun) {
        const current = await ctx.artifactStore.load();
        if (!current) throw new Error("No Kanvis artifact is available to simulate.");
        const simulated = syncArtifactRemotionDirtyState(applyArtifactBatch({ artifact: current.artifact, baseRevision: input.baseRevision, label: input.label, operations: input.operations }));
        const project = await ctx.projectStore.load();
        const editabilityReport = evaluateEditability(project, simulated, { mode: "warn" });
        return toolResult(
          `Dry-run succeeded for ${input.operations.length} layer operation(s). editRevision unchanged (${current.artifact.editRevision}).`,
          {
            dryRun: true,
            currentEditRevision: current.artifact.editRevision,
            projectedEditRevision: simulated.editRevision,
            operationsCount: input.operations.length,
            editabilityReport,
          },
        );
      }
      const resolved = await ctx.artifactStore.applyBatch({
        baseRevision: input.baseRevision,
        label: input.label,
        operations: input.operations,
      });
      await ctx.artifactStore.synchronizeGeneratedOverlay(await ctx.projectStore.load());
      return toolResult(
        `Applied ${input.operations.length} layer edit(s) as one undoable revision (${resolved.artifact.editRevision}).`,
        { artifact: resolved.artifact, editRevision: resolved.artifact.editRevision },
      );
    },
  },
  {
    name: "kanvis_add_layer",
    description: "Add a new layer (text, image, video, audio, caption, or motion-component) to the artifact timeline.",
    inputSchema: {
      type: "object",
      properties: {
        baseRevision: { type: "integer", minimum: 0 },
        dryRun: { type: "boolean", description: "If true, simulate in memory and return editabilityReport without persisting." },
        layer: { type: "object", required: ["id", "kind", "startFrame", "durationFrames", "x", "y", "width", "height", "rotation", "opacity", "visible", "locked"] },
      },
      required: ["baseRevision", "layer"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: async (args, ctx) => {
      const addableLayerSchema = editableLayerSchema.omit({ allowedEdits: true, deleted: true });
      const input = z.object({
        baseRevision: z.number().int().nonnegative(),
        dryRun: z.boolean().optional(),
        layer: addableLayerSchema,
      }).strict().parse(args);
      if (input.dryRun) {
        const current = await ctx.artifactStore.load();
        if (!current) throw new Error("No Kanvis artifact is available to simulate.");
        const simulated = syncArtifactRemotionDirtyState(addArtifactLayer({ artifact: current.artifact, baseRevision: input.baseRevision, layer: input.layer }));
        const project = await ctx.projectStore.load();
        const editabilityReport = evaluateEditability(project, simulated, { mode: "warn" });
        return toolResult(
          `Dry-run succeeded for adding layer ${input.layer.id}. editRevision unchanged (${current.artifact.editRevision}).`,
          {
            dryRun: true,
            currentEditRevision: current.artifact.editRevision,
            projectedEditRevision: simulated.editRevision,
            layerId: input.layer.id,
            editabilityReport,
          },
        );
      }
      const resolved = await ctx.artifactStore.addLayer({ baseRevision: input.baseRevision, layer: input.layer });
      await ctx.artifactStore.synchronizeGeneratedOverlay(await ctx.projectStore.load());
      return toolResult(`Added layer ${input.layer.id} at editRevision ${resolved.artifact.editRevision}.`, { artifact: resolved.artifact });
    },
  },
  {
    name: "kanvis_undo_artifact",
    description: "Undo the latest artifact edit (including atomic multi-layer batches).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: async (_args, ctx) => {
      const resolved = await ctx.artifactStore.undoEdit();
      await ctx.artifactStore.synchronizeGeneratedOverlay(await ctx.projectStore.load());
      return toolResult(`Undid artifact edit. Current editRevision: ${resolved.artifact.editRevision}.`, { artifact: resolved.artifact });
    },
  },
  {
    name: "kanvis_redo_artifact",
    description: "Redo the latest undone artifact edit.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: async (_args, ctx) => {
      const resolved = await ctx.artifactStore.redoEdit();
      await ctx.artifactStore.synchronizeGeneratedOverlay(await ctx.projectStore.load());
      return toolResult(`Redid artifact edit. Current editRevision: ${resolved.artifact.editRevision}.`, { artifact: resolved.artifact });
    },
  },
  {
    name: "kanvis_list_markers",
    description: "List timeline markers stored in this project (.visualhyper/markers.json).",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async (_args, ctx) => {
      const markers = ctx.markerStore ? await ctx.markerStore.load() : [];
      return toolResult(`Found ${markers.length} timeline marker(s).`, { markers });
    },
  },
  {
    name: "kanvis_set_marker",
    description: "Create, update, or remove a colored marker on the Kanvis Studio timeline.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", minLength: 1, maxLength: 128 },
        frame: { type: "integer", minimum: 0 },
        color: { type: "string", enum: [...MARKER_COLORS] },
        name: { type: "string", maxLength: 120 },
        layerId: { type: "string", maxLength: 128 },
        remove: { type: "boolean", description: "If true, delete the marker matching id." },
      },
      required: ["id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async (args, ctx) => {
      if (!ctx.markerStore) throw new Error("Marker store is unavailable.");
      const input = z.object({
        id: z.string().min(1).max(128),
        frame: z.number().int().nonnegative().optional(),
        color: z.enum(MARKER_COLORS).default("yellow"),
        name: z.string().max(120).optional(),
        layerId: z.string().max(128).optional(),
        remove: z.boolean().default(false),
      }).strict().parse(args);
      if (input.remove) {
        const markers = await ctx.markerStore.remove(input.id);
        return toolResult(`Removed marker ${input.id}.`, { markers });
      }
      if (input.frame === undefined) throw new Error("frame is required when creating or updating a marker.");
      const markers = await ctx.markerStore.upsert({
        id: input.id,
        frame: input.frame,
        color: input.color,
        ...(input.name ? { name: input.name } : {}),
        ...(input.layerId ? { layerId: input.layerId } : {}),
        createdAt: new Date().toISOString(),
      });
      return toolResult(`Saved marker ${input.id} at frame ${input.frame}.`, { markers });
    },
  },
  {
    name: "kanvis_export_interchange",
    description: "Export the current timeline as FCPXML 1.9 (for Final Cut Pro / DaVinci Resolve / Premiere) or OpenFilm film.html protocol.",
    inputSchema: {
      type: "object",
      properties: {
        format: { type: "string", enum: ["fcpxml", "openfilm-html"], description: "Interchange format." },
      },
      required: ["format"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async (args, ctx) => {
      const input = z.object({ format: z.enum(["fcpxml", "openfilm-html"]) }).strict().parse(args);
      const resolved = await ctx.artifactStore.load();
      if (!resolved) throw new Error("No Kanvis artifact is available to export.");
      const project = await ctx.projectStore.load();
      const markers = ctx.markerStore ? await ctx.markerStore.load() : [];
      const content = input.format === "fcpxml"
        ? exportArtifactToFcpxml({ artifact: resolved.artifact, project, projectDir: ctx.projectStore.projectDir, markers })
        : exportArtifactToOpenFilmHtml({ artifact: resolved.artifact, project });
      const fileName = input.format === "fcpxml" ? `${resolved.artifact.artifactId}.fcpxml` : "film.html";
      return toolResult(`Generated ${fileName} (${content.length} chars).`, { format: input.format, fileName, content });
    },
  },
  {
    name: "kanvis_get_capabilities",
    description: "Return Kanvis Studio workbench version, supported engines, BYO Remotion CLI detection status, canvas limits, and editability harness thresholds.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async (_args, ctx) => {
      const cli = detectLocalRemotionCli(ctx.projectStore.projectDir);
      const resolved = await ctx.artifactStore.load();
      const draftSettings = resolveDesktopDraftSettings();
      return toolResult("Kanvis Studio capabilities retrieved.", {
        appVersion: "1.0.14",
        serverVersion: SERVER_VERSION,
        defaultProjectsDir: draftSettings.defaultProjectsDir,
        recentProjectsCount: draftSettings.recentProjectsCount,
        engines: ["native-svg-html", "hyperframes", "byo-remotion-tsx"],
        remotionCli: {
          detected: Boolean(cli.localRemotionBin),
          hasLocalNodeModules: cli.hasLocalNodeModules,
          binPath: cli.localRemotionBin ?? null,
          bundled: false,
        },
        canvasLimits: { maxWidth: 3840, maxHeight: 3840, maxFps: 120, supportedAspects: ["16:9", "9:16", "1:1", "3:4", "4:3"] },
        harnessThresholds: { minCaptionEditableRatio: 0.5, minMotionParamEditableRatio: 0.5, maxBakedLayerRatio: 0.5, safeMarginRatio: 0.045 },
        currentCanvas: resolved?.artifact.canvas ?? null,
      });
    },
  },
  {
    name: "kanvis_list_motion_catalog",
    description: "List built-in MOTION_CATALOG components and any imported Remotion TSX components in the current project, including propsSchema and supported layouts.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async (_args, ctx) => {
      const resolved = await ctx.artifactStore.load();
      const importedRemotion = (resolved?.artifact.editableLayers ?? [])
        .filter((l) => !l.deleted && l.kind === "motion-component" && (l.motionProps as Record<string, unknown> | undefined)?._runtime === "remotion-tsx")
        .map((l) => {
          const mp = (l.motionProps ?? {}) as Record<string, unknown>;
          return {
            layerId: l.id,
            componentId: l.componentId ?? String(mp._compositionId ?? ""),
            name: l.name ?? l.id,
            runtime: "remotion-tsx",
            entryMode: mp._entryMode ?? "composition",
            sourceHash: mp._sourceHash ?? "",
            propsSchema: mp._propsSchema ?? {},
          };
        });
      const builtIn = MOTION_CATALOG.map((item) => ({
        id: item.id,
        name: item.name,
        category: item.category,
        description: item.description,
        propsSchema: item.propsSchema,
        layouts: item.layouts ?? ["landscape", "portrait"],
      }));
      return toolResult(`Found ${builtIn.length} built-in motion components and ${importedRemotion.length} imported Remotion layer(s).`, {
        builtIn,
        importedRemotion,
      });
    },
  },
  {
    name: "kanvis_list_assets",
    description: "List registered project assets including assetId, semantic role, sha256, dimensions, fps, durationMs, codec, and hasAlpha.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async (_args, ctx) => {
      const project = await ctx.projectStore.load();
      return toolResult(`Found ${project.assets.length} registered asset(s).`, { assets: project.assets });
    },
  },
  {
    name: "kanvis_ingest_asset",
    description: "Safely ingest a local media file into the project assets/ directory by path (no Base64), with sha256 deduplication, ffprobe metadata enrichment, and automatic proxy transcoding for qtrle .mov / oversized .wav.",
    inputSchema: {
      type: "object",
      properties: {
        sourcePath: { type: "string", minLength: 1, maxLength: 2048 },
        role: { type: "string", enum: [...assetRoleSchema.options] },
        name: { type: "string", maxLength: 140 },
        allowBakedMedia: { type: "boolean" },
      },
      required: ["sourcePath", "role"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async (args, ctx) => {
      const input = z.object({
        sourcePath: z.string().min(1).max(2_048),
        role: assetRoleSchema,
        name: z.string().min(1).max(140).optional(),
        allowBakedMedia: z.boolean().optional(),
      }).strict().parse(args);
      const res = await ingestLocalAsset({
        projectDir: ctx.projectStore.projectDir,
        projectStore: ctx.projectStore,
        ...input,
      });
      return toolResult(
        res.deduplicated
          ? `Asset already registered (deduplicated by sha256): ${res.asset.id}.`
          : `Ingested asset ${res.asset.id} (${res.asset.role ?? "other"}).`,
        res,
      );
    },
  },
  {
    name: "kanvis_stage_publish_bundle",
    description: "Validate video/cover platform specifications and stage a PublishBundle JSON aligned with the local 127.0.0.1:18765 distribution bridge.",
    inputSchema: {
      type: "object",
      properties: {
        videoPath: { type: "string", maxLength: 2048 },
        outputIndex: { type: "integer", minimum: 0 },
        cover3x4AssetId: { type: "string", maxLength: 160 },
        cover4x3AssetId: { type: "string", maxLength: 160 },
        platforms: { type: "array", minItems: 1, items: { type: "string" } },
        title: { type: "string", minLength: 1, maxLength: 200 },
        body: { type: "string", maxLength: 10000 },
        tags: { anyOf: [{ type: "string" }, { type: "array", items: { type: "string" } }] },
      },
      required: ["platforms", "title"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: async (args, ctx) => {
      const input = z.object({
        videoPath: z.string().min(1).max(2_048).optional(),
        outputIndex: z.number().int().nonnegative().optional(),
        cover3x4AssetId: z.string().min(1).max(160).optional(),
        cover4x3AssetId: z.string().min(1).max(160).optional(),
        platforms: z.array(z.string().min(1)).min(1),
        title: z.string().min(1).max(200),
        body: z.string().max(10_000).optional(),
        tags: z.union([z.string(), z.array(z.string())]).optional(),
      }).strict().parse(args);
      const res = await stagePublishBundle({
        projectDir: ctx.projectStore.projectDir,
        projectStore: ctx.projectStore,
        artifactStore: ctx.artifactStore,
        ...input,
      });
      return toolResult(`Staged PublishBundle ${res.bundleId} for ${res.bundle.platforms.join(", ")}.`, res);
    },
  },
  {
    name: "kanvis_inspect_remotion",
    description: "Read-only static inspection of a local BYO Remotion project (compositions, defaultProps, Zod propsSchema, protocol components, and local CLI detection).",
    inputSchema: {
      type: "object",
      properties: { sourceDir: { type: "string", minLength: 1, maxLength: 2048 } },
      required: ["sourceDir"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async (args) => {
      const input = z.object({ sourceDir: z.string().min(1).max(2_048) }).strict().parse(args);
      const inspection = await inspectRemotionProject(input.sourceDir);
      return toolResult(`Inspected Remotion project ${inspection.sourceName} (${inspection.components.length} composition(s), level=${inspection.level}).`, { inspection });
    },
  },
  {
    name: "kanvis_import_remotion",
    description: "Import a local BYO Remotion project (standard Composition or MOTION_COMPONENTS protocol) into the active Kanvis timeline as editable motion-component layer(s).",
    inputSchema: {
      type: "object",
      properties: {
        sourceDir: { type: "string", minLength: 1, maxLength: 2048 },
        mode: { type: "string", enum: ["auto", "composition", "protocol"] },
        entryPoint: { type: "string", maxLength: 512 },
        compositionId: { type: "string", maxLength: 80 },
        startFrame: { type: "integer", minimum: 0 },
        durationFrames: { type: "integer", minimum: 1 },
        transparent: { type: "boolean" },
      },
      required: ["sourceDir"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: async (args, ctx) => {
      const input = z.object({
        sourceDir: z.string().min(1).max(2_048),
        mode: z.enum(["auto", "composition", "protocol"]).default("auto"),
        entryPoint: z.string().min(1).max(512).optional(),
        compositionId: z.string().min(1).max(80).optional(),
        startFrame: z.number().int().nonnegative().optional(),
        durationFrames: z.number().int().positive().optional(),
        transparent: z.boolean().optional(),
      }).strict().parse(args);
      const res = input.mode === "composition"
        ? await importRemotionCompositionToProject({ projectDir: ctx.projectStore.projectDir, artifactStore: ctx.artifactStore, ...input })
        : await importRemotionNativeToProject({ projectDir: ctx.projectStore.projectDir, artifactStore: ctx.artifactStore, ...input });
      return toolResult(`Imported Remotion project into Kanvis timeline (editRevision=${res.artifact.artifact.editRevision}).`, res);
    },
  },
  {
    name: "kanvis_render_remotion_preview",
    description: "Render a still PNG or full video (MP4 or transparent VP9 WebM) for an imported BYO Remotion layer using the user's local Remotion CLI. Requires confirmedExecute=true.",
    inputSchema: {
      type: "object",
      properties: {
        layerId: { type: "string", minLength: 1, maxLength: 128 },
        mode: { type: "string", enum: ["still", "video"] },
        frame: { type: "integer", minimum: 0 },
        transparent: { type: "boolean" },
        force: { type: "boolean" },
        confirmedExecute: { type: "boolean", const: true },
      },
      required: ["layerId", "confirmedExecute"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: async (args, ctx) => {
      const input = z.object({
        layerId: z.string().min(1).max(128),
        mode: z.enum(["still", "video"]).default("still"),
        frame: z.number().int().nonnegative().optional(),
        transparent: z.boolean().optional(),
        force: z.boolean().optional(),
        confirmedExecute: z.literal(true),
      }).strict().parse(args);
      const res = await renderRemotionPreview({
        projectDir: ctx.projectStore.projectDir,
        projectStore: ctx.projectStore,
        artifactStore: ctx.artifactStore,
        ...input,
      });
      return toolResult(`Rendered Remotion ${res.mode} preview (assetId=${res.assetId}, cached=${res.cached}).`, res);
    },
  },
  {
    name: "kanvis_batch_add_layers",
    description: "Add multiple editable timeline layers (video, audio, image, motion-component, text, caption) in one call, auto-extending canvas duration if needed. Supports dryRun=true to validate via four-layer Editability Harness without persisting.",
    inputSchema: {
      type: "object",
      properties: {
        baseRevision: { type: "integer", minimum: 0 },
        dryRun: { type: "boolean" },
        harnessMode: { type: "string", enum: ["warn", "strict"] },
        autoExtendCanvas: { type: "boolean" },
        layers: { type: "array", minItems: 1, maxItems: 100, items: { type: "object" } },
      },
      required: ["baseRevision", "layers"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: async (args, ctx) => {
      const addableLayerSchema = editableLayerSchema.omit({ allowedEdits: true, deleted: true });
      const input = z.object({
        baseRevision: z.number().int().nonnegative(),
        dryRun: z.boolean().optional(),
        harnessMode: z.enum(["warn", "strict"]).optional(),
        autoExtendCanvas: z.boolean().optional(),
        layers: z.array(addableLayerSchema).min(1).max(100),
      }).strict().parse(args);
      const res = await batchAddArtifactLayers({
        projectStore: ctx.projectStore,
        artifactStore: ctx.artifactStore,
        ...input,
      });
      return toolResult(
        res.dryRun
          ? `Dry-run validated ${res.addedLayerIds.length} layer(s). editRevision unchanged (${res.currentEditRevision}).`
          : `Added ${res.addedLayerIds.length} editable layer(s) (editRevision=${res.projectedEditRevision}).`,
        res,
      );
    },
  },
  {
    name: "kanvis_set_captions",
    description: "Batch-set editable captions from structured caption items or an SRT string, synchronizing both project.captions and safe-area editable caption layers on the timeline.",
    inputSchema: {
      type: "object",
      properties: {
        captions: {
          type: "array",
          maxItems: 2000,
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              sceneId: { type: "string" },
              startMs: { type: "number", minimum: 0 },
              endMs: { type: "number", minimum: 1 },
              text: { type: "string" },
            },
            required: ["startMs", "endMs", "text"],
          },
        },
        srt: { type: "string", maxLength: 500000 },
        replace: { type: "boolean", description: "Defaults to true (replace existing captions)." },
        syncCaptionLayer: { type: "boolean", description: "Defaults to true (sync editable caption layers in safe area)." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: async (args, ctx) => {
      const input = z.object({
        captions: z.array(z.object({
          id: z.string().min(1).max(128).optional(),
          sceneId: z.string().min(1).max(128).optional(),
          startMs: z.number().nonnegative(),
          endMs: z.number().positive(),
          text: z.string().min(1).max(2_000),
          style: captionStyleSchema.optional(),
        }).strict()).max(2_000).optional(),
        srt: z.string().max(500_000).optional(),
        replace: z.boolean().optional(),
        syncCaptionLayer: z.boolean().optional(),
      }).strict().refine((v) => Boolean(v.srt?.trim()) || Boolean(v.captions?.length), "Provide either captions array or srt text.").parse(args);
      const res = await setProjectCaptionsAndTrack({
        projectStore: ctx.projectStore,
        artifactStore: ctx.artifactStore,
        ...input,
      });
      return toolResult(`Synced ${res.captionCount} editable caption(s) (editRevision=${res.artifact.artifact.editRevision}).`, {
        captionCount: res.captionCount,
        projectRevision: res.project.revision,
        editRevision: res.artifact.artifact.editRevision,
        editabilityReport: res.editabilityReport,
      });
    },
  },
];

async function handleJsonRpc(request: JsonRpcRequest, ctx: ExternalMcpContext): Promise<JsonRpcResponse | null> {
  // Notifications (requests without id) receive no response.
  if (request.id === undefined || request.id === null) return null;
  const id = request.id;
  try {
    if (request.method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: MCP_EXTERNAL_MCP_INSTRUCTIONS,
        },
      };
    }
    if (request.method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }
    if (request.method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: TOOLS.map((t) => {
            const entry: Record<string, unknown> = {
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
            };
            if (t.annotations) entry.annotations = t.annotations;
            return entry;
          }),
        },
      };
    }
    if (request.method === "tools/call") {
      const params = (request.params ?? {}) as { name?: string; arguments?: unknown };
      if (!params.name) {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: "Missing tool name." } };
      }
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) {
        return { jsonrpc: "2.0", id, error: { code: -32602, message: `Unknown tool: ${params.name}` } };
      }
      try {
        const args = (params.arguments ?? {}) as Record<string, unknown>;
        const result = await tool.handler(args, ctx);
        return { jsonrpc: "2.0", id, result };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: `Error: ${message}` }],
            isError: true,
          },
        };
      }
    }
    return { jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${request.method}` } };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Internal error";
    return { jsonrpc: "2.0", id, error: { code: -32603, message } };
  }
}

export async function handleExternalMcpRequest(
  request: IncomingMessage,
  response: ServerResponse,
  ctx: ExternalMcpContext,
): Promise<boolean> {
  const requestUrl = new URL(request.url ?? "/", "http://visualhyper.local");
  if (requestUrl.pathname !== EXTERNAL_MCP_PATH) return false;

  setCorsHeaders(response);

  if (request.method === "OPTIONS") {
    response.writeHead(204);
    response.end();
    return true;
  }

  if (request.method !== "POST") {
    sendJson(response, 405, { error: "Method not allowed", hint: "Use POST with a JSON-RPC 2.0 body." });
    return true;
  }

  if (!validateBearerAuth(request)) {
    sendUnauthorized(response);
    return true;
  }

  let raw: string;
  try {
    raw = await readRequestBody(request);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Failed to read body.";
    sendJson(response, 413, { jsonrpc: "2.0", id: null, error: { code: -32700, message } });
    return true;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    sendJson(response, 200, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } });
    return true;
  }

  const requests = Array.isArray(parsed) ? parsed : [parsed];
  const responses: JsonRpcResponse[] = [];
  for (const item of requests) {
    if (!item || typeof item !== "object" || (item as { jsonrpc?: unknown }).jsonrpc !== "2.0") {
      responses.push({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request." } });
      continue;
    }
    const req = item as JsonRpcRequest;
    if (typeof req.method !== "string") {
      responses.push({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request." } });
      continue;
    }
    const resp = await handleJsonRpc(req, ctx);
    if (resp) responses.push(resp);
  }

  if (responses.length === 0) {
    response.writeHead(202, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    response.end();
    return true;
  }

  const responseBody: JsonRpcResponse | JsonRpcResponse[] = Array.isArray(parsed) ? responses : responses[0]!;
  sendJson(response, 200, responseBody);
  return true;
}
