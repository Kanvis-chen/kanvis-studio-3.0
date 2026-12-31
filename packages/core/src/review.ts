import { z } from "zod";

export const REVIEW_STATUSES = ["pending", "waiting_ai", "needs_review", "resolved"] as const;
export type ReviewStatus = (typeof REVIEW_STATUSES)[number];

export const reviewMessageSchema = z.object({
  id: z.string().min(1).max(128),
  role: z.enum(["user", "ai"]),
  text: z.string().min(1).max(6_000),
  revision: z.number().int().nonnegative().optional(),
  createdAt: z.string().datetime(),
}).strict();

export type ReviewMessage = z.infer<typeof reviewMessageSchema>;

export const reviewThreadSchema = z.object({
  id: z.string().min(1).max(128),
  startFrame: z.number().int().nonnegative(),
  endFrame: z.number().int().nonnegative().optional(),
  pinX: z.number().min(0).max(1).optional(),
  pinY: z.number().min(0).max(1).optional(),
  status: z.enum(REVIEW_STATUSES).default("pending"),
  createdRevision: z.number().int().nonnegative().default(0),
  updatedRevision: z.number().int().nonnegative().optional(),
  assignee: z.string().max(120).optional(),
  messages: z.array(reviewMessageSchema).min(1).max(100),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
}).strict().refine(
  (item) => item.endFrame === undefined || item.endFrame >= item.startFrame,
  "Review thread endFrame must be >= startFrame.",
);

export type ReviewThread = z.infer<typeof reviewThreadSchema>;

export const REVIEW_THREADS_MAX = 300;

export const reviewStoreFileSchema = z.object({
  schemaVersion: z.literal("1").default("1"),
  assignee: z.string().max(120).default("Kanvis AI 剪辑师"),
  threads: z.array(reviewThreadSchema).max(REVIEW_THREADS_MAX).default([]),
}).strict();

export type ReviewStoreFile = z.infer<typeof reviewStoreFileSchema>;

export function normalizeReviewThreads(threads: ReviewThread[]): ReviewThread[] {
  const seen = new Set<string>();
  const out: ReviewThread[] = [];
  for (const thread of threads) {
    if (seen.has(thread.id)) continue;
    seen.add(thread.id);
    out.push(thread);
    if (out.length >= REVIEW_THREADS_MAX) break;
  }
  return out.sort((a, b) => a.startFrame - b.startFrame || a.createdAt.localeCompare(b.createdAt));
}

export function upsertReviewThread(threads: ReviewThread[], next: ReviewThread): ReviewThread[] {
  const filtered = threads.filter((item) => item.id !== next.id);
  return normalizeReviewThreads([...filtered, next]);
}

export function appendReviewMessage(
  threads: ReviewThread[],
  threadId: string,
  message: ReviewMessage,
  nextStatus?: ReviewStatus,
): ReviewThread[] {
  return normalizeReviewThreads(
    threads.map((thread) => {
      if (thread.id !== threadId) return thread;
      return {
        ...thread,
        status: nextStatus ?? thread.status,
        ...(message.revision !== undefined ? { updatedRevision: message.revision } : {}),
        messages: [...thread.messages, message],
        updatedAt: message.createdAt,
      };
    }),
  );
}

export function setReviewThreadStatus(threads: ReviewThread[], threadId: string, status: ReviewStatus): ReviewThread[] {
  const now = new Date().toISOString();
  return normalizeReviewThreads(
    threads.map((thread) => (thread.id === threadId ? { ...thread, status, updatedAt: now } : thread)),
  );
}

export function removeReviewThread(threads: ReviewThread[], threadId: string): ReviewThread[] {
  return threads.filter((thread) => thread.id !== threadId);
}
