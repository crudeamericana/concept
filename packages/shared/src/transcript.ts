import { z } from 'zod';
import { DEFAULT_FILLER_WORDS, DEFAULT_LONG_PAUSE_MS } from './constants.js';
import { normalizeRanges, type ProjectEdl, type TimeRange } from './edl.js';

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

const TITLE_GREETINGS = new Set([
  'hey',
  'hi',
  'hello',
  'alright',
  'okay',
  'ok',
  'so',
  'well',
  'everyone',
  'team',
  'guys',
  'folks',
  'welcome',
]);

/**
 * Deterministic zero-download local auto-title generator.
 * Strips opening greetings & filler words from the first sentence/clause of a transcript
 * and returns a clean, concise title (<= 60 chars). Works completely offline with no LLM.
 */
export function generateExtractiveTitle(transcript: Pick<Transcript, 'words'>): string {
  const fillerSet = new Set<string>(DEFAULT_FILLER_WORDS);
  const rawTokens = transcript.words.map((w) => w.text.trim()).filter(Boolean);
  if (rawTokens.length === 0) return 'Untitled Recording';

  const cleaned: string[] = [];
  for (let i = 0; i < rawTokens.length; i++) {
    const token = rawTokens[i]!;
    const norm = normalizeToken(token);
    const next = rawTokens[i + 1];
    if (next && fillerSet.has(`${norm} ${normalizeToken(next)}`)) {
      i += 1;
      continue;
    }
    if (fillerSet.has(norm)) continue;
    // Skip leading conversational fillers/greetings ("Hey everyone, so today...")
    if (cleaned.length === 0 && (TITLE_GREETINGS.has(norm) || norm === 'today')) continue;
    cleaned.push(token);
    // Stop cleanly at end of first complete sentence once we have >= 4 meaningful words
    if (cleaned.length >= 4 && /[.!?]$/.test(token)) break;
    if (cleaned.length >= 10) break;
  }

  const chosen = (cleaned.length > 0 ? cleaned : rawTokens.slice(0, 8))
    .join(' ')
    .replace(/[.!?,;:]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!chosen) return 'Untitled Recording';
  const capitalized = chosen.charAt(0).toUpperCase() + chosen.slice(1);
  return capitalized.length <= 60 ? capitalized : `${capitalized.slice(0, 57).trimEnd()}…`;
}

/**
 * Remaps word-level timestamps from the master recording timeline onto the edited EDL timeline
 * (dropping cut words and scaling kept timestamps by `edl.speed`) so shared captions and
 * clickable transcript words stay frame-accurate on edited exports.
 */
export function remapTranscriptToEditedTimeline(
  transcript: Transcript,
  edl: Pick<ProjectEdl, 'keepSegments' | 'speed'>
): Transcript {
  const segments = normalizeRanges(edl.keepSegments);
  const remappedWords: TranscriptWord[] = [];

  let cumulativeRawMs = 0;
  const segmentOffsets = segments.map((seg) => {
    const entry = { seg, rawOffsetMs: cumulativeRawMs };
    cumulativeRawMs += seg.endMs - seg.startMs;
    return entry;
  });

  for (const word of transcript.words) {
    const midMs = (word.startMs + word.endMs) / 2;
    const match = segmentOffsets.find(
      ({ seg }) => midMs >= seg.startMs && midMs <= seg.endMs
    );
    if (!match) continue;

    const clampedStart = Math.max(match.seg.startMs, word.startMs);
    const clampedEnd = Math.min(match.seg.endMs, Math.max(clampedStart + 10, word.endMs));
    const editedStartMs = Math.round(
      (match.rawOffsetMs + (clampedStart - match.seg.startMs)) / edl.speed
    );
    const editedEndMs = Math.max(
      editedStartMs + 20,
      Math.round((match.rawOffsetMs + (clampedEnd - match.seg.startMs)) / edl.speed)
    );

    remappedWords.push({
      ...word,
      startMs: editedStartMs,
      endMs: editedEndMs,
    });
  }

  return {
    ...transcript,
    words: remappedWords,
  };
}
