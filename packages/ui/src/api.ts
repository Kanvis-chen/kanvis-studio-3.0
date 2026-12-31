import type { App as McpApp } from "@modelcontextprotocol/ext-apps";
import type {
  CreationMode,
  CutRange,
  CutSuggestion,
  EditableLayerPatch,
  EditableParameterValue,
  Job,
  MarkerColor,
  ProjectOperation,
  ReviewStatus,
  ReviewStoreFile,
  TimelineMarker,
  VisualArtifact,
  VisualHyperProject,
  WorkflowInputValues,
  StyleSkillSummary,
} from "@visualhyper/core";

export type ResolvedArtifactClient = {
  artifact: VisualArtifact;
  artifactFile: string;
  engineProjectDir: string;
  outputs: Array<VisualArtifact["outputs"][number] & { absolutePath: string }>;
  engineHtmlPatched?: boolean;
};
export type PreviewSessionClient = { url: string; port: number; projectDir: string; startedAt: string };
export type RemotionInspectionClient = {
  sourceName: string;
  sourceHash: string;
  packageVersion?: string;
  hasLocalNodeModules?: boolean;
  localRemotionBin?: string;
  components: Array<{
    id: string;
    durationInFrames?: number;
    fps?: number;
    width?: number;
    height?: number;
    sourceFile?: string;
    defaultProps?: Record<string, unknown>;
    propsSchema?: Record<string, Record<string, unknown>>;
  }>;
  entryPoints: string[];
  level: "native" | "hosted" | "media";
  blockers: string[];
  warnings: string[];
  canRegister: boolean;
  nextStep: string;
  protocolComponents: Array<{ id: string; name: string; description?: string; category?: string; durationInFrames?: number; sourceFile?: string; componentName?: string; bounds?: { x: number; y: number; width: number; height: number }; defaultPosition?: { x: number; y: number; scale: number }; defaultProps: Record<string, unknown>; propsSchema: Record<string, Record<string, unknown>> }>;
  protocolTimeline: Array<{ componentId: string; startFrame: number; durationInFrames: number; position?: { x: number; y: number; scale: number }; backgroundOpacity?: number; props?: Record<string, unknown> }>;
};

export type RemotionRenderPreviewRequest = {
  layerId?: string;
  sourceDir?: string;
  componentId?: string;
  props?: Record<string, unknown>;
  mode?: "video" | "still";
  frame?: number;
  transparent?: boolean;
  force?: boolean;
  confirmedExecute: true;
};

export type RemotionRenderPreviewResponse = {
  assetId: string;
  outputFile: string;
  componentId: string;
  compositionId?: string;
  mode: "video" | "still";
  transparent: boolean;
  frame?: number;
  propsHash: string;
  cached: boolean;
  runtime: "remotion-tsx";
  rendered: true;
  artifact?: ResolvedArtifactClient;
};

export function importRemotionAsMedia(sourceDir: string, entryPoint: string, compositionId: string): Promise<{ artifact: ResolvedArtifactClient; assetId: string; level: "media"; editable: string[] }> {
  if (mcpSession) throw new Error("请在 Kanvis 网页工作台中执行 Remotion 媒体导入。");
  return jsonRequest("/api/remotion/import-media", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceDir, entryPoint, compositionId, confirmedExecute: true }) });
}

export function importRemotionComposition(input: {
  sourceDir: string;
  entryPoint?: string;
  compositionId?: string;
  startFrame?: number;
  durationFrames?: number;
  transparent?: boolean;
}): Promise<{ artifact: ResolvedArtifactClient; layerId: string; level: "native" | "hosted" | "media"; sourceHash: string; compositionId: string; entryPoint: string; editable: string[] }> {
  if (mcpSession) throw new Error("请在 Kanvis 网页工作台中导入 Remotion Composition。");
  return jsonRequest("/api/remotion/import-composition", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
}

export function importRemotionNative(sourceDir: string, options: { transparent?: boolean; compositionId?: string; entryPoint?: string } = {}): Promise<{ artifact: ResolvedArtifactClient; level: "native" | "hosted" | "media"; sourceHash: string; componentCount: number; instanceCount: number; alreadyImportedCount: number; skippedOutOfRangeCount: number; editable: string[] }> {
  if (mcpSession) throw new Error("请在 Kanvis 网页工作台中导入原生 TSX。");
  return jsonRequest("/api/remotion/import-native", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sourceDir, ...options }) });
}

export function exportRemotionRoundtrip(): Promise<{ exportDir: string; sourceCount: number; instanceCount: number }> {
  if (mcpSession) throw new Error("请在 Kanvis 网页工作台中导出 TSX 工程。");
  return jsonRequest("/api/remotion/export-roundtrip", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
}

export function renderRemotionNativePreview(input: RemotionRenderPreviewRequest): Promise<RemotionRenderPreviewResponse> {
  return jsonRequest("/api/remotion/render-native-preview", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input) });
}

