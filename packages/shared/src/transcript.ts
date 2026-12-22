import { z } from 'zod';
import { DEFAULT_FILLER_WORDS, DEFAULT_LONG_PAUSE_MS } from './constants.js';
import { normalizeRanges, type ProjectEdl, type TimeRange } from './edl.js';

export const TranscriptWordSchema = z
  .object({
    id: z.string().min(1).max(64),
    text: z.string().min(1).max(256),
    startMs: z.number().int().nonnegative(),
    endMs: z.number().int().nonnegative(),
    confidence: z.number().min(0).max(1).optional(),
  })
  .refine((w) => w.endMs >= w.startMs, {
    message: 'word endMs must be >= startMs',
  });

export type TranscriptWord = z.infer<typeof TranscriptWordSchema>;

export const TranscriptSchema = z.object({
  version: z.literal(1),
  language: z.string().min(2).max(16).default('en'),
  modelId: z.string().min(1).max(128),
  words: z.array(TranscriptWordSchema).max(200_000),
});

export type Transcript = z.infer<typeof TranscriptSchema>;

export interface DetectedCleanupIntervals {
  fillerIntervals: TimeRange[];
  pauseIntervals: TimeRange[];
}

function normalizeToken(text: string): string {
  return text
    .toLowerCase()
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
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
    let pauseOriginWord: TranscriptWord = word;
    let pauseNextWord: TranscriptWord | undefined = next;

    // Check 2-word filler phrases like "you know" (only within same clause and <= 500ms gap)
    const hasTerminalPunctuation = /[.!?]$/.test(word.text.trim());
    if (
      next &&
      !hasTerminalPunctuation &&
      next.startMs - word.endMs <= 500 &&
      fillerSet.has(`${clean} ${normalizeToken(next.text)}`) &&
      next.endMs > word.startMs
    ) {
      fillerIntervals.push({ startMs: word.startMs, endMs: next.endMs });
      pauseOriginWord = next;
      pauseNextWord = words[i + 2];
      i += 1;
    } else if (clean.length > 0 && fillerSet.has(clean) && word.endMs > word.startMs) {
      fillerIntervals.push({ startMs: word.startMs, endMs: word.endMs });
    }

    // Check gap to following word for long pauses (including after bigram fillers)
    if (pauseNextWord) {
      const gapMs = pauseNextWord.startMs - pauseOriginWord.endMs;
      if (gapMs >= longPauseMs) {
        const cutStart = pauseOriginWord.endMs + retainedPausePaddingMs;
        const cutEnd = pauseNextWord.startMs - retainedPausePaddingMs;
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
    if (next && !/[.!?]$/.test(token) && fillerSet.has(`${norm} ${normalizeToken(next)}`)) {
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
  const safeSpeed = Number.isFinite(edl.speed) && edl.speed > 0 ? edl.speed : 1;
  const segments = normalizeRanges(edl.keepSegments);
  const remappedWords: TranscriptWord[] = [];

  let cumulativeRawMs = 0;
  const segmentOffsets = segments.map((seg) => {
    const entry = { seg, rawOffsetMs: cumulativeRawMs };
    cumulativeRawMs += seg.endMs - seg.startMs;
    return entry;
  });

  for (const word of transcript.words) {
    const wStart = Math.min(word.startMs, word.endMs);
    const wEnd = Math.max(word.startMs, word.endMs);
    const midMs = (wStart + wEnd) / 2;
    const match = segmentOffsets.find(
      ({ seg }) => midMs >= seg.startMs && midMs <= seg.endMs
    );
    if (!match) continue;

    const segEndEditedMs = Math.round(
      (match.rawOffsetMs + (match.seg.endMs - match.seg.startMs)) / safeSpeed
    );
    const clampedStart = Math.min(match.seg.endMs, Math.max(match.seg.startMs, wStart));
    const clampedEnd = Math.min(match.seg.endMs, Math.max(clampedStart, wEnd));
    const editedStartMs = Math.min(
      segEndEditedMs,
      Math.round((match.rawOffsetMs + (clampedStart - match.seg.startMs)) / safeSpeed)
    );
    const rawEditedEndMs = Math.round(
      (match.rawOffsetMs + (clampedEnd - match.seg.startMs)) / safeSpeed
    );
    const editedEndMs = Math.min(
      segEndEditedMs,
      Math.max(editedStartMs, rawEditedEndMs)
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
