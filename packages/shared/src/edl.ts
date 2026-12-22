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
 * Filters non-finite values and clamps/rounds BEFORE verifying endMs > startMs
 * so zero-length or negative ranges can never survive.
 */
export function normalizeRanges(ranges: readonly TimeRange[], mergeGapMs = 0): TimeRange[] {
  const safeGap = Number.isFinite(mergeGapMs) ? Math.max(0, mergeGapMs) : 0;
  const valid = ranges
    .filter((r) => Number.isFinite(r.startMs) && Number.isFinite(r.endMs))
    .map((r) => ({
      startMs: Math.max(0, Math.round(r.startMs)),
      endMs: Math.max(0, Math.round(r.endMs)),
    }))
    .filter((r) => r.endMs > r.startMs)
    .sort((a, b) => a.startMs - b.startMs);

  const merged: TimeRange[] = [];
  for (const current of valid) {
    const prev = merged[merged.length - 1];
    if (!prev || current.startMs > prev.endMs + safeGap) {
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
  const safeSpeed = Number.isFinite(edl.speed) && edl.speed > 0 ? edl.speed : 1;
  const rawKeptMs = normalizeRanges(edl.keepSegments).reduce(
    (sum, seg) => sum + (seg.endMs - seg.startMs),
    0
  );
  return Math.round(rawKeptMs / safeSpeed);
}

/**
 * Clamps all keepSegments to [trimStartMs, trimEndMs], preserving internal cuts.
 * Never resurrects deleted cut regions if the trim window falls inside a gap.
 */
export function trimEdlBounds(
  keepSegments: readonly TimeRange[],
  trimStartMs: number,
  trimEndMs: number,
  minSegmentMs = 100
): TimeRange[] {
  const normalized = normalizeRanges(keepSegments);
  if (!Number.isFinite(trimStartMs) || !Number.isFinite(trimEndMs)) {
    return normalized;
  }
  const start = Math.max(0, Math.round(trimStartMs));
  const end = Math.round(trimEndMs);
  if (end - start < minSegmentMs) return normalized;

  const clamped: TimeRange[] = [];
  for (const seg of normalized) {
    const s = Math.max(seg.startMs, start);
    const e = Math.min(seg.endMs, end);
    if (e - s >= minSegmentMs) {
      clamped.push({ startMs: s, endMs: e });
    }
  }
  return clamped.length > 0 ? clamped : normalized;
}

/**
 * Splits a kept segment containing `splitMs` into two adjacent segments so either half can be cut.
 * Does not merge adjacent segments back together, preserving the explicit split boundary.
 */
export function splitSegmentAt(
  keepSegments: readonly TimeRange[],
  splitMs: number,
  minPieceMs = 150
): TimeRange[] {
  if (!Number.isFinite(splitMs)) {
    return keepSegments.map((s) => ({ ...s }));
  }
  const target = Math.round(splitMs);
  const out: TimeRange[] = [];

  for (const seg of keepSegments) {
    if (target - seg.startMs >= minPieceMs && seg.endMs - target >= minPieceMs) {
      out.push({ startMs: seg.startMs, endMs: target });
      out.push({ startMs: target, endMs: seg.endMs });
    } else {
      out.push({ ...seg });
    }
  }
  return out;
}

/**
 * Removes a single segment by index, keeping at least 1 segment so the EDL stays valid.
 */
export function removeSegmentAt(keepSegments: readonly TimeRange[], index: number): TimeRange[] {
  if (keepSegments.length <= 1 || index < 0 || index >= keepSegments.length) {
    return keepSegments.map((s) => ({ ...s }));
  }
  return keepSegments.filter((_, i) => i !== index).map((s) => ({ ...s }));
}

/**
 * Given a raw playback position in the master video, returns:
 * - `null` if `currentMs` is inside a kept segment (continue playing normally)
 * - the next kept segment's `startMs` if `currentMs` falls inside a cut region
 * - `'end'` if `currentMs` is past the final kept segment (pause/end preview)
 */
export function findNextKeptTimeMs(
  keepSegments: readonly TimeRange[],
  currentMs: number
): number | 'end' | null {
  const ordered = [...keepSegments].sort((a, b) => a.startMs - b.startMs);
  if (ordered.length === 0) return 'end';
  if (!Number.isFinite(currentMs)) return ordered[0]!.startMs;
  for (const seg of ordered) {
    if (currentMs >= seg.startMs && currentMs < seg.endMs) {
      return null;
    }
    if (currentMs < seg.startMs) {
      return seg.startMs;
    }
  }
  return 'end';
}