export function extractRemotionProps(layerId: string): Promise<{
  ok: boolean;
  layerId: string;
  sourceHash: string;
  propsSchema: Record<string, Record<string, unknown>>;
  modifiedFiles: string[];
  artifact: ResolvedArtifactClient;
}> {
  if (mcpSession) throw new Error("请在 Kanvis 网页工作台中执行 AI 一键抽参。");
  return jsonRequest("/api/remotion/extract-props", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ layerId }) });
}

export function planSemanticCaptions(captions: Array<{ id: string; text: string; startMs: number; endMs: number }>, fps: number): Promise<{ provider: "model" | "rules"; model?: string; warning?: string; suggestions: Array<{ captionId: string; componentId: string; confidence: number; reason: string; startFrame: number; durationFrames: number; props: Record<string, unknown>; alternatives: string[] }> }> {
  return jsonRequest("/api/ai/semantic-captions", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ captions, fps, density: .65 }) });
}

type VisualHyperToolResult = {
  isError?: boolean;
  structuredContent?: {
    project?: VisualHyperProject;
    projectDir?: string;
    preferredDisplayMode?: "fullscreen" | "inline";
    [key: string]: unknown;
  };
};

let mcpSession: { app: McpApp; projectDir: string } | null = null;

export function configureMcpSession(app: McpApp, projectDir: string): void {
  mcpSession = { app, projectDir };
}

export function isMcpSession(): boolean {
  return mcpSession !== null;
}

export async function sendMessageToCodex(prompt: string): Promise<void> {
  if (!mcpSession) throw new Error("当前视图不是 Codex 原生工作区。");
  const result = await mcpSession.app.sendMessage({
    role: "user",
    content: [{
      type: "text",
      text: `请使用 Kanvis Studio 的结构化工具和已注册视频 Skill，在项目 ${mcpSession.projectDir} 中完成以下任务。\n${prompt}`,
    }],
  });
  if (result.isError) throw new Error("Codex 拒绝了这条修改指令。");
}

export function payloadFromToolResult(result: unknown): VisualHyperToolResult["structuredContent"] | null {
  if (!result || typeof result !== "object") return null;
  const toolResult = result as VisualHyperToolResult;
  return toolResult.structuredContent ?? null;
}

async function callMcpTool(name: string, argumentsValue: Record<string, unknown>): Promise<VisualHyperToolResult> {
  if (!mcpSession) throw new Error("Kanvis Studio MCP widget session is not ready.");
  const result = await mcpSession.app.callServerTool({ name, arguments: argumentsValue }) as VisualHyperToolResult;
  if (result.isError) throw new Error(`Kanvis Studio tool ${name} failed.`);
  return result;
}

function projectFromToolResult(result: VisualHyperToolResult): VisualHyperProject {
  const project = result.structuredContent?.project;
  if (!project) throw new Error("Kanvis Studio tool did not return the current project.");
  return project;
}

async function jsonRequest<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    const body = await response.json().catch(() => ({ error: response.statusText })) as { error?: string; code?: string };
    const error = new Error(body.error ?? `Request failed with ${response.status}.`) as Error & {
      code?: string | undefined;
      status?: number | undefined;
    };
    error.code = body.code;
    error.status = response.status;
    throw error;
  }
  return response.json() as Promise<T>;
}

export function getProject(): Promise<VisualHyperProject> {
  if (mcpSession) {
    return callMcpTool("get_visualhyper_project", { projectDir: mcpSession.projectDir }).then(projectFromToolResult);
  }
  return jsonRequest<VisualHyperProject>("/api/project");
}

export function styleSkillsUrl(materialType?: CreationMode): string {
  return `/api/style-skills${materialType ? `?materialType=${encodeURIComponent(materialType)}` : ""}`;
}

export function listStyleSkills(materialType?: CreationMode): Promise<StyleSkillSummary[]> {
  if (mcpSession) {
    return callMcpTool("list_kanvis_style_skills", { projectDir: mcpSession.projectDir, ...(materialType ? { materialType } : {}) })
      .then((result) => (result.structuredContent?.styleSkills ?? []) as StyleSkillSummary[]);
  }
  return jsonRequest<{ styleSkills: StyleSkillSummary[] }>(styleSkillsUrl(materialType)).then((result) => result.styleSkills);
}

export function importStyleSkill(skillDir: string, mode: CreationMode): Promise<StyleSkillSummary> {
  if (mcpSession) {
    return callMcpTool("import_kanvis_style_skill", { projectDir: mcpSession.projectDir, skillDir, mode })
      .then((result) => result.structuredContent?.styleSkill as StyleSkillSummary);
  }
  return jsonRequest<{ styleSkill: StyleSkillSummary }>("/api/style-skills/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ skillDir, mode }),
  }).then((result) => result.styleSkill);
}

/** Static, read-only Remotion source inspection. The browser never executes imported TSX. */
export function inspectRemotionProject(sourceDir: string): Promise<RemotionInspectionClient> {
  if (mcpSession) throw new Error("Codex 内嵌模式请在本地网页工作台中检查 Remotion 工程。");
  return jsonRequest<{ inspection: RemotionInspectionClient }>("/api/remotion/inspect", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sourceDir }),
  }).then((result) => result.inspection);
}

