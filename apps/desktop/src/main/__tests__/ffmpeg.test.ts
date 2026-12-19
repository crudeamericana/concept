import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  buildFaststartExportArgs,
  exportFaststartMp4,
  probeFfmpeg,
  selectPreferredH264Encoder,
  verifyMp4FaststartBuffer,
} from '../ffmpeg.js';

const execFileAsync = promisify(execFile);

function makeMp4Box(type: string, payloadBytes: number): Buffer {
  const size = 8 + payloadBytes;
  const buf = Buffer.alloc(size);
  buf.writeUInt32BE(size, 0);
  buf.write(type, 4, 4, 'ascii');
  return buf;
}

describe('Spike C: FFmpeg encoder selection & faststart verification', () => {
  it('prefers hardware LGPL-compatible encoders before libopenh264 and libx264', () => {
    expect(selectPreferredH264Encoder(['libx264', 'h264_videotoolbox'], 'darwin')).toEqual({
      encoder: 'h264_videotoolbox',
      isLgplCompatibleChoice: true,
    });

    expect(selectPreferredH264Encoder(['libx264', 'libopenh264', 'h264_mf'], 'win32')).toEqual({
      encoder: 'h264_mf',
      isLgplCompatibleChoice: true,
    });

    expect(selectPreferredH264Encoder(['libx264'], 'linux')).toEqual({
      encoder: 'libx264',
      isLgplCompatibleChoice: false,
    });
  });

  it('builds tier-clamped FFmpeg args with -movflags +faststart', () => {
    const freeArgs = buildFaststartExportArgs(
      { inputPath: '/tmp/in.webm', storageTier: 'free', fps: 60 },
      'h264_videotoolbox',
      '/tmp/out.mp4'
    );
    expect(freeArgs).toContain("scale=-2:'min(1080,ih)'");
    expect(freeArgs).toContain('30'); // clamped to free maxFps
    expect(freeArgs).toContain('+faststart');

    const paidArgs = buildFaststartExportArgs(
      { inputPath: '/tmp/in.webm', storageTier: 'paid', fps: 60 },
      'h264_nvenc',
      '/tmp/out-paid.mp4'
    );
    expect(paidArgs).toContain("scale=-2:'min(1440,ih)'");
    expect(paidArgs).toContain('60');
  });

  it('accurately detects moov-before-mdat (faststart) vs moov-after-mdat in MP4 headers', () => {
    const faststartBuf = Buffer.concat([
      makeMp4Box('ftyp', 16),
      makeMp4Box('moov', 32),
      makeMp4Box('mdat', 64),
    ]);
    expect(verifyMp4FaststartBuffer(faststartBuf)).toBe(true);

    const nonFaststartBuf = Buffer.concat([
      makeMp4Box('ftyp', 16),
      makeMp4Box('mdat', 64),
      makeMp4Box('moov', 32),
    ]);
    expect(verifyMp4FaststartBuffer(nonFaststartBuf)).toBe(false);
  });

  it('exports a real synthetic recording to a verified faststart MP4 when ffmpeg is available', async () => {
    const caps = await probeFfmpeg();
    if (!caps.available || !caps.binaryPath || !caps.preferredH264Encoder) {
      return;
    }

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'freeloom-spike-c-'));
    try {
      const inputPath = path.join(tmpDir, 'synthetic.mkv');
      const outputPath = path.join(tmpDir, 'export.mp4');

      // Generate a 1-second 1280x720 synthetic test source + sine audio
      await execFileAsync(caps.binaryPath, [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=1:size=1280x720:rate=30',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=1',
        '-c:v',
        caps.preferredH264Encoder,
        '-c:a',
        'aac',
        inputPath,
      ]);

      const result = await exportFaststartMp4({
        inputPath,
        outputPath,
        storageTier: 'free',
      });

      expect(result.faststartVerified).toBe(true);
      expect(result.sizeBytes).toBeGreaterThan(1000);
      expect(result.encoderUsed).toBe(caps.preferredH264Encoder);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
