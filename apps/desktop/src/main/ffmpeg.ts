import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { open, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  TIER_LIMITS,
  type FfmpegCapabilities,
  type SpikeExportRequest,
  type SpikeExportResult,
} from '@yarn/shared';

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
 * 1. YARN_FFMPEG_PATH environment override
 * 2. Bundled platform sidecar binary under resources/bin/<platform>-<arch>/
 * 3. System PATH ('ffmpeg')
 */
export function resolveFfmpegBinary(resourcesRoot?: string): string {
  const envOverride = process.env.YARN_FFMPEG_PATH?.trim();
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

const probeCache = new Map<string, FfmpegCapabilities>();

export function clearFfmpegProbeCache(): void {
  probeCache.clear();
}

export async function probeFfmpeg(resourcesRoot?: string): Promise<FfmpegCapabilities> {
  const binaryPath = resolveFfmpegBinary(resourcesRoot);
  const cached = probeCache.get(binaryPath);
  if (cached) return cached;

  try {
    const [verRes, encRes, fltRes] = await Promise.all([
      execFileAsync(binaryPath, ['-version'], { timeout: 15_000 }),
      execFileAsync(binaryPath, ['-hide_banner', '-encoders'], { timeout: 15_000 }),
      execFileAsync(binaryPath, ['-hide_banner', '-filters'], { timeout: 15_000 }),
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

    const result: FfmpegCapabilities = {
      available: true,
      binaryPath,
      version: firstLine,
      preferredH264Encoder: encoder,
      availableH264Encoders: verifiedEncoders,
      supportsRnnoise,
      isLgplCompatibleChoice,
    };
    probeCache.set(binaryPath, result);
    return result;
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
  const rawFps = Number.isFinite(req.fps) && (req.fps ?? 0) > 0 ? Math.round(req.fps!) : 30;
  const targetFps = Math.max(1, Math.min(rawFps, limits.maxFps));
  const videoBitrate = `${limits.targetVideoBitrateKbps}k`;
  const audioBitrate = `${limits.audioBitrateKbps}k`;

  const vfFilters: string[] = [];
  if (maxHeight !== null) {
    // Clamp height to tier ceiling and force even output height/width (prevents H.264 crash on odd heights)
    vfFilters.push(`scale=-2:'trunc(min(${maxHeight},ih)/2)*2'`);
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
    '-fps_mode',
    'cfr',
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
    '-ar',
    '48000',
    '-b:a',
    audioBitrate,
    '-movflags',
    '+faststart',
    outputPath
  );

  return args;
}

const MAX_STDERR_CHARS = 64 * 1024;

async function runFfmpeg(binaryPath: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binaryPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > MAX_STDERR_CHARS) {
        stderr = stderr.slice(-MAX_STDERR_CHARS);
      }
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

  const [info, mediaInfo, faststartVerified] = await Promise.all([
    stat(outputPath),
    probeMediaInfo(outputPath, resourcesRoot),
    verifyMp4FaststartFile(outputPath),
  ]);

  return {
    outputPath,
    encoderUsed,
    sizeBytes: info.size,
    durationMs: mediaInfo.durationMs,
    width: mediaInfo.width,
    height: mediaInfo.height,
    faststartVerified,
    elapsedMs: Date.now() - startedAt,
  };
}

export interface ProbedMediaInfo {
  durationMs: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
}

/**
 * Probes duration, resolution, fps, and audio stream presence using only the `ffmpeg` binary
 * (avoids needing a separate bundled `ffprobe` binary).
 */
export async function probeMediaInfo(
  mediaPath: string,
  resourcesRoot?: string
): Promise<ProbedMediaInfo> {
  const binaryPath = resolveFfmpegBinary(resourcesRoot);

  const stderr = await new Promise<string>((resolve) => {
    const child = spawn(binaryPath, ['-hide_banner', '-i', mediaPath], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let errText = '';
    let settled = false;
    const finish = (text: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(text);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(errText);
    }, 15_000);
    child.stderr.on('data', (chunk: Buffer) => {
      errText += chunk.toString();
      if (errText.length > MAX_STDERR_CHARS) {
        errText = errText.slice(-MAX_STDERR_CHARS);
      }
    });
    child.on('error', () => finish(''));
    child.on('close', () => finish(errText));
  });

  let durationMs = 0;
  const durMatch = /Duration:\s*(\d{2}):(\d{2}):(\d{2})\.(\d{1,3})/.exec(stderr);
  if (durMatch) {
    const hours = Number(durMatch[1]);
    const mins = Number(durMatch[2]);
    const secs = Number(durMatch[3]);
    const fracStr = (durMatch[4] ?? '0').padEnd(3, '0').slice(0, 3);
    durationMs = Math.round((hours * 3600 + mins * 60 + secs) * 1000 + Number(fracStr));
  }

  let width = 1280;
  let height = 720;
  let fps = 30;
  const videoLine = stderr
    .split(/\r?\n/)
    .find((line) => /Stream\s+#\d+:\d+.*Video:/.test(line));
  if (videoLine) {
    const dimMatch = /\b(\d{2,5})x(\d{2,5})\b/.exec(videoLine);
    if (dimMatch) {
      width = Number(dimMatch[1]);
      height = Number(dimMatch[2]);
    }
    // Prefer `fps` over `tbr` because WebM Matroska streams often report `1k tbr` (1000Hz timebase)
    const explicitFps = /\b(\d+(?:\.\d+)?)\s*fps\b/.exec(videoLine);
    const tbrMatch = /\b(\d+(?:\.\d+)?)\s*tbr\b/.exec(videoLine);
    const parsedFps = explicitFps ? Number(explicitFps[1]) : tbrMatch ? Number(tbrMatch[1]) : 30;
    if (Number.isFinite(parsedFps) && parsedFps >= 1 && parsedFps <= 120) {
      fps = Math.round(parsedFps);
    }
  }

  const hasAudio = /Stream\s+#\d+:\d+.*Audio:/.test(stderr);
  return { durationMs, width, height, fps, hasAudio };
}

/**
 * Concatenates 1 or more crash-safe recording segments (produced across pause/resume cycles)
 * into a single master H.264/AAC faststart MP4 with resolution, SAR, FPS, and audio normalization.
 */
export async function concatenateSegmentsToMasterMp4(
  segmentPaths: readonly string[],
  outputPath: string,
  resourcesRoot?: string
): Promise<{ encoderUsed: string; info: ProbedMediaInfo; sizeBytes: number; faststartVerified: boolean }> {
  if (segmentPaths.length === 0) {
    throw new Error('Cannot finalize recording: no non-empty raw segments found');
  }

  const caps = await probeFfmpeg(resourcesRoot);
  if (!caps.available || !caps.binaryPath || caps.availableH264Encoders.length === 0) {
    throw new Error('FFmpeg with an H.264 encoder is not available');
  }

  const segmentInfos = await Promise.all(
    segmentPaths.map((seg) => probeMediaInfo(seg, resourcesRoot))
  );
  const anyHasAudio = segmentInfos.some((si) => si.hasAudio);
  const primary = segmentInfos[0]!;
  const targetWidth = Math.max(2, Math.trunc((primary.width || 1280) / 2) * 2);
  const targetHeight = Math.max(2, Math.trunc((primary.height || 720) / 2) * 2);
  const targetFps = Math.max(1, Math.min(60, primary.fps || 30));

  let filterScriptPath: string | null = null;
  if (segmentPaths.length > 1) {
    const filterLines: string[] = [];
    const concatInputs: string[] = [];

    for (let i = 0; i < segmentPaths.length; i++) {
      const segInfo = segmentInfos[i]!;
      // Normalize resolution, SAR, and CFR so pause/resume segments of different sizes never crash concat
      filterLines.push(
        `[${i}:v]scale=${targetWidth}:${targetHeight}:force_original_aspect_ratio=decrease,pad=${targetWidth}:${targetHeight}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${targetFps},setpts=PTS-STARTPTS[v${i}];`
      );
      if (anyHasAudio) {
        if (segInfo.hasAudio) {
          filterLines.push(
            `[${i}:a]aresample=48000,aformat=channel_layouts=stereo,asetpts=PTS-STARTPTS[a${i}];`
          );
        } else {
          // Synthesize silence for a silent segment so audio in all other segments is preserved
          const durSec = Math.max(0.05, (segInfo.durationMs || 500) / 1000).toFixed(3);
          filterLines.push(`anullsrc=r=48000:cl=stereo:d=${durSec}[a${i}];`);
        }
        concatInputs.push(`[v${i}][a${i}]`);
      } else {
        concatInputs.push(`[v${i}]`);
      }
    }

    if (anyHasAudio) {
      filterLines.push(`${concatInputs.join('')}concat=n=${segmentPaths.length}:v=1:a=1[vout][aout]`);
    } else {
      filterLines.push(`${concatInputs.join('')}concat=n=${segmentPaths.length}:v=1:a=0[vout]`);
    }

    filterScriptPath = path.join(
      os.tmpdir(),
      `yarn-concat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.ffscript`
    );
    await writeFile(filterScriptPath, filterLines.join('\n'), 'utf8');
  }

  let encoderUsed: string | null = null;
  let lastError: unknown = null;

  try {
    for (const candidate of caps.availableH264Encoders) {
      try {
        const args: string[] = ['-y', '-hide_banner', '-loglevel', 'error'];
        for (const seg of segmentPaths) {
          args.push('-i', seg);
        }

        if (filterScriptPath) {
          args.push('-filter_complex_script', filterScriptPath, '-map', '[vout]');
          if (anyHasAudio) {
            args.push('-map', '[aout]');
          }
        } else {
          args.push('-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2,setsar=1');
        }

        args.push('-fps_mode', 'cfr', '-r', String(targetFps), '-c:v', candidate, '-pix_fmt', 'yuv420p');
        if (candidate === 'libx264') {
          args.push('-preset', 'veryfast', '-crf', '20');
        } else {
          args.push('-b:v', '6000k');
        }

        if (anyHasAudio) {
          args.push('-c:a', 'aac', '-ar', '48000', '-b:a', '160k');
        } else {
          args.push('-an');
        }

        args.push('-movflags', '+faststart', outputPath);
        await runFfmpeg(caps.binaryPath, args);
        encoderUsed = candidate;
        break;
      } catch (err) {
        lastError = err;
      }
    }
  } finally {
    if (filterScriptPath) {
      await rm(filterScriptPath, { force: true });
    }
  }

  if (!encoderUsed) {
    throw lastError instanceof Error
      ? lastError
      : new Error('All available H.264 encoders failed while concatenating recording segments');
  }

  const [fileInfo, mediaInfo, faststartVerified] = await Promise.all([
    stat(outputPath),
    probeMediaInfo(outputPath, resourcesRoot),
    verifyMp4FaststartFile(outputPath),
  ]);

  return {
    encoderUsed,
    info: mediaInfo,
    sizeBytes: fileInfo.size,
    faststartVerified,
  };
}

/**
 * Extracts a crisp JPEG preview frame for the local library and future link unfurls.
 */
export async function extractThumbnailJpg(
  mediaPath: string,
  outputPath: string,
  resourcesRoot?: string
): Promise<boolean> {
  const binaryPath = resolveFfmpegBinary(resourcesRoot);
  for (const seekSec of ['0.5', '0']) {
    try {
      await runFfmpeg(binaryPath, [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-ss',
        seekSec,
        '-i',
        mediaPath,
        '-vf',
        "scale='min(640,iw)':-2",
        '-frames:v',
        '1',
        '-q:v',
        '4',
        outputPath,
      ]);
      const st = await stat(outputPath);
      if (st.size > 0) return true;
    } catch {
      // Fall back to 0s seek if recording is shorter than 0.5s
    }
  }
  return false;
}