export async function openExistingProject(projectDir: string): Promise<{ delegated: boolean; url?: string }> {
  if (mcpSession) {
    await sendMessageToCodex(`请使用 open_visualhyper_web_panel 打开已有 Kanvis 工程：${projectDir}\n将返回的本地 URL 显示在 Codex 内置 Browser，并确保进入“视频工作台”视图。不要调用 open_visualhyper_panel，不要覆盖或创建占位工程。`);
    return { delegated: true };
  }
  const result = await jsonRequest<{ url: string }>("/api/projects/open", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectDir }),
  });
  return { delegated: false, url: result.url };
}

export function getArtifact(): Promise<ResolvedArtifactClient | null> {
  if (mcpSession) {
    return callMcpTool("get_kanvis_artifact", { projectDir: mcpSession.projectDir })
      .then((result) => (result.structuredContent?.artifact ?? null) as ResolvedArtifactClient | null);
  }
  return jsonRequest<{ artifact: ResolvedArtifactClient | null }>("/api/artifact").then((result) => result.artifact);
}

export function startPreview(): Promise<PreviewSessionClient> {
  if (mcpSession) throw new Error("实时 composition 预览当前在本地 Web 工作台提供；Codex 原生面板可播放已验证成片。");
  return jsonRequest<{ preview: PreviewSessionClient }>("/api/preview", {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  }).then((result) => result.preview);
}

export function prepareWorkflow(workflowId: string, values: WorkflowInputValues): Promise<string> {
  if (mcpSession) {
    return callMcpTool("prepare_kanvis_workflow", { projectDir: mcpSession.projectDir, workflowId, values })
      .then((result) => {
        const prompt = result.structuredContent?.prompt;
        if (typeof prompt !== "string") throw new Error("Kanvis 没有返回可执行的任务提示。");
        return prompt;
      });
  }
  return jsonRequest<{ prompt: string }>("/api/workflow-prompt", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workflowId, values }),
  }).then((result) => result.prompt);
}

export type ExportFormat = "mp4" | "webm" | "gif" | "prores" | "webm-alpha" | "prores-alpha";

export function startRender(quality: "draft" | "standard" | "high" = "standard", format: ExportFormat = "mp4"): Promise<Job> {
  if (mcpSession) {
    return callMcpTool("start_kanvis_render", { projectDir: mcpSession.projectDir, quality, format }).then((result) => {
      const job = result.structuredContent?.job as Job | undefined;
      if (!job) throw new Error("Kanvis 没有返回渲染任务。");
      return job;
    });
  }
  return jsonRequest<{ job: Job }>("/api/render", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ quality, format }),
  }).then((result) => result.job);
}

export function uploadAsset(input: { file: File; kind: "image" | "video" | "audio" }): Promise<{ asset: { id: string; name: string; kind: string; relativePath: string; mimeType: string; durationMs?: number }; sizeBytes: number }> {
  if (mcpSession) throw new Error("Codex 内嵌模式暂不支持素材上传，请在本地工作台上传。");
  const url = `/api/assets/upload?name=${encodeURIComponent(input.file.name)}&kind=${encodeURIComponent(input.kind)}&mime=${encodeURIComponent(input.file.type || "application/octet-stream")}`;
  return jsonRequest<{ asset: { id: string; name: string; kind: string; relativePath: string; mimeType: string; durationMs?: number }; sizeBytes: number }>(url, {
    method: "POST",
    body: input.file,
  });
}

export function cancelRender(jobId: string): Promise<boolean> {
  if (mcpSession) {
    return callMcpTool("cancel_kanvis_render", { projectDir: mcpSession.projectDir, jobId })
      .then((result) => Boolean(result.structuredContent?.canceled));
  }
  return jsonRequest<{ canceled: boolean }>("/api/render/cancel", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jobId }),
  }).then((result) => result.canceled);
}

export function updateArtifactParameter(baseRevision: number, parameterId: string, value: EditableParameterValue): Promise<ResolvedArtifactClient> {
  if (mcpSession) {
    return callMcpTool("update_kanvis_parameter", { projectDir: mcpSession.projectDir, baseRevision, parameterId, value })
      .then((result) => result.structuredContent?.artifact as ResolvedArtifactClient);
  }
  return jsonRequest<{ artifact: ResolvedArtifactClient }>("/api/artifact/parameter", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ baseRevision, parameterId, value }),
  }).then((result) => result.artifact);
}

export function setArtifactQualityIssueIgnored(baseRevision: number, issueKey: string, ignored: boolean): Promise<ResolvedArtifactClient> {
  if (mcpSession) throw new Error("原生 MCP 视图暂不支持体检忽略写入。");
  return jsonRequest<{ artifact: ResolvedArtifactClient }>("/api/artifact/quality-ignore", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision, issueKey, ignored }),
  }).then((result) => result.artifact);
}

