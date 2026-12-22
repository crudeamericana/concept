import { describe, expect, it } from 'vitest';
import { computeMarkerPercent, formatTimeMs, transcriptToWebVtt } from '../viewerUtils.js';

describe('Web viewer utilities', () => {
  it('formats playback timestamps accurately', () => {
    expect(formatTimeMs(0)).toBe('0:00');
    expect(formatTimeMs(65_000)).toBe('1:05');
    expect(formatTimeMs(3_661_000)).toBe('1:01:01');
  });

  it('clamps timeline marker percentages to 0..100', () => {
    expect(computeMarkerPercent(5000, 10_000)).toBe(50);
    expect(computeMarkerPercent(25_000, 10_000)).toBe(100);
    expect(computeMarkerPercent(1000, 0)).toBe(0);
  });

  it('converts word-level transcript JSON into valid WebVTT cues', () => {
    const vtt = transcriptToWebVtt({
      version: 1,
      language: 'en',
      modelId: 'ggml-base.en',
      words: [
        { id: '1', text: 'Hello', startMs: 0, endMs: 400 },
        { id: '2', text: 'world!', startMs: 450, endMs: 900 },
        // Long gap triggers new cue
        { id: '3', text: 'Next', startMs: 2500, endMs: 2800 },
        { id: '4', text: 'section.', startMs: 2850, endMs: 3400 },
      ],
    });

    expect(vtt).toContain('WEBVTT');
    expect(vtt).toContain('00:00:00.000 --> 00:00:00.900\nHello world!');
    expect(vtt).toContain('00:00:02.500 --> 00:00:03.400\nNext section.');
  });

  it('sanitizes WebVTT cue delimiters/HTML entities and prevents overlapping cues', () => {
    const vtt = transcriptToWebVtt({
      version: 1,
      language: 'en',
      modelId: 'ggml-base.en',
      words: [
        { id: '1', text: 'A --> <b>x</b> & y', startMs: 0, endMs: 500 },
        { id: '2', text: 'line1\n\nline2', startMs: 510, endMs: 600 },
        // Out-of-order / overlapping start time after long punctuation pause
        { id: '3', text: 'Next.', startMs: 2000, endMs: 2400 },
        { id: '4', text: 'Overlap', startMs: 2300, endMs: 2600 },
      ],
    });

    const bodyLines = vtt.split('\n').filter((l) => !l.includes('-->') && l !== 'WEBVTT' && l.trim() !== '');
    expect(bodyLines.join(' ')).not.toContain('-->');
    expect(bodyLines.join(' ')).not.toContain('<b>');
    expect(bodyLines.join(' ')).toContain('&lt;b&gt;');
    expect(bodyLines.join(' ')).toContain('&amp;');

    // Verify timestamps are monotonically non-overlapping across cues
    const cueRanges = [...vtt.matchAll(/(\d{2}:\d{2}:\d{2}\.\d{3}) --> (\d{2}:\d{2}:\d{2}\.\d{3})/g)];
    expect(cueRanges.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < cueRanges.length; i++) {
      expect(cueRanges[i]![1]! >= cueRanges[i - 1]![2]!).toBe(true);
    }
  });
});

