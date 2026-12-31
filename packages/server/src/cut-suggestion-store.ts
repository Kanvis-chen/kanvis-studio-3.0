import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

import {
  cutSuggestionSchema,
  cutSuggestionStoreFileSchema,
  normalizeCutSuggestions,
  type CutSuggestion,
} from "@visualhyper/core";

import { assertPathInside } from "./paths.js";

export class CutSuggestionStore {
  readonly projectDir: string;
  readonly suggestionsFile: string;
  private writeQueue: Promise<unknown> = Promise.resolve();

  constructor(projectDir: string) {
    this.projectDir = path.resolve(projectDir);
    this.suggestionsFile = assertPathInside(this.projectDir, path.join(this.projectDir, ".visualhyper", "cut-suggestions.json"));
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.catch(() => undefined).then(op);
    this.writeQueue = next;
    return next;
  }

  async load(): Promise<CutSuggestion[]> {
    try {
      const raw = await readFile(this.suggestionsFile, "utf8");
      return normalizeCutSuggestions(cutSuggestionStoreFileSchema.parse(JSON.parse(raw)).suggestions);
    } catch {
      return [];
    }
  }

  private async writeNow(suggestions: CutSuggestion[]): Promise<CutSuggestion[]> {
    const normalized = normalizeCutSuggestions(suggestions);
    const payload = cutSuggestionStoreFileSchema.parse({
      schemaVersion: "1",
      suggestions: normalized,
      updatedAt: new Date().toISOString(),
    });
    await mkdir(path.dirname(this.suggestionsFile), { recursive: true });
    const temp = `${this.suggestionsFile}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", flag: "wx" });
    try {
      await rename(temp, this.suggestionsFile);
    } catch (error) {
      await unlink(temp).catch(() => undefined);
      throw error;
    }
    return normalized;
  }

  async replaceAll(suggestionsInput: CutSuggestion[]): Promise<CutSuggestion[]> {
    const validated = suggestionsInput.map((item) => cutSuggestionSchema.parse(item));
    return this.enqueue(async () => this.writeNow(validated));
  }

  async setSelected(id: string, selected: boolean): Promise<CutSuggestion[]> {
    return this.enqueue(async () => {
      const current = await this.load();
      return this.writeNow(current.map((item) => (item.id === id ? { ...item, selected } : item)));
    });
  }

  async clear(): Promise<CutSuggestion[]> {
    return this.enqueue(async () => this.writeNow([]));
  }
}