export function registerMotionPackageVersion(baseRevision: number, name: string, payload: string): Promise<{ artifact: ResolvedArtifactClient; versionId: string }> {
  if (mcpSession) throw new Error("原生 MCP 视图暂不支持动效包版本入库。");
  return jsonRequest<{ artifact: ResolvedArtifactClient; versionId: string }>("/api/motion-packages/versions", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ baseRevision, name, payload }),
  });
}

export function updateArtifactLayer(baseRevision: number, layerId: string, patch: EditableLayerPatch): Promise<ResolvedArtifactClient> {
  if (mcpSession) {
    return callMcpTool("update_kanvis_layer", { projectDir: mcpSession.projectDir, baseRevision, layerId, patch })
      .then((result) => result.structuredContent?.artifact as ResolvedArtifactClient);
  }
  return jsonRequest<{ artifact: ResolvedArtifactClient }>("/api/artifact/layer", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision, layerId, patch }),
  }).then((result) => result.artifact);
}

export function splitArtifactLayer(baseRevision: number, layerId: string, splitFrame: number): Promise<ResolvedArtifactClient> {
  if (mcpSession) {
    return callMcpTool("split_kanvis_layer", { projectDir: mcpSession.projectDir, baseRevision, layerId, splitFrame })
      .then((result) => result.structuredContent?.artifact as ResolvedArtifactClient);
  }
  return jsonRequest<{ artifact: ResolvedArtifactClient }>("/api/artifact/layer/split", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision, layerId, splitFrame }),
  }).then((result) => result.artifact);
}

export function deleteArtifactLayer(baseRevision: number, layerId: string): Promise<ResolvedArtifactClient> {
  if (mcpSession) {
    return callMcpTool("delete_kanvis_layer", { projectDir: mcpSession.projectDir, baseRevision, layerId })
      .then((result) => result.structuredContent?.artifact as ResolvedArtifactClient);
  }
  return jsonRequest<{ artifact: ResolvedArtifactClient }>("/api/artifact/layer/delete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision, layerId }),
  }).then((result) => result.artifact);
}

export function addArtifactLayer(baseRevision: number, layer: Record<string, unknown>): Promise<ResolvedArtifactClient> {
  if (mcpSession) {
    return callMcpTool("add_kanvis_layer", { projectDir: mcpSession.projectDir, baseRevision, layer })
      .then((result) => result.structuredContent?.artifact as ResolvedArtifactClient);
  }
  return jsonRequest<{ artifact: ResolvedArtifactClient }>("/api/artifact/layers", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision, layer }),
  }).then((result) => result.artifact);
}

export type ArtifactBatchOperationClient =
  | { type: "update_layer"; layerId: string; patch: EditableLayerPatch }
  | { type: "split_layer"; layerId: string; splitFrame: number }
  | { type: "delete_layer"; layerId: string };

export function applyArtifactBatch(
  baseRevision: number,
  operations: ArtifactBatchOperationClient[],
  label?: string,
): Promise<ResolvedArtifactClient> {
  return jsonRequest<{ artifact: ResolvedArtifactClient }>("/api/artifact/batch", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ baseRevision, operations, ...(label ? { label } : {}) }),
  }).then((result) => result.artifact);
}

export function undoArtifactEdit(): Promise<ResolvedArtifactClient> {
  if (mcpSession) return callMcpTool("undo_kanvis_artifact_edit", { projectDir: mcpSession.projectDir }).then((result) => result.structuredContent?.artifact as ResolvedArtifactClient);
  return jsonRequest<{ artifact: ResolvedArtifactClient }>("/api/artifact/undo", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((result) => result.artifact);
}

export function redoArtifactEdit(): Promise<ResolvedArtifactClient> {
  if (mcpSession) return callMcpTool("redo_kanvis_artifact_edit", { projectDir: mcpSession.projectDir }).then((result) => result.structuredContent?.artifact as ResolvedArtifactClient);
  return jsonRequest<{ artifact: ResolvedArtifactClient }>("/api/artifact/redo", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }).then((result) => result.artifact);
}

