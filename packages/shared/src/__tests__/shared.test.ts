import { describe, expect, it } from 'vitest';
import {
  InitVideoRequestSchema,
  RegisterByoRequestSchema,
  computeEditedDurationMs,
  computeLibraryStatusBadge,
  detectFillerAndPauseIntervals,
  findNextKeptTimeMs,
  generateExtractiveTitle,
  isValidByoPublicUrl,
  remapTranscriptToEditedTimeline,
  removeSegmentAt,
  splitSegmentAt,
  subtractExcludedIntervals,
  trimEdlBounds,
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

  it('supports splitting, removing segments, trimming outer bounds, and cut-skipping playback', () => {
    const split = splitSegmentAt([{ startMs: 0, endMs: 10000 }], 4000);
    expect(split).toEqual([
      { startMs: 0, endMs: 4000 },
      { startMs: 4000, endMs: 10000 },
    ]);

    const splitAgain = splitSegmentAt(split, 6000);
    // Remove middle segment [4000..6000]
    const afterCut = removeSegmentAt(splitAgain, 1);
    expect(afterCut).toEqual([
      { startMs: 0, endMs: 4000 },
      { startMs: 6000, endMs: 10000 },
    ]);

    // Trim outer bounds [1000..9000] while preserving middle cut
    const trimmed = trimEdlBounds(afterCut, 1000, 9000);
    expect(trimmed).toEqual([
      { startMs: 1000, endMs: 4000 },
      { startMs: 6000, endMs: 9000 },
    ]);

    // Real-time cut-skipping lookup
    expect(findNextKeptTimeMs(trimmed, 200)).toBe(1000);
    expect(findNextKeptTimeMs(trimmed, 2500)).toBeNull();
    expect(findNextKeptTimeMs(trimmed, 4500)).toBe(6000);
    expect(findNextKeptTimeMs(trimmed, 9200)).toBe('end');

    // Never removes the final remaining segment
    expect(removeSegmentAt([{ startMs: 1000, endMs: 3000 }], 0)).toEqual([
      { startMs: 1000, endMs: 3000 },
    ]);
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

  it('generates clean extractive auto-titles stripping greetings and filler words', () => {
    const title = generateExtractiveTitle({
      words: [
        { id: '1', text: 'Hey', startMs: 0, endMs: 200 },
        { id: '2', text: 'everyone,', startMs: 200, endMs: 500 },
        { id: '3', text: 'um', startMs: 550, endMs: 700 },
        { id: '4', text: 'fixing', startMs: 800, endMs: 1100 },
        { id: '5', text: 'the', startMs: 1100, endMs: 1200 },
        { id: '6', text: 'checkout', startMs: 1250, endMs: 1600 },
        { id: '7', text: 'timeout', startMs: 1650, endMs: 2000 },
        { id: '8', text: 'bug.', startMs: 2050, endMs: 2400 },
        { id: '9', text: 'Next', startMs: 2500, endMs: 2800 },
      ],
    });
    expect(title).toBe('Fixing the checkout timeout bug');
  });

  it('remaps kept transcript word timestamps onto trimmed, cut, and speed-adjusted EDL timeline', () => {
    const transcript = {
      version: 1 as const,
      language: 'en',
      modelId: 'whisper-base-en',
      words: [
        { id: 'w1', text: 'Intro', startMs: 100, endMs: 400 }, // trimmed out
        { id: 'w2', text: 'Keep1', startMs: 1000, endMs: 1500 }, // in seg 1 [1000..2000] => raw 0..500 => /1.25 = 0..400
        { id: 'w3', text: 'Um', startMs: 2200, endMs: 2600 }, // cut out
        { id: 'w4', text: 'Keep2', startMs: 3500, endMs: 4000 }, // in seg 2 [3000..4000] => raw 1500..2000 => /1.25 = 1200..1600
      ],
    };

    const remapped = remapTranscriptToEditedTimeline(transcript, {
      keepSegments: [
        { startMs: 1000, endMs: 2000 },
        { startMs: 3000, endMs: 4000 },
      ],
      speed: 1.25,
    });

    expect(remapped.words).toEqual([
      { id: 'w2', text: 'Keep1', startMs: 0, endMs: 400 },
      { id: 'w4', text: 'Keep2', startMs: 1200, endMs: 1600 },
    ]);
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
    expect(isValidByoPublicUrl('https://videos.example.com/yarn/abc.mp4')).toBe(true);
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

describe('Library status badges', () => {
  const now = 1_700_000_000_000;
  const dayMs = 24 * 60 * 60 * 1000;

  it('computes accurate badges for local, free, expiring soon, expired, BYO, and paid shares', () => {
    expect(computeLibraryStatusBadge(null, now).kind).toBe('local_only');
    expect(
      computeLibraryStatusBadge({ storageTier: 'free', status: 'uploading', expiresAt: null }, now)
        .kind
    ).toBe('uploading');
    expect(
      computeLibraryStatusBadge(
        { storageTier: 'free', status: 'active', expiresAt: now + 30 * dayMs },
        now
      )
    ).toEqual({ kind: 'free_hosted', label: 'Free hosted · 30d left', daysRemaining: 30 });
    expect(
      computeLibraryStatusBadge(
        { storageTier: 'free', status: 'active', expiresAt: now + 4 * dayMs },
        now
      )
    ).toEqual({ kind: 'expiring_soon', label: 'Expiring soon · 4d left', daysRemaining: 4 });
    expect(
      computeLibraryStatusBadge(
        { storageTier: 'free', status: 'active', expiresAt: now - 1000 },
        now
      ).kind
    ).toBe('expired');
    expect(
      computeLibraryStatusBadge({ storageTier: 'byo', status: 'active', expiresAt: null }, now).kind
    ).toBe('byo');
    expect(
      computeLibraryStatusBadge({ storageTier: 'paid', status: 'active', expiresAt: null }, now)
        .kind
    ).toBe('paid');
    // Expired status must win over tier even for paid or BYO records
    expect(
      computeLibraryStatusBadge({ storageTier: 'paid', status: 'expired', expiresAt: null }, now)
        .kind
    ).toBe('expired');
    expect(
      computeLibraryStatusBadge({ storageTier: 'byo', status: 'expired', expiresAt: null }, now)
        .kind
    ).toBe('expired');
  });
});

describe('Hardening regressions (SSRF, portrait, EDL safety, Unicode & bigram gaps)', () => {
  it('blocks trailing-dot localhost, CGNAT, and IANA reserved IPv4 ranges while allowing portrait 1080x1920', () => {
    expect(isValidByoPublicUrl('https://localhost./abc.mp4')).toBe(false);
    expect(isValidByoPublicUrl('https://127.0.0.1./abc.mp4')).toBe(false);
    expect(isValidByoPublicUrl('https://100.64.0.1/abc.mp4')).toBe(false);
    expect(isValidByoPublicUrl('https://192.0.2.1/abc.mp4')).toBe(false);
    expect(isValidByoPublicUrl('https://198.51.100.5/abc.mp4')).toBe(false);
    expect(isValidByoPublicUrl('https://203.0.113.9/abc.mp4')).toBe(false);
    expect(isValidByoPublicUrl('https://224.0.0.1/abc.mp4')).toBe(false);

    // Portrait 1080x1920 fits within free tier 1080p cap (short edge <= 1080, long edge <= 1920)
    expect(
      InitVideoRequestSchema.safeParse({
        title: 'Portrait Mobile Clip',
        durationMs: 30_000,
        width: 1080,
        height: 1920,
        sizeBytes: 25 * 1024 * 1024,
        storageTier: 'free',
      }).success
    ).toBe(true);
  });

  it('guards EDL trim/duration against NaN and does not resurrect interior cuts', () => {
    const withCut = [
      { startMs: 0, endMs: 4000 },
      { startMs: 6000, endMs: 10000 },
    ];
    // Trimming bounds inside the cut window returns empty or preserves only kept overlap, never resurrects cut
    expect(trimEdlBounds(withCut, 4200, 5800)).toEqual(withCut);
    // NaN/non-finite bounds safely leave segments untouched instead of poisoning
    expect(trimEdlBounds(withCut, Number.NaN, 9000)).toEqual(withCut);
    expect(computeEditedDurationMs({ keepSegments: withCut, speed: 0 })).toBe(8000);
    expect(computeEditedDurationMs({ keepSegments: withCut, speed: Number.NaN })).toBe(8000);
  });

  it('handles Unicode words in extractive title and enforces <=500ms gap on bigram fillers', () => {
    const words = [
      { id: '1', text: 'you', startMs: 0, endMs: 200 },
      // 900ms gap > 500ms => NOT a "you know" filler bigram
      { id: '2', text: 'know', startMs: 1100, endMs: 1400 },
      { id: '3', text: 'café', startMs: 1500, endMs: 1800 },
      { id: '4', text: 'résumé', startMs: 1850, endMs: 2200 },
      { id: '5', text: 'review', startMs: 2250, endMs: 2600 },
    ];
    const detected = detectFillerAndPauseIntervals(words);
    expect(detected.fillerIntervals).toEqual([]);
    const title = generateExtractiveTitle({ words });
    expect(title).toBe('Café résumé review');
  });
});

