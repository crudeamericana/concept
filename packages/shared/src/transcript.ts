import { z } from 'zod';
import { DEFAULT_FILLER_WORDS, DEFAULT_LONG_PAUSE_MS } from './constants.js';
import { normalizeRanges, type TimeRange } from './edl.js';

export const TranscriptWordSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1),
  startMs: z.number().int().nonnegative(),
  endMs: z.number().int().nonnegative(),
  confidence: z.number().min(0).max(1).optional(),
});

export type TranscriptWord = z.infer<typeof TranscriptWordSchema>;

export const TranscriptSchema = z.object({
  version: z.literal(1),
  language: z.string().min(2).default('en'),
  modelId: z.string().min(1),
  words: z.array(TranscriptWordSchema),
});

export type Transcript = z.infer<typeof TranscriptSchema>;

export interface DetectedCleanupIntervals {
  fillerIntervals: TimeRange[];
  pauseIntervals: TimeRange[];
}

function normalizeToken(text: string): string {
  return text
    .toLowerCase()
    .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
    .trim();
}

/**
 * Detects filler words and long silent pauses from word-level transcript timestamps.
 * Pads cut boundaries carefully so surrounding speech stays natural.
 */
export function detectFillerAndPauseIntervals(
  words: readonly TranscriptWord[],
  options?: {
    fillerWords?: readonly string[];
    longPauseMs?: number;
    retainedPausePaddingMs?: number;
  }
): DetectedCleanupIntervals {
  const fillerSet = new Set(
    (options?.fillerWords ?? DEFAULT_FILLER_WORDS).map((w) => w.toLowerCase())
  );
  const longPauseMs = options?.longPauseMs ?? DEFAULT_LONG_PAUSE_MS;
  const retainedPausePaddingMs = options?.retainedPausePaddingMs ?? 250;

  const fillerIntervals: TimeRange[] = [];
  const pauseIntervals: TimeRange[] = [];

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (!word) continue;

    const clean = normalizeToken(word.text);
    const next = words[i + 1];

    // Check 2-word filler phrases like "you know"
    if (next) {
      const bigram = `${clean} ${normalizeToken(next.text)}`;
      if (fillerSet.has(bigram) && next.endMs > word.startMs) {
        fillerIntervals.push({ startMs: word.startMs, endMs: next.endMs });
        i += 1;
        continue;
      }
    }

    if (clean.length > 0 && fillerSet.has(clean) && word.endMs > word.startMs) {
      fillerIntervals.push({ startMs: word.startMs, endMs: word.endMs });
    }

    // Check gap to next word for long pauses
    if (next) {
      const gapMs = next.startMs - word.endMs;
      if (gapMs >= longPauseMs) {
        const cutStart = word.endMs + retainedPausePaddingMs;
        const cutEnd = next.startMs - retainedPausePaddingMs;
        if (cutEnd > cutStart) {
          pauseIntervals.push({ startMs: cutStart, endMs: cutEnd });
        }
      }
    }
  }

  return {
    fillerIntervals: normalizeRanges(fillerIntervals, 60),
    pauseIntervals: normalizeRanges(pauseIntervals),
  };
}