export function applyOperations(input: {
  baseRevision: number;
  label: string;
  operations: ProjectOperation[];
}): Promise<VisualHyperProject> {
  if (mcpSession) {
    return callMcpTool("apply_visualhyper_operations", {
      projectDir: mcpSession.projectDir,
      baseRevision: input.baseRevision,
      label: input.label,
      operations: input.operations,
    }).then(projectFromToolResult);
  }
  return jsonRequest<VisualHyperProject>("/api/operations", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function undoProject(): Promise<VisualHyperProject> {
  if (mcpSession) {
    return callMcpTool("undo_visualhyper_project", { projectDir: mcpSession.projectDir }).then(projectFromToolResult);
  }
  return jsonRequest<VisualHyperProject>("/api/undo", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
}

export function redoProject(): Promise<VisualHyperProject> {
  if (mcpSession) {
    return callMcpTool("redo_visualhyper_project", { projectDir: mcpSession.projectDir }).then(projectFromToolResult);
  }
  return jsonRequest<VisualHyperProject>("/api/redo", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
}

export type PublicAIRelayConfig = {
  baseUrl: string;
  model: string;
  modelName?: string;
  preset: string;
  hasApiKey: boolean;
  apiKeyPreview: string;
  source: "saved" | "env" | "none";
};

export type AIChatAction =
  | { type: "update_layer"; layerId: string; patch: EditableLayerPatch }
  | { type: "select_layer"; layerId: string }
  | { type: "seek"; seconds: number }
  | { type: "split_layer"; layerId: string; seconds?: number }
  | { type: "delete_layer"; layerId: string }
  | { type: "play" }
  | { type: "pause" }
  | { type: "undo" }
  | { type: "redo" };

export function getAIConfig(): Promise<PublicAIRelayConfig> {
  if (mcpSession) {
    return Promise.resolve({ baseUrl: "", model: "", preset: "codex", hasApiKey: true, apiKeyPreview: "Codex MCP", source: "env" });
  }
  return jsonRequest<{ config: PublicAIRelayConfig }>("/api/ai/config").then((res) => res.config);
}

export function saveAIConfig(input: { baseUrl: string; apiKey?: string; model: string; modelName?: string; preset?: string }): Promise<PublicAIRelayConfig> {
  return jsonRequest<{ config: PublicAIRelayConfig }>("/api/ai/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  }).then((res) => res.config);
}

export function fetchAIModels(input: { baseUrl?: string; apiKey?: string }): Promise<{ ok: boolean; models: string[]; message?: string }> {
  return fetch("/api/ai/models", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  }).then((res) => res.json() as Promise<{ ok: boolean; models: string[]; message?: string }>);
}

export function testAIConfig(input: { baseUrl?: string; apiKey?: string; model?: string }): Promise<{ ok: boolean; latencyMs: number; model: string; message: string }> {
  return fetch("/api/ai/test", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  }).then((res) => res.json() as Promise<{ ok: boolean; latencyMs: number; model: string; message: string }>);
}

export function sendAIChat(input: {
  message: string;
  currentFrame: number;
  selectedLayerId?: string;
  history?: Array<{ role: "user" | "assistant"; text: string }>;
}): Promise<{
  ok: boolean;
  needsConfig?: boolean;
  reply: string;
  model?: string;
  latencyMs?: number;
  actions: AIChatAction[];
}> {
  return jsonRequest("/api/ai/chat", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function listMarkers(): Promise<TimelineMarker[]> {
  if (mcpSession) {
    return callMcpTool("kanvis_list_markers", { projectDir: mcpSession.projectDir })
      .then((res) => (res.structuredContent?.markers as TimelineMarker[] | undefined) ?? []);
  }
  return jsonRequest<{ markers: TimelineMarker[] }>("/api/markers").then((res) => res.markers);
}

export function saveMarker(input: {
  id: string;
  frame: number;
  color?: MarkerColor;
  name?: string;
  layerId?: string;
}): Promise<TimelineMarker[]> {
  return jsonRequest<{ markers: TimelineMarker[] }>("/api/markers", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "upsert", ...input }),
  }).then((res) => res.markers);
}

export function deleteMarker(id: string): Promise<TimelineMarker[]> {
  return jsonRequest<{ markers: TimelineMarker[] }>("/api/markers", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "delete", id }),
  }).then((res) => res.markers);
}

export function fetchInterchangeExport(format: "fcpxml" | "openfilm-html"): Promise<{ fileName: string; content: string }> {
  const endpoint = format === "fcpxml" ? "/api/export/fcpxml" : "/api/export/openfilm-html";
  return jsonRequest<{ fileName: string; content: string }>(endpoint);
}

// ── Cut Suggestions (suggest -> human confirm -> non-destructive ripple cut) ──

export function listCutSuggestions(): Promise<CutSuggestion[]> {
  return jsonRequest<{ suggestions: CutSuggestion[] }>("/api/cuts/suggestions").then((res) => res.suggestions);
}

export function detectCutSuggestionsApi(options?: {
  noiseDb?: number;
  minDurationSec?: number;
  padSec?: number;
}): Promise<{ method: string; sourceLabel: string; suggestions: CutSuggestion[]; warning?: string }> {
  return jsonRequest("/api/cuts/detect", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(options ?? {}),
  });
}

export function toggleCutSuggestion(id: string, selected: boolean): Promise<CutSuggestion[]> {
  return jsonRequest<{ suggestions: CutSuggestion[] }>("/api/cuts/suggestions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "toggle", id, selected }),
  }).then((res) => res.suggestions);
}

export function selectAllCutSuggestions(selected: boolean): Promise<CutSuggestion[]> {
  return jsonRequest<{ suggestions: CutSuggestion[] }>("/api/cuts/suggestions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "selectAll", selected }),
  }).then((res) => res.suggestions);
}

export function clearCutSuggestions(): Promise<CutSuggestion[]> {
  return jsonRequest<{ suggestions: CutSuggestion[] }>("/api/cuts/suggestions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "clear" }),
  }).then((res) => res.suggestions);
}

