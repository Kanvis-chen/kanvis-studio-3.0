import { z } from "zod";

export const CUT_SUGGESTION_KINDS = ["silence", "filler", "repeat", "manual"] as const;
export type CutSuggestionKind = (typeof CUT_SUGGESTION_KINDS)[number];

export const CUT_SUGGESTION_SOURCES = ["local-audio", "caption-gap", "ai-skill", "manual"] as const;
export type CutSuggestionSource = (typeof CUT_SUGGESTION_SOURCES)[number];

export const cutRangeSchema = z.object({
  startFrame: z.number().int().nonnegative(),
  endFrame: z.number().int().positive(),
}).strict().refine((item) => item.endFrame > item.startFrame, "Cut range endFrame must be greater than startFrame.");

export type CutRange = z.infer<typeof cutRangeSchema>;

export const cutSuggestionSchema = z.object({
  id: z.string().min(1).max(128),
  startFrame: z.number().int().nonnegative(),
  endFrame: z.number().int().positive(),
  kind: z.enum(CUT_SUGGESTION_KINDS).default("silence"),
  reason: z.string().min(1).max(240),
  confidence: z.number().min(0).max(1).default(0.85),
  selected: z.boolean().default(true),
  source: z.enum(CUT_SUGGESTION_SOURCES).default("local-audio"),
  createdAt: z.string().datetime(),
}).strict().refine((item) => item.endFrame > item.startFrame, "Cut suggestion endFrame must be greater than startFrame.");

export type CutSuggestion = z.infer<typeof cutSuggestionSchema>;

export const cutSuggestionStoreFileSchema = z.object({
  schemaVersion: z.literal("1").default("1"),
  suggestions: z.array(cutSuggestionSchema).max(500).default([]),
  updatedAt: z.string().datetime().optional(),
}).strict();

export type CutSuggestionStoreFile = z.infer<typeof cutSuggestionStoreFileSchema>;

/**
 * Sort and merge overlapping or adjacent cut ranges into canonical disjoint intervals.
 */
export function normalizeCutRanges(ranges: CutRange[]): CutRange[] {
  const valid = ranges
    .filter((r) => Number.isInteger(r.startFrame) && Number.isInteger(r.endFrame) && r.startFrame >= 0 && r.endFrame > r.startFrame)
    .sort((a, b) => a.startFrame - b.startFrame || a.endFrame - b.endFrame);
  const merged: CutRange[] = [];
  for (const r of valid) {
    const prev = merged.at(-1);
    if (prev && r.startFrame <= prev.endFrame) {
      prev.endFrame = Math.max(prev.endFrame, r.endFrame);
    } else {
      merged.push({ startFrame: r.startFrame, endFrame: r.endFrame });
    }
  }
  return merged;
}

export function normalizeCutSuggestions(suggestions: CutSuggestion[]): CutSuggestion[] {
  const seen = new Set<string>();
  const out: CutSuggestion[] = [];
  for (const item of suggestions) {
    if (seen.has(item.id) || item.endFrame <= item.startFrame) continue;
    seen.add(item.id);
    out.push(item);
    if (out.length >= 500) break;
  }
  return out.sort((a, b) => a.startFrame - b.startFrame || a.endFrame - b.endFrame || a.id.localeCompare(b.id));
}
