import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { ProjectEdl } from '@yarn/shared';
import {
  buildAtempoChain,
  buildEdlFilterScript,
  escapeFfmpegFilterPath,
  exportEdlToFaststartMp4,
  extractWaveformPeaks,
  readProjectEdl,
  writeProjectEdl,
} from '../edlExport.js';
import { probeFfmpeg } from '../ffmpeg.js';

const execFileAsync = promisify(execFile);

describe('EDL FFmpeg filtergraph compiler', () => {
  it('builds valid atempo chains for normal and extreme speeds', () => {
    expect(buildAtempoChain(1)).toBe('');
    expect(buildAtempoChain(1.25)).toBe('atempo=1.25');
    expect(buildAtempoChain(0.75)).toBe('atempo=0.75');
    expect(buildAtempoChain(2)).toBe('atempo=2');
    expect(buildAtempoChain(Number.NaN)).toBe('');
    expect(buildAtempoChain(0)).toBe('');
  });

  it('escapes apostrophes and Windows paths safely for FFmpeg single-quoted filters', () => {
    expect(escapeFfmpegFilterPath("C:\\Users\\O'Brien\\models\\bd.rnnn")).toBe(
      "C\\:/Users/O'\\''Brien/models/bd.rnnn"
    );
  });

  it('compiles multi-cut keepSegments with micro boundary fades and speed adjustment', () => {
    const script = buildEdlFilterScript({
      keepSegments: [
        { startMs: 500, endMs: 1500 },
        { startMs: 2500, endMs: 3500 },
      ],
      speed: 1.25,
      hasAudio: true,
      maxHeight: 1080,
    });

    expect(script).toContain('[0:v]trim=start=0.500:end=1.500,setpts=PTS-STARTPTS[v0];');
    expect(script).toContain('[0:v]trim=start=2.500:end=3.500,setpts=PTS-STARTPTS[v1];');
    expect(script).toContain('concat=n=2:v=1:a=0[vcat];');
    expect(script).toContain('setpts=PTS/1.25');
    expect(script).toContain('afade=t=out:st=0.990:d=0.01');
    expect(script).toContain('afade=t=in:st=0:d=0.01');
    expect(script).toContain('atempo=1.25');
  });

  it('exports a trimmed, middle-cut, 1.25x faststart MP4 with 48kHz audioCleanup and extracts real waveform peaks', async () => {
    const caps = await probeFfmpeg();
    if (!caps.available || !caps.binaryPath || !caps.preferredH264Encoder) {
      return;
    }

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'yarn-edl-test-'));
    try {
      const masterPath = path.join(tmpDir, 'master.mp4');
      const outputPath = path.join(tmpDir, 'export.mp4');

      // Generate a 4-second synthetic master video + 440Hz audio track
      await execFileAsync(caps.binaryPath, [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=4:size=640x360:rate=30',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=4',
        '-c:v',
        caps.preferredH264Encoder,
        '-c:a',
        'aac',
        '-movflags',
        '+faststart',
        masterPath,
      ]);

      // Trim 0.5s from start, cut out middle [1.5s..2.5s], trim 0.5s from end => 2.0s kept
      // At 1.25x speed => ~1.6s exported duration, with audioCleanup (loudnorm -> aresample=48000)
      const edl: ProjectEdl = {
        version: 1,
        speed: 1.25,
        audioCleanup: true,
        keepSegments: [
          { startMs: 500, endMs: 1500 },
          { startMs: 2500, endMs: 3500 },
        ],
      };

      const hash = await writeProjectEdl(tmpDir, edl);
      expect(hash).toMatch(/^[a-f0-9]{16}$/);
      expect(await readProjectEdl(tmpDir, 4000)).toEqual(edl);

      const res = await exportEdlToFaststartMp4({
        inputPath: masterPath,
        outputPath,
        edl,
        storageTier: 'free',
        fps: 30,
      });

      expect(res.faststartVerified).toBe(true);
      expect(res.sizeBytes).toBeGreaterThan(1000);
      expect(res.width).toBe(640);
      expect(res.height).toBe(360);
      expect(res.durationMs).toBeGreaterThanOrEqual(1300);
      expect(res.durationMs).toBeLessThanOrEqual(1900);

      // Verify loudnorm output was resampled back to 48000 Hz (not 96000 Hz)
      let inspectStderr = '';
      try {
        await execFileAsync(caps.binaryPath, ['-hide_banner', '-i', outputPath]);
      } catch (err) {
        inspectStderr = (err as { stderr?: string }).stderr ?? '';
      }
      expect(inspectStderr).toContain('48000 Hz');
      expect(inspectStderr).not.toContain('96000 Hz');

      // Extract waveform peaks from real sine wave audio
      const peaks = await extractWaveformPeaks(masterPath, 40);
      expect(peaks).toHaveLength(40);
      expect(Math.max(...peaks)).toBeGreaterThan(0.5);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});

