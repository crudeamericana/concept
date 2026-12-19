import { describe, expect, it } from 'vitest';
import {
  InitVideoRequestSchema,
  RegisterByoRequestSchema,
  computeEditedDurationMs,
  detectFillerAndPauseIntervals,
  isValidByoPublicUrl,
  subtractExcludedIntervals,
} from '../index.js';

describe('EDL utilities', () => {
  it('subtracts excluded ranges cleanly and computes speed-adjusted duration', () => {
    const kept = subtractExcludedIntervals(
      [{ startMs: 0, endMs: 10000 }],
      [
        { startMs: 2000, endMs: 3000 },
        { startMs: 2800, endMs: 4000 }, // overlapping exclusion
        { startMs: 8500, endMs: 10000 },
      ]
    );

    expect(kept).toEqual([
      { startMs: 0, endMs: 2000 },
      { startMs: 4000, endMs: 8500 },
    ]);
    // 6500ms kept at 1.25x => 5200ms
    expect(computeEditedDurationMs({ keepSegments: kept, speed: 1.25 })).toBe(5200);
  });
});

describe('Transcript filler and pause detection', () => {
  it('detects single fillers, bigram fillers, and long pauses', () => {
    const words = [
      { id: '1', text: 'So', startMs: 0, endMs: 300 },
      { id: '2', text: 'um,', startMs: 350, endMs: 600 },
      { id: '3', text: 'welcome', startMs: 700, endMs: 1100 },
      // 2000ms silent pause
      { id: '4', text: 'you', startMs: 3100, endMs: 3250 },
      { id: '5', text: 'know', startMs: 3260, endMs: 3500 },
      { id: '6', text: 'today.', startMs: 3600, endMs: 4000 },
    ];

    const detected = detectFillerAndPauseIntervals(words);
    expect(detected.fillerIntervals).toEqual([
      { startMs: 350, endMs: 600 },
      { startMs: 3100, endMs: 3500 },
    ]);
    expect(detected.pauseIntervals).toEqual([{ startMs: 1350, endMs: 2850 }]);
  });
});

describe('API tier validation & BYO SSRF protection', () => {
  it('enforces Free tier 1080p / 500MB cap and Paid tier 2K / 2GB cap', () => {
    expect(
      InitVideoRequestSchema.safeParse({
        title: 'Demo',
        durationMs: 60000,
        width: 1920,
        height: 1080,
        sizeBytes: 100 * 1024 * 1024,
        storageTier: 'free',
      }).success
    ).toBe(true);

    // Free rejects 1440p
    expect(
      InitVideoRequestSchema.safeParse({
        title: 'Demo 2K',
        durationMs: 60000,
        width: 2560,
        height: 1440,
        sizeBytes: 100 * 1024 * 1024,
        storageTier: 'free',
      }).success
    ).toBe(false);

    // Paid accepts 1440p (2K) and rejects 2160p (4K)
    expect(
      InitVideoRequestSchema.safeParse({
        title: 'Demo 2K',
        durationMs: 60000,
        width: 2560,
        height: 1440,
        sizeBytes: 800 * 1024 * 1024,
        storageTier: 'paid',
      }).success
    ).toBe(true);

    expect(
      InitVideoRequestSchema.safeParse({
        title: 'Demo 4K',
        durationMs: 60000,
        width: 3840,
        height: 2160,
        sizeBytes: 800 * 1024 * 1024,
        storageTier: 'paid',
      }).success
    ).toBe(false);
  });

  it('rejects non-HTTPS, localhost, and private IPs for BYO URLs while allowing 4K public HTTPS', () => {
    expect(isValidByoPublicUrl('https://videos.example.com/freeloom/abc.mp4')).toBe(true);
    expect(isValidByoPublicUrl('http://videos.example.com/abc.mp4')).toBe(false);
    expect(isValidByoPublicUrl('https://localhost/abc.mp4')).toBe(false);
    expect(isValidByoPublicUrl('https://127.0.0.1/abc.mp4')).toBe(false);
    expect(isValidByoPublicUrl('https://169.254.169.254/latest/meta-data')).toBe(false);
    expect(isValidByoPublicUrl('https://192.168.1.5/video.mp4')).toBe(false);
    expect(isValidByoPublicUrl('https://[::1]/video.mp4')).toBe(false);
    expect(isValidByoPublicUrl('javascript:alert(1)')).toBe(false);

    expect(
      RegisterByoRequestSchema.safeParse({
        title: '4K BYO Demo',
        durationMs: 90000,
        width: 3840,
        height: 2160,
        sizeBytes: 3 * 1024 * 1024 * 1024,
        mediaUrl: 'https://r2.mybrand.com/videos/demo-4k.mp4',
      }).success
    ).toBe(true);
  });
});
