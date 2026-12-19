import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  TIER_LIMITS,
  type FfmpegCapabilities,
  type SpikeExportRequest,
  type SpikeExportResult,
} from '@freeloom/shared';

const execFileAsync = promisify(execFile);

const LGPL_COMPATIBLE_ENCODERS = new Set([
  'h264_videotoolbox',
  'h264_mf',
  'h264_nvenc',
  'h264_qsv',
  'h264_amf',
  'h264_vaapi',
  'libopenh264',
]);

const HARDWARE_ENCODERS = new Set([
  'h264_videotoolbox',
  'h264_nvenc',
  'h264_qsv',
  'h264_amf',
  'h264_mf',
  'h264_vaapi',
]);

export function getOrderedH264Encoders(
  availableEncoders: readonly string[],
  platform: NodeJS.Platform = process.platform
): string[] {
  const available = new Set(availableEncoders);
  const priorityByPlatform: Record<string, string[]> = {
    darwin: ['h264_videotoolbox', 'libopenh264', 'libx264'],
    win32: ['h264_nvenc', 'h264_qsv', 'h264_amf', 'h264_mf', 'libopenh264', 'libx264'],
    linux: ['h264_nvenc', 'h264_vaapi', 'libopenh264', 'libx264'],
  };

  const priority = priorityByPlatform[platform] ?? ['libopenh264', 'libx264'];
  return priority.filter((candidate) => available.has(candidate));
}

/**
 * Selects the best available H.264 encoder for the current platform,
 * preferring hardware encoders and LGPL-compatible software fallback before GPL libx264.
 */
export function selectPreferredH264Encoder(
  availableEncoders: readonly string[],
  platform: NodeJS.Platform = process.platform
): { encoder: string | null; isLgplCompatibleChoice: boolean } {
  const ordered = getOrderedH264Encoders(availableEncoders, platform);
  const best = ordered[0] ?? null;
  return {
    encoder: best,
    isLgplCompatibleChoice: best !== null && LGPL_COMPATIBLE_ENCODERS.has(best),
  };
}

/**
 * Verifies that a compiled-in encoder (especially hardware encoders like h264_nvenc or h264_vaapi)
 * can actually initialize on the current machine's GPU/drivers via a tiny 1-frame null encode.
 */
