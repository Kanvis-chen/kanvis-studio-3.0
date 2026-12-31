import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  applyProjectOperations,
  createVisualHyperProject,
  redoProject,
  interruptRunningJobs,
  upsertProjectJob,
  undoProject,
  visualHyperProjectSchema,
  type Asset,
  type Caption,
  type ProjectOperation,
  type Job,
  type VisualHyperProject,
} from "@visualhyper/core";

import { canonicalProjectDir, projectFileFor } from "./paths.js";
import { syncProjectCaptionProjection } from "./caption-projection.js";

const writeQueues = new Map<string, Promise<unknown>>();

async function atomicWriteJson(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
  try {
    await rename(temporary, filePath);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

function enqueue<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const previous = writeQueues.get(key) ?? Promise.resolve();
  const current = previous.catch(() => undefined).then(operation);
  writeQueues.set(key, current);
  const cleanup = () => {
    if (writeQueues.get(key) === current) writeQueues.delete(key);
  };
  void current.then(cleanup, cleanup);
  return current;
}

export class ProjectStore {
  readonly projectDir: string;
  readonly projectFile: string;

  private constructor(projectDir: string) {
    this.projectDir = projectDir;
    this.projectFile = projectFileFor(projectDir);
  }

  static async open(projectDir: string): Promise<ProjectStore> {
    return new ProjectStore(await canonicalProjectDir(projectDir));
  }

  async exists(): Promise<boolean> {
    return readFile(this.projectFile).then(() => true).catch(() => false);
  }

  async create(input: {
    title?: string | undefined;
    overwrite?: boolean | undefined;
    blank?: boolean | undefined;
    width?: number | undefined;
    height?: number | undefined;
    fps?: number | undefined;
    durationMs?: number | undefined;
  } = {}): Promise<VisualHyperProject> {
    return enqueue(this.projectFile, async () => {
      if (!input.overwrite && await this.exists()) return this.load();
      const base = createVisualHyperProject(input.title ? { title: input.title } : {});
      const project: VisualHyperProject = {
        ...base,
        settings: {
          ...base.settings,
          ...(input.width !== undefined ? { width: Math.max(160, Math.round(input.width)) } : {}),
          ...(input.height !== undefined ? { height: Math.max(160, Math.round(input.height)) } : {}),
          ...(input.fps !== undefined ? { fps: Math.max(15, Math.min(120, Math.round(input.fps))) } : {}),
          ...(input.durationMs !== undefined ? { durationMs: Math.max(1000, Math.round(input.durationMs)) } : {}),
        },
        ...(input.blank ? {
          scenes: [],
          captions: [],
          audio: [],
          tracks: [
            { id: "track-scenes", kind: "scene" as const, name: "场景", itemIds: [], locked: false, muted: false },
            { id: "track-captions", kind: "caption" as const, name: "字幕", itemIds: [], locked: false, muted: false },
            { id: "track-audio", kind: "audio" as const, name: "音频", itemIds: [], locked: false, muted: false },
          ],
        } : {}),
      };
      await atomicWriteJson(this.projectFile, project);
      return project;
    });
  }

  async setCaptions(input: { captions: Caption[]; minDurationMs?: number | undefined }): Promise<VisualHyperProject> {
    return enqueue(this.projectFile, async () => {
      const current = await this.load();
      const nextTracks = current.tracks.map((track) =>
        track.kind === "caption" ? { ...track, itemIds: input.captions.map((c) => c.id) } : track,
      );
      const nextDurationMs = input.minDurationMs && input.minDurationMs > current.settings.durationMs
        ? Math.round(input.minDurationMs)
        : current.settings.durationMs;
      const project: VisualHyperProject = {
        ...current,
        settings: { ...current.settings, durationMs: nextDurationMs },
        tracks: nextTracks,
        captions: input.captions,
        updatedAt: new Date().toISOString(),
        revision: current.revision + 1,
      };
      await atomicWriteJson(this.projectFile, project);
      await syncProjectCaptionProjection(this.projectDir, project);
      return project;
    });
  }

  async updateCanvasSettings(patch: { width?: number | undefined; height?: number | undefined; fps?: number | undefined; durationMs?: number | undefined }): Promise<VisualHyperProject> {
    return enqueue(this.projectFile, async () => {
      const current = await this.load();
      const project: VisualHyperProject = {
        ...current,
        settings: {
          ...current.settings,
          ...(patch.width !== undefined ? { width: Math.max(160, Math.round(patch.width)) } : {}),
          ...(patch.height !== undefined ? { height: Math.max(160, Math.round(patch.height)) } : {}),
          ...(patch.fps !== undefined ? { fps: Math.max(15, Math.min(120, Math.round(patch.fps))) } : {}),
          ...(patch.durationMs !== undefined ? { durationMs: Math.max(1000, Math.round(patch.durationMs)) } : {}),
        },
        updatedAt: new Date().toISOString(),
        revision: current.revision + 1,
      };
      await atomicWriteJson(this.projectFile, project);
      return project;
    });
  }

  async load(): Promise<VisualHyperProject> {
    const raw = await readFile(this.projectFile, "utf8");
    return visualHyperProjectSchema.parse(JSON.parse(raw));
  }

  async apply(input: { baseRevision: number; operations: ProjectOperation[]; label?: string }): Promise<VisualHyperProject> {
    return enqueue(this.projectFile, async () => {
      const current = await this.load();
      const result = applyProjectOperations(current, input).project;
      await atomicWriteJson(this.projectFile, result);
      await syncProjectCaptionProjection(this.projectDir, result);
      return result;
    });
  }

  async undo(): Promise<VisualHyperProject> {
    return enqueue(this.projectFile, async () => {
      const project = undoProject(await this.load());
      await atomicWriteJson(this.projectFile, project);
      await syncProjectCaptionProjection(this.projectDir, project);
      return project;
    });
  }

  async redo(): Promise<VisualHyperProject> {
    return enqueue(this.projectFile, async () => {
      const project = redoProject(await this.load());
      await atomicWriteJson(this.projectFile, project);
      await syncProjectCaptionProjection(this.projectDir, project);
      return project;
    });
  }

  async upsertJob(job: Job): Promise<VisualHyperProject> {
    return enqueue(this.projectFile, async () => {
      const project = upsertProjectJob(await this.load(), job);
      await atomicWriteJson(this.projectFile, project);
      return project;
    });
  }

  async addAsset(input: { asset: Asset }): Promise<VisualHyperProject> {
    return enqueue(this.projectFile, async () => {
      const current = await this.load();
      if (current.assets.some((item) => item.id === input.asset.id)) return current;
      const project = { ...current, assets: [...current.assets, input.asset], updatedAt: new Date().toISOString(), revision: current.revision + 1 };
      await atomicWriteJson(this.projectFile, project);
      return project;
    });
  }

  async recoverInterruptedJobs(): Promise<VisualHyperProject> {
    return enqueue(this.projectFile, async () => {
      const current = await this.load();
      const project = interruptRunningJobs(current);
      if (project !== current) await atomicWriteJson(this.projectFile, project);
      return project;
    });
  }
}
