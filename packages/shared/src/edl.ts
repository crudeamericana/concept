import { z } from 'zod';
import { PLAYBACK_SPEEDS } from './constants.js';

export const TimeRangeSchema = z
  .object({
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().positive(),
  })
  .refine((r) => r.endMs > r.startMs, {
    message: 'endMs must be strictly greater than startMs',
  });

export type TimeRange = z.infer<typeof TimeRangeSchema>;

export const ProjectEdlSchema = z.object({
  version: z.literal(1),
  speed: z.number().refine((v) => (PLAYBACK_SPEEDS as readonly number[]).includes(v), {
    message: `speed must be one of ${PLAYBACK_SPEEDS.join(', ')}`,
  }),
  audioCleanup: z.boolean(),
  keepSegments: z.array(TimeRangeSchema).min(1),
});

export type ProjectEdl = z.infer<typeof ProjectEdlSchema>;

/**
 * Sorts and merges overlapping or adjacent time ranges.
 */
export function normalizeRanges(ranges: readonly TimeRange[], mergeGapMs = 0): TimeRange[] {
  const valid = ranges
    .filter((r) => r.endMs > r.startMs)
    .map((r) => ({ startMs: Math.max(0, Math.round(r.startMs)), endMs: Math.round(r.endMs) }))
    .sort((a, b) => a.startMs - b.startMs);

  const merged: TimeRange[] = [];
  for (const current of valid) {
    const prev = merged[merged.length - 1];
    if (!prev || current.startMs > prev.endMs + mergeGapMs) {
      merged.push(current);
    } else {
      prev.endMs = Math.max(prev.endMs, current.endMs);
    }
  }
  return merged;
}

/**
 * Subtracts excluded intervals (e.g., deleted transcript words or long pauses)
 * from a list of keepSegments, preserving non-empty remaining ranges.
 */
export function subtractExcludedIntervals(
  keepSegments: readonly TimeRange[],
  excluded: readonly TimeRange[],
  minSegmentMs = 50
): TimeRange[] {
  const normKeep = normalizeRanges(keepSegments);
  const normExcl = normalizeRanges(excluded);
  if (normExcl.length === 0) return normKeep;

  const result: TimeRange[] = [];

  for (const seg of normKeep) {
    let cursor = seg.startMs;

    for (const ex of normExcl) {
      if (ex.endMs <= cursor) continue;
      if (ex.startMs >= seg.endMs) break;

      if (ex.startMs > cursor) {
        const pieceEnd = Math.min(ex.startMs, seg.endMs);
        if (pieceEnd - cursor >= minSegmentMs) {
          result.push({ startMs: cursor, endMs: pieceEnd });
        }
      }
      cursor = Math.max(cursor, ex.endMs);
      if (cursor >= seg.endMs) break;
    }

    if (cursor < seg.endMs && seg.endMs - cursor >= minSegmentMs) {
      result.push({ startMs: cursor, endMs: seg.endMs });
    }
  }

  return result;
}

/**
 * Computes final exported duration in milliseconds given keepSegments and speed.
 */
export function computeEditedDurationMs(edl: Pick<ProjectEdl, 'keepSegments' | 'speed'>): number {
  const rawKeptMs = normalizeRanges(edl.keepSegments).reduce(
    (sum, seg) => sum + (seg.endMs - seg.startMs),
    0
  );
  return Math.round(rawKeptMs / edl.speed);
}