async function canInitializeEncoder(binaryPath: string, encoder: string): Promise<boolean> {
  try {
    await execFileAsync(
      binaryPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=c=black:s=160x120:r=30:d=0.04',
        '-frames:v',
        '1',
        '-pix_fmt',
        'yuv420p',
        '-c:v',
        encoder,
        '-f',
        'null',
        '-',
      ],
      { timeout: 4000 }
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the FFmpeg binary path in priority order:
 * 1. FREELOOM_FFMPEG_PATH environment override
 * 2. Bundled platform sidecar binary under resources/bin/<platform>-<arch>/
 * 3. System PATH ('ffmpeg')
 */
export function resolveFfmpegBinary(resourcesRoot?: string): string {
  const envOverride = process.env.FREELOOM_FFMPEG_PATH?.trim();
  if (envOverride && existsSync(envOverride)) {
    return envOverride;
  }

  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  if (resourcesRoot) {
    const bundled = path.join(resourcesRoot, 'bin', `${process.platform}-${process.arch}`, exe);
    if (existsSync(bundled)) {
      return bundled;
    }
  }

  return exe;
}

export async function probeFfmpeg(resourcesRoot?: string): Promise<FfmpegCapabilities> {
  const binaryPath = resolveFfmpegBinary(resourcesRoot);

  try {
    const [verRes, encRes, fltRes] = await Promise.all([
      execFileAsync(binaryPath, ['-version'], { timeout: 5000 }),
      execFileAsync(binaryPath, ['-hide_banner', '-encoders'], { timeout: 5000 }),
      execFileAsync(binaryPath, ['-hide_banner', '-filters'], { timeout: 5000 }),
    ]);

    const firstLine = verRes.stdout.split(/\r?\n/)[0]?.trim() ?? null;
    const h264Candidates = [
      'h264_videotoolbox',
      'h264_nvenc',
      'h264_qsv',
      'h264_amf',
      'h264_mf',
      'h264_vaapi',
      'libopenh264',
      'libx264',
    ];

    const compiledH264Encoders = h264Candidates.filter((name) =>
      new RegExp(`\\b${name}\\b`).test(encRes.stdout)
    );

    // Runtime-probe hardware encoders so machines without CUDA/QSV/VAAPI fall back cleanly
    const orderedCompiled = getOrderedH264Encoders(compiledH264Encoders);
    const verifiedEncoders: string[] = [];
    for (const candidate of orderedCompiled) {
      if (!HARDWARE_ENCODERS.has(candidate) || (await canInitializeEncoder(binaryPath, candidate))) {
        verifiedEncoders.push(candidate);
      }
    }

    const { encoder, isLgplCompatibleChoice } = selectPreferredH264Encoder(verifiedEncoders);
    const supportsRnnoise = /\barnndn\b/.test(fltRes.stdout);

    return {
      available: true,
      binaryPath,
      version: firstLine,
      preferredH264Encoder: encoder,
      availableH264Encoders: verifiedEncoders,
      supportsRnnoise,
      isLgplCompatibleChoice,
    };
  } catch {
    return {
      available: false,
      binaryPath: null,
      version: null,
      preferredH264Encoder: null,
      availableH264Encoders: [],
      supportsRnnoise: false,
      isLgplCompatibleChoice: false,
    };
  }
}

/**
 * Inspects top-level ISO BMFF / MP4 boxes in a Buffer to verify that `moov`
 * appears before `mdat` (confirming `-movflags +faststart` progressive streaming).
 */
export function verifyMp4FaststartBuffer(buf: Uint8Array): boolean {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let offset = 0;
  let moovOffset = -1;
  let mdatOffset = -1;

  while (offset + 8 <= buf.byteLength) {
    let size = view.getUint32(offset, false);
    const type = String.fromCharCode(
      buf[offset + 4] ?? 0,
      buf[offset + 5] ?? 0,
      buf[offset + 6] ?? 0,
      buf[offset + 7] ?? 0
    );

    if (size === 1) {
      // 64-bit extended box size
      if (offset + 16 > buf.byteLength) break;
      const high = view.getUint32(offset + 8, false);
      const low = view.getUint32(offset + 12, false);
      size = high * 0x1_0000_0000 + low;
    } else if (size === 0) {
      // Box extends to EOF
      size = buf.byteLength - offset;
    }

    if (size < 8) break;

    if (type === 'moov' && moovOffset === -1) moovOffset = offset;
    if (type === 'mdat' && mdatOffset === -1) mdatOffset = offset;

    if (moovOffset !== -1 && mdatOffset !== -1) break;
    offset += size;
  }

  return moovOffset !== -1 && (mdatOffset === -1 || moovOffset < mdatOffset);
}

/**
 * Reads top-level MP4 box headers from disk without loading the whole video into RAM
 * and verifies that `moov` precedes `mdat`.
 */
export async function verifyMp4FaststartFile(filePath: string): Promise<boolean> {
  const fh = await open(filePath, 'r');
  try {
    const info = await fh.stat();
    const header = Buffer.alloc(16);
    let offset = 0;
    let moovOffset = -1;
    let mdatOffset = -1;

    while (offset + 8 <= info.size) {
      const { bytesRead } = await fh.read(header, 0, Math.min(16, info.size - offset), offset);
      if (bytesRead < 8) break;

      let size = header.readUInt32BE(0);
      const type = header.subarray(4, 8).toString('ascii');

      if (size === 1) {
        if (bytesRead < 16) break;
        size = Number(header.readBigUInt64BE(8));
      } else if (size === 0) {
        size = info.size - offset;
      }

      if (size < 8) break;
      if (type === 'moov' && moovOffset === -1) moovOffset = offset;
      if (type === 'mdat' && mdatOffset === -1) mdatOffset = offset;
      if (moovOffset !== -1 && mdatOffset !== -1) break;

      offset += size;
    }

    return moovOffset !== -1 && (mdatOffset === -1 || moovOffset < mdatOffset);
  } finally {
    await fh.close();
  }
}

export function buildFaststartExportArgs(
  req: SpikeExportRequest,
  encoder: string,
  outputPath: string
): string[] {
  const limits = TIER_LIMITS[req.storageTier];
  const maxHeight = limits.maxHeight;
  const targetFps = Math.min(req.fps ?? 30, limits.maxFps);
  const videoBitrate = `${limits.targetVideoBitrateKbps}k`;
  const audioBitrate = `${limits.audioBitrateKbps}k`;

  const vfFilters: string[] = [];
  if (maxHeight !== null) {
    // Clamp height to tier ceiling while preserving aspect ratio and ensuring even dimensions
    vfFilters.push(`scale=-2:'min(${maxHeight},ih)'`);
  } else {
    vfFilters.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
  }

  const args: string[] = [
    '-y',
    '-hide_banner',
    '-loglevel',
    'error',
    '-i',
    req.inputPath,
    '-vf',
    vfFilters.join(','),
    '-r',
    String(targetFps),
    '-c:v',
    encoder,
    '-pix_fmt',
    'yuv420p',
    '-b:v',
    videoBitrate,
    '-maxrate',
    videoBitrate,
    '-bufsize',
    `${limits.targetVideoBitrateKbps * 2}k`,
  ];

  if (encoder === 'libx264') {
    args.push('-preset', 'veryfast');
  }

  args.push(
    '-c:a',
    'aac',
    '-b:a',
    audioBitrate,
    '-movflags',
    '+faststart',
    outputPath
  );

  return args;
}

async function runFfmpeg(binaryPath: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binaryPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`FFmpeg export failed (exit ${code}): ${stderr.trim()}`));
    });
  });
}

export async function exportFaststartMp4(
  req: SpikeExportRequest,
  resourcesRoot?: string
): Promise<SpikeExportResult> {
  const startedAt = Date.now();
  const caps = await probeFfmpeg(resourcesRoot);
  if (!caps.available || !caps.binaryPath || caps.availableH264Encoders.length === 0) {
    throw new Error('FFmpeg with an H.264 encoder is not available on this machine');
  }

  const outputPath =
    req.outputPath ??
    path.join(path.dirname(req.inputPath), `${path.parse(req.inputPath).name}.faststart.mp4`);

  let encoderUsed: string | null = null;
  let lastError: unknown = null;

  for (const candidate of caps.availableH264Encoders) {
    try {
      const args = buildFaststartExportArgs(req, candidate, outputPath);
      await runFfmpeg(caps.binaryPath, args);
      encoderUsed = candidate;
      break;
    } catch (err) {
      lastError = err;
    }
  }

  if (!encoderUsed) {
    throw lastError instanceof Error
      ? lastError
      : new Error('All available H.264 encoders failed during export');
  }

  const info = await stat(outputPath);
  const faststartVerified = await verifyMp4FaststartFile(outputPath);

  return {
    outputPath,
    encoderUsed,
    sizeBytes: info.size,
    durationMs: 0,
    faststartVerified,
    elapsedMs: Date.now() - startedAt,
  };
}