export function applyCutRanges(input: {
  baseRevision: number;
  ranges: CutRange[];
  label?: string;
}): Promise<{ artifact: ResolvedArtifactClient; appliedCount: number }> {
  return jsonRequest("/api/cuts/apply", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

// ── Style Memory (审美记忆 · 全局 + 工程偏好沉淀) ──

export type StyleMemoryCategoryClient = "subtitle" | "motion" | "layout" | "audio" | "cover" | "general";
export type StyleMemoryScopeClient = "global" | "project";

export type StyleMemoryRuleClient = {
  id: string;
  scope: StyleMemoryScopeClient;
  category: StyleMemoryCategoryClient;
  title: string;
  rule: string;
  source: "review" | "manual" | "mcp";
  sourceReviewId?: string;
  sourceTimecode?: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

export type StyleMemorySnapshotClient = {
  globalRules: StyleMemoryRuleClient[];
  projectRules: StyleMemoryRuleClient[];
  effectiveRules: StyleMemoryRuleClient[];
  markdown: string;
  globalMarkdownPath: string;
  updatedAt: string;
};

export function getStyleMemory(): Promise<StyleMemorySnapshotClient> {
  return jsonRequest<StyleMemorySnapshotClient>("/api/style-memory");
}

export function saveStyleMemoryRule(input: {
  rule: string;
  title?: string;
  category?: StyleMemoryCategoryClient;
  scope?: StyleMemoryScopeClient;
}): Promise<{ rule: StyleMemoryRuleClient; memory: StyleMemorySnapshotClient; deduplicated: boolean }> {
  return jsonRequest("/api/style-memory/rules", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function saveStyleMemoryFromReview(input: {
  threadId: string;
  scope?: StyleMemoryScopeClient;
  category?: StyleMemoryCategoryClient;
  customRule?: string;
}): Promise<{ rule: StyleMemoryRuleClient; memory: StyleMemorySnapshotClient; deduplicated: boolean }> {
  return jsonRequest("/api/style-memory/from-review", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function updateStyleMemoryRuleApi(
  id: string,
  patch: { scope?: StyleMemoryScopeClient; enabled?: boolean; title?: string; rule?: string; category?: StyleMemoryCategoryClient },
): Promise<{ rule: StyleMemoryRuleClient; memory: StyleMemorySnapshotClient }> {
  return jsonRequest(`/api/style-memory/rules/${encodeURIComponent(id)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
}

export function deleteStyleMemoryRuleApi(
  id: string,
  scope?: StyleMemoryScopeClient,
): Promise<{ deleted: boolean; memory: StyleMemorySnapshotClient }> {
  const qs = scope ? `?scope=${encodeURIComponent(scope)}` : "";
  return jsonRequest(`/api/style-memory/rules/${encodeURIComponent(id)}${qs}`, {
    method: "DELETE",
  });
}

// ── Review Threads (frame/range feedback -> submit to AI) ────────────────

export function getReviews(): Promise<ReviewStoreFile> {
  return jsonRequest<ReviewStoreFile>("/api/reviews");
}

export function createReviewThread(input: {
  startFrame: number;
  endFrame?: number;
  pinX?: number;
  pinY?: number;
  text: string;
  revision?: number;
  assignee?: string;
}): Promise<ReviewStoreFile> {
  return jsonRequest<ReviewStoreFile>("/api/reviews", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "create", ...input }),
  });
}

export function replyReviewThread(input: {
  id: string;
  role?: "user" | "ai";
  text: string;
  revision?: number;
  nextStatus?: ReviewStatus;
}): Promise<ReviewStoreFile> {
  return jsonRequest<ReviewStoreFile>("/api/reviews", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "reply", ...input }),
  });
}

export function updateReviewThreadStatus(id: string, status: ReviewStatus): Promise<ReviewStoreFile> {
  return jsonRequest<ReviewStoreFile>("/api/reviews", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "status", id, status }),
  });
}

export function updateReviewAssignee(assignee: string): Promise<ReviewStoreFile> {
  return jsonRequest<ReviewStoreFile>("/api/reviews", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "assignee", assignee }),
  });
}

export function deleteReviewThread(id: string): Promise<ReviewStoreFile> {
  return jsonRequest<ReviewStoreFile>("/api/reviews", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "delete", id }),
  });
}

export function submitReviewsToAI(input?: {
  assignee?: string;
  threadIds?: string[];
  extraInstruction?: string;
  mode?: "auto" | "ai-relay" | "mcp-handoff";
}): Promise<ReviewStoreFile & { submittedCount: number; mode: string; handoffFile?: string; dispatchPrompt?: string; message: string }> {
  return jsonRequest("/api/reviews/submit-to-ai", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input ?? {}),
  });
}

// ── SpaceCut 极简内层直连接口（复用后端 /api/omni/*） ────────────────
export function switchCanvasAspectApi(aspect: "original" | "16:9" | "9:16" | "3:4" | "4:3" | "1:1"): Promise<{ ok: boolean; aspect: string; width: number; height: number; revision: number }> {
  return jsonRequest("/api/omni/aspect", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ aspect }),
  });
}

export function scanRoughCutsDualApi(input: {
  tightness: "tight" | "natural" | "relaxed";
  includeFillers: boolean;
}): Promise<{ ok?: boolean; totalSavedSec: number; counts?: { total: number; silence: number; filler: number; repeat: number }; suggestions: CutSuggestion[]; message?: string }> {
  return jsonRequest("/api/omni/cuts-dual", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      tightness: input.tightness,
      includeSemanticFillers: input.includeFillers,
    }),
  });
}

export function scanClapNgApi(): Promise<{ ok?: boolean; clapsDetected: number; suggestions: CutSuggestion[]; message: string }> {
  return jsonRequest("/api/omni/clap-ng", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({}),
  });
}

export function purifyAudioApi(
  preset: "standard" | "studio_voice" | "vocal_crystal" | "vocal_isolate",
  layerId?: string,
): Promise<{ ok: boolean; preset: string; presetLabel?: string; purifiedRelativePath?: string; appliedLayerId?: string; message?: string }> {
  return jsonRequest("/api/omni/audio-purify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ preset, applyToTimeline: true, ...(layerId ? { layerId } : {}) }),
  });
}

export function extractAudioFromLayerApi(
  layerId?: string,
): Promise<{ ok: boolean; audioLayerId: string; sourceLayerId: string; assetId: string; artifact: ResolvedArtifactClient; message: string }> {
  return jsonRequest("/api/omni/extract-audio", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(layerId ? { layerId } : {}),
  });
}

// ── 双比例封面 (3:4 / 4:3) 自动识别、生成与内容矩阵一键投递 ─────────────
export type CoverAssetClient = {
  ratio: "3:4" | "4:3";
  relativePath: string;
  absolutePath: string;
  fileName: string;
  width: number;
  height: number;
  source: "skill" | "generated" | "uploaded";
  updatedAt: string;
  previewUrl: string;
};

export type ProjectCoversStateClient = {
  portrait3x4: CoverAssetClient | null;
  landscape4x3: CoverAssetClient | null;
  title: string;
  highlight: string;
  matrix: {
    detected: boolean;
    running: boolean;
    inboxDir: string | null;
    exePath: string | null;
  };
  updatedAt: string;
};

export function getProjectCovers(): Promise<ProjectCoversStateClient> {
  return jsonRequest<ProjectCoversStateClient>("/api/covers");
}

export function generateDualCoversApi(input?: {
  title?: string;
  highlight?: string;
  badge?: string;
  timeSec?: number;
}): Promise<ProjectCoversStateClient> {
  return jsonRequest<ProjectCoversStateClient>("/api/covers/generate", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input ?? {}),
  });
}

export function uploadProjectCoverApi(ratio: "3:4" | "4:3", file: File): Promise<ProjectCoversStateClient> {
  return jsonRequest<ProjectCoversStateClient>(
    `/api/covers/upload?ratio=${encodeURIComponent(ratio)}&name=${encodeURIComponent(file.name)}`,
    {
      method: "POST",
      headers: { "content-type": file.type || "image/png" },
      body: file,
    },
  );
}

export function sendPackageToMatrixApi(input?: {
  title?: string;
  body?: string;
  tags?: string[];
  autoGenerateCovers?: boolean;
}): Promise<{
  ok: boolean;
  draftId: string;
  inboxFile: string;
  matrixRunning: boolean;
  matrixExePath: string | null;
  videoPath: string;
  cover3x4Path: string;
  cover4x3Path: string;
  message: string;
}> {
  return jsonRequest("/api/matrix/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input ?? {}),
  });
}

// ── 多项独立导出（音频 MP3/WAV/M4A · 字幕 SRT/TXT） ──────────────────────
export type AudioExportFormatClient = "mp3" | "wav" | "m4a";
export type CaptionExportFormatClient = "srt" | "txt";

export type ExportedMediaFileClient = {
  kind: "audio" | "captions";
  format: AudioExportFormatClient | CaptionExportFormatClient;
  fileName: string;
  relativePath: string;
  absolutePath: string;
  sizeBytes: number;
  captionCount?: number;
  trackCount?: number;
};

export type ExportDiskInfoClient = {
  targetDir: string;
  defaultDir: string;
  isCustom: boolean;
  driveLabel: string;
  freeBytes: number;
  totalBytes: number;
  freeMB: number;
  lowSpace: boolean;
};

export function getExportDiskInfoApi(dir?: string): Promise<ExportDiskInfoClient> {
  const qs = dir && dir.trim() ? `?dir=${encodeURIComponent(dir.trim())}` : "";
  return jsonRequest(`/api/export/disk-info${qs}`);
}

export function exportMediaBundleApi(input: {
  includeAudio: boolean;
  audioFormat?: AudioExportFormatClient;
  includeCaptions: boolean;
  captionFormat?: CaptionExportFormatClient;
  baseName?: string;
  outputDir?: string;
}): Promise<{ ok: boolean; outputs: ExportedMediaFileClient[] }> {
  return jsonRequest("/api/export/media", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

// ── 本地离线字幕识别（whisper.cpp MIT + 本机 faster-whisper 自动复用） ────
export type CatalogAsrModelClient = {
  id: string;
  name: string;
  badge: string;
  description: string;
  fileName: string;
  sizeMB: number;
  recommended?: boolean;
};

export type DiscoveredAsrModelClient = {
  id: string;
  name: string;
  engine: "whisper-cpp" | "faster-whisper";
  format: "ggml" | "ctranslate2";
  source: "managed" | "custom" | "scanned";
  path: string;
  sizeBytes: number;
  sizeMB: number;
  ready: boolean;
  reason?: string;
  catalogId?: string;
};

export type AsrDownloadStateClient = {
  status: "idle" | "downloading" | "extracting" | "ready" | "error" | "canceled";
  modelId: string;
  modelName: string;
  stage: string;
  progress: number;
  downloadedBytes: number;
  totalBytes: number;
  error?: string;
  targetDir?: string;
  updatedAt: string;
};

export type AsrStatusClient = {
  ready: boolean;
  activeModel: DiscoveredAsrModelClient | null;
  models: DiscoveredAsrModelClient[];
  catalog: CatalogAsrModelClient[];
  config: {
    activeModelId: string;
    modelsDir: string;
    customDirs: string[];
    preferredLanguage: string;
  };
  runtimes: {
    whisperCliPath: string | null;
    fasterWhisperPython: string | null;
    canAutoDownloadRuntime: boolean;
  };
  download: AsrDownloadStateClient;
};

export function getAsrStatusApi(refresh = false): Promise<AsrStatusClient> {
  return jsonRequest<AsrStatusClient>(`/api/asr/status${refresh ? "?refresh=1" : ""}`);
}

export function scanAsrModelsApi(extraDir?: string): Promise<AsrStatusClient> {
  return jsonRequest<AsrStatusClient>("/api/asr/scan", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(extraDir ? { extraDir } : {}),
  });
}

export function saveAsrConfigApi(input: {
  activeModelId?: string;
  modelsDir?: string;
  customDirs?: string[];
  preferredLanguage?: string;
}): Promise<AsrStatusClient> {
  return jsonRequest<AsrStatusClient>("/api/asr/config", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function startAsrDownloadApi(input: {
  modelId: string;
  modelsDir?: string;
}): Promise<{ download: AsrDownloadStateClient }> {
  return jsonRequest("/api/asr/download", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

export function cancelAsrDownloadApi(): Promise<{ download: AsrDownloadStateClient }> {
  return jsonRequest("/api/asr/download/cancel", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
}

export function deleteAsrModelApi(modelId: string): Promise<AsrStatusClient> {
  return jsonRequest<AsrStatusClient>("/api/asr/model/delete", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ modelId }),
  });
}

export function transcribeLayerAsrApi(input: {
  layerId?: string;
  modelId?: string;
  language?: string;
  replaceExisting?: boolean;
}): Promise<{
  ok: boolean;
  count: number;
  elapsedMs: number;
  layerName: string;
  modelUsed: { id: string; name: string; engine: string; source: string };
  message: string;
}> {
  return jsonRequest("/api/asr/transcribe", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
}

export type VoiceIsolateStatusClient = {
  readySe48: boolean;
  readySpeakerIsolate: boolean;
  pythonReady: boolean;
  cudaAvailable: boolean;
  activeModelsDir: string;
  models: Array<{ id: string; name: string; sizeMB: number; installed: boolean; actualSizeMB?: number }>;
  install: { status: string; progress: number; stage: string; error?: string };
};

export function getVoiceIsolateStatusApi(refresh = false): Promise<VoiceIsolateStatusClient> {
  return jsonRequest<VoiceIsolateStatusClient>(`/api/voice-isolate/status${refresh ? "?refresh=1" : ""}`);
}

export type CaptionAiEnhanceResultClient = {
  ok: boolean;
  needsConfig?: boolean;
  needsTopup?: boolean;
  addedMotionCount: number;
  cutSuggestionCount: number;
  highlights?: Array<{ id: string; name: string; componentId: string; startSec: number; title: string }>;
  model?: string;
  summary?: string;
  message: string;
};

export function captionAiEnhanceApi(maxHighlights = 5): Promise<CaptionAiEnhanceResultClient> {
  return jsonRequest<CaptionAiEnhanceResultClient>("/api/omni/caption-ai-enhance", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ maxHighlights }),
  });
}

export type PublishPlatformCopyClient = {
  title: string;
  body: string;
  tags: string[];
};

export type MultiPlatformPublishCopyClient = {
  titles: string[];
  coverHighlight: string;
  platforms: {
    douyin: PublishPlatformCopyClient;
    xiaohongshu: PublishPlatformCopyClient;
    wechatVideo: PublishPlatformCopyClient;
    wechatArticle: PublishPlatformCopyClient;
  };
};

export function generatePublishCopyApi(currentTitle?: string): Promise<{
  ok: boolean;
  needsConfig?: boolean;
  needsTopup?: boolean;
  model?: string;
  copy?: MultiPlatformPublishCopyClient;
  message?: string;
}> {
  return jsonRequest("/api/omni/generate-publish-copy", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(currentTitle ? { currentTitle } : {}),
  });
}
