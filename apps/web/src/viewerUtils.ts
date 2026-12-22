import type { Transcript, TranscriptWord } from '@yarn/shared';

export function formatTimeMs(ms: number): string {
  if (!Number.isFinite(ms)) return '0:00';
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) {
    return `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

function formatVttTimestamp(ms: number): string {
  const safe = Number.isFinite(ms) ? Math.max(0, Math.floor(ms)) : 0;
  const hours = Math.floor(safe / 3_600_000);
  const mins = Math.floor((safe % 3_600_000) / 60_000);
  const secs = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

function sanitizeVttText(text: string): string {
  return text
    .replace(/[\r\n]+/g, ' ')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .trim();
}

export function computeMarkerPercent(timestampMs: number, durationMs: number): number {
  if (!Number.isFinite(timestampMs) || !Number.isFinite(durationMs) || durationMs <= 0) return 0;
  return Math.max(0, Math.min(100, (timestampMs / durationMs) * 100));
}

/**
 * Converts a word-level Transcript into standard WebVTT closed caption cues
 * (grouped cleanly into <= 8-word / <= 3.5-second non-overlapping cues) for client-side <track> captions.
 */
export function transcriptToWebVtt(transcript: Transcript): string {
  const sortedWords = [...transcript.words]
    .filter((w) => Number.isFinite(w.startMs) && Number.isFinite(w.endMs))
    .map((w) => ({
      ...w,
      startMs: Math.max(0, Math.min(w.startMs, w.endMs)),
      endMs: Math.max(0, Math.max(w.startMs, w.endMs)),
    }))
    .sort((a, b) => a.startMs - b.startMs);

  const cues: { startMs: number; endMs: number; text: string }[] = [];
  let cueWords: TranscriptWord[] = [];

  const flush = () => {
    if (cueWords.length === 0) return;
    const first = cueWords[0]!;
    const last = cueWords[cueWords.length - 1]!;
    const text = cueWords
      .map((w) => sanitizeVttText(w.text))
      .filter(Boolean)
      .join(' ');
    if (text) {
      cues.push({
        startMs: first.startMs,
        endMs: Math.max(first.startMs + 200, last.endMs),
        text,
      });
    }
    cueWords = [];
  };

  for (const word of sortedWords) {
    const first = cueWords[0];
    const prev = cueWords[cueWords.length - 1];
    const exceedsDuration = first && word.endMs - first.startMs > 3500;
    const hasLongGap = prev && word.startMs - prev.endMs > 1000;
    const exceedsWords = cueWords.length >= 8;

    if (exceedsDuration || hasLongGap || exceedsWords) {
      flush();
    }
    cueWords.push(word);
  }
  flush();

  const lines: string[] = ['WEBVTT', ''];
  for (let i = 0; i < cues.length; i++) {
    const cue = cues[i]!;
    const next = cues[i + 1];
    const clampedEnd =
      next && next.startMs > cue.startMs ? Math.min(cue.endMs, next.startMs) : cue.endMs;
    lines.push(`${formatVttTimestamp(cue.startMs)} --> ${formatVttTimestamp(clampedEnd)}`);
    lines.push(cue.text);
    lines.push('');
  }

  return lines.join('\n');
}
