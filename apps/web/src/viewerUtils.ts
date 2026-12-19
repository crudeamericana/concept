import type { Transcript, TranscriptWord } from '@freeloom/shared';

export function formatTimeMs(ms: number): string {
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
  const safe = Math.max(0, Math.floor(ms));
  const hours = Math.floor(safe / 3_600_000);
  const mins = Math.floor((safe % 3_600_000) / 60_000);
  const secs = Math.floor((safe % 60_000) / 1000);
  const millis = safe % 1000;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}.${String(millis).padStart(3, '0')}`;
}

export function computeMarkerPercent(timestampMs: number, durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  return Math.max(0, Math.min(100, (timestampMs / durationMs) * 100));
}

/**
 * Converts a word-level Transcript into standard WebVTT closed caption cues
 * (grouped cleanly into <= 8-word / <= 3.5-second cues) for client-side <track> captions.
 */
export function transcriptToWebVtt(transcript: Transcript): string {
  const lines: string[] = ['WEBVTT', ''];
  let cueWords: TranscriptWord[] = [];

  const flush = () => {
    if (cueWords.length === 0) return;
    const first = cueWords[0]!;
    const last = cueWords[cueWords.length - 1]!;
    const endMs = Math.max(first.startMs + 200, last.endMs);
    lines.push(`${formatVttTimestamp(first.startMs)} --> ${formatVttTimestamp(endMs)}`);
    lines.push(cueWords.map((w) => w.text.trim()).join(' '));
    lines.push('');
    cueWords = [];
  };

  for (const word of transcript.words) {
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

  return lines.join('\n');
}
