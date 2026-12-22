import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  ProjectEdlSchema,
  TIER_LIMITS,
  computeEditedDurationMs,
  normalizeRanges,
  type ProjectEdl,
  type SpikeExportResult,
  type StorageTier,
  type TimeRange,
} from '@yarn/shared';
import {
  probeFfmpeg,
  probeMediaInfo,
  resolveFfmpegBinary,
  verifyMp4FaststartFile,
} from './ffmpeg.js';

const MAX_SEGMENTS_PER_PASS = 40;
const BATCH_CHUNK_SIZE = 25;

export function buildAtempoChain(speed: number): string {
  if (!Number.isFinite(speed) || speed <= 0 || Math.abs(speed - 1) < 0.001) return '';
  const clamped = Math.min(8, Math.max(0.25, speed));
  const filters: string[] = [];
  let remaining = clamped;
  while (remaining > 2.0) {
    filters.push('atempo=2.0');
    remaining /= 2.0;
  }
  while (remaining < 0.5) {
    filters.push('atempo=0.5');
    remaining /= 0.5;
  }
  filters.push(`atempo=${Number(remaining.toFixed(4))}`);
  return filters.join(',');
}

export function escapeFfmpegFilterPath(filePath: string): string {
  // Inside FFmpeg single-quoted filter option values, backslashes/colons are normalized and
  // single quotes must be escaped via '\'' (FFmpeg single quotes do not interpret \').
  return filePath
    .replaceAll('\\', '/')
    .replaceAll(':', '\\:')
    .replaceAll("'", "'\\''");
}

/**
 * Compiles a list of keepSegments + speed + tier scaling into an FFmpeg filter_complex script.
 * Uses 10ms micro fade-in/out on internal cut edges (prevents clicks/pops with 0ms A/V sync drift).
 */
export function buildEdlFilterScript(params: {
  keepSegments: readonly TimeRange[];
  speed: number;
  hasAudio: boolean;
  maxHeight: number | null;
  audioCleanup?: boolean;
  rnnoiseModelPath?: string | null;
  skipTrim?: boolean;
}): string {
  const safeSpeed = Number.isFinite(params.speed) && params.speed > 0 ? params.speed : 1;
  const lines: string[] = [];
  let videoSource = '[0:v]';
  let audioSource = '[0:a]';

  if (!params.skipTrim) {
    const segments = normalizeRanges(params.keepSegments);
    if (segments.length === 0) {
      throw new Error('Cannot compile EDL filtergraph with zero keepSegments');
    }

    const vInputs: string[] = [];
    const aInputs: string[] = [];

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const startSec = (seg.startMs / 1000).toFixed(3);
      const endSec = (seg.endMs / 1000).toFixed(3);
      const durSec = (seg.endMs - seg.startMs) / 1000;

      lines.push(`[0:v]trim=start=${startSec}:end=${endSec},setpts=PTS-STARTPTS[v${i}];`);
      vInputs.push(`[v${i}]`);

      if (params.hasAudio) {
        const audioParts = [`atrim=start=${startSec}:end=${endSec}`, 'asetpts=PTS-STARTPTS'];
        // Smooth internal cut boundaries with 10ms micro fades (zero clicks, zero A/V drift)
        if (segments.length > 1 && durSec >= 0.06) {
          if (i > 0) {
            audioParts.push('afade=t=in:st=0:d=0.01');
          }
          if (i < segments.length - 1) {
            const fadeOutStart = Math.max(0, durSec - 0.01).toFixed(3);
            audioParts.push(`afade=t=out:st=${fadeOutStart}:d=0.01`);
          }
        }
        lines.push(`[0:a]${audioParts.join(',')}[a${i}];`);
        aInputs.push(`[a${i}]`);
      }
    }

    videoSource = '[v0]';
    if (segments.length > 1) {
      lines.push(`${vInputs.join('')}concat=n=${segments.length}:v=1:a=0[vcat];`);
      videoSource = '[vcat]';
    }

    if (params.hasAudio) {
      audioSource = '[a0]';
      if (segments.length > 1) {
        lines.push(`${aInputs.join('')}concat=n=${segments.length}:v=0:a=1[acat];`);
        audioSource = '[acat]';
      }
    }
  } else {
    lines.push('[0:v]setpts=PTS-STARTPTS[v0];');
    videoSource = '[v0]';
    if (params.hasAudio) {
      lines.push('[0:a]asetpts=PTS-STARTPTS[a0];');
      audioSource = '[a0]';
    }
  }

  const vPost: string[] = [];
  if (Math.abs(safeSpeed - 1) >= 0.001) {
    vPost.push(`setpts=PTS/${Number(safeSpeed.toFixed(4))}`);
  }
  if (params.maxHeight !== null) {
    vPost.push(`scale=-2:'trunc(min(${params.maxHeight},ih)/2)*2'`);
  } else {
    vPost.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
  }
  lines.push(`${videoSource}${vPost.join(',')}[vout]`);

  if (params.hasAudio) {
    // Add semicolon to previous line before appending audio chain
    lines[lines.length - 1] = `${lines[lines.length - 1]};`;

    const aPost: string[] = [];
    const atempo = buildAtempoChain(safeSpeed);
    if (atempo) aPost.push(atempo);
    if (params.audioCleanup) {
      aPost.push('highpass=f=80');
      if (params.rnnoiseModelPath) {
        aPost.push(`arnndn=m='${escapeFfmpegFilterPath(params.rnnoiseModelPath)}'`);
      }
      // Resample back to 48kHz after loudnorm (loudnorm upsamples internally to 192kHz/96kHz)
      aPost.push('loudnorm=I=-16:TP=-1.5:LRA=11', 'aresample=48000');
    }

    if (aPost.length > 0) {
      lines.push(`${audioSource}${aPost.join(',')}[aout]`);
    } else {
      lines.push(`${audioSource}anull[aout]`);
    }
  }

  return lines.join('\n');
}

const MAX_STDERR_CHARS = 64 * 1024;

async function runFfmpegArgs(binaryPath: string, args: string[]): Promise<void> {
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
      else reject(new Error(`FFmpeg EDL export failed (exit ${code}): ${stderr.trim()}`));
    });
  });
}

async function renderSingleEdlPass(params: {
  binaryPath: string;
  encoders: readonly string[];
  inputPath: string;
  outputPath: string;
  keepSegments: readonly TimeRange[];
  speed: number;
  hasAudio: boolean;
  storageTier: StorageTier;
  fps: number;
  audioCleanup: boolean;
  rnnoiseModelPath?: string | null;
  skipTrim?: boolean;
}): Promise<string> {
  const limits = TIER_LIMITS[params.storageTier];
  const rawFps = Number.isFinite(params.fps) && params.fps > 0 ? Math.round(params.fps) : 30;
  const targetFps = Math.max(1, Math.min(rawFps, limits.maxFps));
  const videoBitrate = `${limits.targetVideoBitrateKbps}k`;
  const audioBitrate = `${limits.audioBitrateKbps}k`;

  const scriptContent = buildEdlFilterScript({
    keepSegments: params.keepSegments,
    speed: params.speed,
    hasAudio: params.hasAudio,
    maxHeight: limits.maxHeight,
    audioCleanup: params.audioCleanup,
    rnnoiseModelPath: params.rnnoiseModelPath,
    skipTrim: params.skipTrim,
  });

  const scriptPath = path.join(
    os.tmpdir(),
    `yarn-edl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.ffscript`
  );
  await writeFile(scriptPath, scriptContent, 'utf8');

  let encoderUsed: string | null = null;
  let lastError: unknown = null;

  try {
    for (const candidate of params.encoders) {
      try {
        const args: string[] = [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          '-i',
          params.inputPath,
          '-filter_complex_script',
          scriptPath,
          '-map',
          '[vout]',
        ];

        if (params.hasAudio) {
          args.push('-map', '[aout]');
        }

        args.push(
          '-fps_mode',
          'cfr',
          '-r',
          String(targetFps),
          '-c:v',
          candidate,
          '-pix_fmt',
          'yuv420p',
          '-b:v',
          videoBitrate,
          '-maxrate',
          videoBitrate,
          '-bufsize',
          `${limits.targetVideoBitrateKbps * 2}k`
        );

        if (candidate === 'libx264') {
          args.push('-preset', 'veryfast');
        }

        if (params.hasAudio) {
          args.push('-c:a', 'aac', '-ar', '48000', '-b:a', audioBitrate);
        } else {
          args.push('-an');
        }

        args.push('-movflags', '+faststart', params.outputPath);
        await runFfmpegArgs(params.binaryPath, args);
        encoderUsed = candidate;
        break;
      } catch (err) {
        lastError = err;
      }
    }
  } finally {
    await rm(scriptPath, { force: true });
  }

  if (!encoderUsed) {
    throw lastError instanceof Error
      ? lastError
      : new Error('All available H.264 encoders failed during EDL export');
  }
  return encoderUsed;
}

/**
 * Exports a master recording according to its non-destructive ProjectEdl (trim, cuts, speed)
 * into a tier-capped faststart MP4. Automatically batches >40 segments to bound RAM usage.
 */
export async function exportEdlToFaststartMp4(params: {
  inputPath: string;
  outputPath: string;
  edl: ProjectEdl;
  storageTier: StorageTier;
  fps?: number;
  resourcesRoot?: string;
  rnnoiseModelPath?: string | null;
}): Promise<SpikeExportResult> {
  const startedAt = Date.now();
  const parsedEdl = ProjectEdlSchema.parse(params.edl);
  const segments = normalizeRanges(parsedEdl.keepSegments);

  const caps = await probeFfmpeg(params.resourcesRoot);
  if (!caps.available || !caps.binaryPath || caps.availableH264Encoders.length === 0) {
    throw new Error('FFmpeg with an H.264 encoder is not available on this machine');
  }

  const usableRnnoisePath = caps.supportsRnnoise ? (params.rnnoiseModelPath ?? null) : null;
  const mediaInfo = await probeMediaInfo(params.inputPath, params.resourcesRoot);
  const fps = params.fps ?? mediaInfo.fps ?? 30;
  let encoderUsed: string;

  if (segments.length <= MAX_SEGMENTS_PER_PASS) {
    encoderUsed = await renderSingleEdlPass({
      binaryPath: caps.binaryPath,
      encoders: caps.availableH264Encoders,
      inputPath: params.inputPath,
      outputPath: params.outputPath,
      keepSegments: segments,
      speed: parsedEdl.speed,
      hasAudio: mediaInfo.hasAudio,
      storageTier: params.storageTier,
      fps,
      audioCleanup: parsedEdl.audioCleanup,
      rnnoiseModelPath: usableRnnoisePath,
    });
  } else {
    // Batched render for very high segment counts (>40 transcript cuts) to keep memory bounded
    const batchDir = await mkdtemp(path.join(os.tmpdir(), 'yarn-edl-batch-'));
    try {
      const batchFiles: string[] = [];
      let lockedEncoder: string | null = null;
      for (let i = 0; i < segments.length; i += BATCH_CHUNK_SIZE) {
        const chunk = segments.slice(i, i + BATCH_CHUNK_SIZE);
        const batchOut = path.join(batchDir, `batch-${String(batchFiles.length).padStart(3, '0')}.mp4`);
        const used = await renderSingleEdlPass({
          binaryPath: caps.binaryPath,
          encoders: lockedEncoder ? [lockedEncoder] : caps.availableH264Encoders,
          inputPath: params.inputPath,
          outputPath: batchOut,
          keepSegments: chunk,
          speed: 1,
          hasAudio: mediaInfo.hasAudio,
          storageTier: params.storageTier,
          fps,
          audioCleanup: false,
        });
        lockedEncoder ??= used;
        batchFiles.push(batchOut);
      }

      const concatListPath = path.join(batchDir, 'concat.txt');
      const concatList = batchFiles
        .map((f) => `file '${f.replaceAll("'", "'\\''")}'`)
        .join('\n');
      await writeFile(concatListPath, concatList, 'utf8');

      const mergedPath = path.join(batchDir, 'merged.mp4');
      await runFfmpegArgs(caps.binaryPath, [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        concatListPath,
        '-c',
        'copy',
        mergedPath,
      ]);

      const mergedInfo = await probeMediaInfo(mergedPath, params.resourcesRoot);
      encoderUsed = await renderSingleEdlPass({
        binaryPath: caps.binaryPath,
        encoders: lockedEncoder ? [lockedEncoder, ...caps.availableH264Encoders.filter((e) => e !== lockedEncoder)] : caps.availableH264Encoders,
        inputPath: mergedPath,
        outputPath: params.outputPath,
        keepSegments: segments,
        speed: parsedEdl.speed,
        hasAudio: mergedInfo.hasAudio,
        storageTier: params.storageTier,
        fps,
        audioCleanup: parsedEdl.audioCleanup,
        rnnoiseModelPath: usableRnnoisePath,
        skipTrim: true,
      });
    } finally {
      await rm(batchDir, { recursive: true, force: true });
    }
  }

  const [fileInfo, outInfo, faststartVerified] = await Promise.all([
    stat(params.outputPath),
    probeMediaInfo(params.outputPath, params.resourcesRoot),
    verifyMp4FaststartFile(params.outputPath),
  ]);

  return {
    outputPath: params.outputPath,
    encoderUsed,
    sizeBytes: fileInfo.size,
    durationMs: outInfo.durationMs || computeEditedDurationMs(parsedEdl),
    width: outInfo.width,
    height: outInfo.height,
    faststartVerified,
    elapsedMs: Date.now() - startedAt,
  };
}

/**
 * Reads or initializes the non-destructive project.json EDL for a local recording.
 */
export async function readProjectEdl(localDir: string, fallbackDurationMs: number): Promise<ProjectEdl> {
  const edlPath = path.join(localDir, 'project.json');
  try {
    const raw = JSON.parse(await readFile(edlPath, 'utf8')) as unknown;
    return ProjectEdlSchema.parse(raw);
  } catch {
    return {
      version: 1,
      speed: 1,
      audioCleanup: false,
      keepSegments: [{ startMs: 0, endMs: Math.max(100, fallbackDurationMs) }],
    };
  }
}

export async function writeProjectEdl(localDir: string, edl: ProjectEdl): Promise<string> {
  const validated = ProjectEdlSchema.parse(edl);
  const serialized = JSON.stringify(validated, null, 2);
  await writeFile(path.join(localDir, 'project.json'), serialized, 'utf8');
  return createHash('sha256').update(serialized).digest('hex').slice(0, 16);
}

/**
 * Extracts normalized waveform peak amplitudes (0..1) from a recording's audio track
 * using constant-memory streaming reduction over FFmpeg PCM output (never buffers full PCM in RAM).
 */
export async function extractWaveformPeaks(
  mediaPath: string,
  bucketCount = 120,
  resourcesRoot?: string
): Promise<number[]> {
  const rawBuckets = Number.isFinite(bucketCount) ? Math.round(bucketCount) : 120;
  const safeBuckets = Math.min(400, Math.max(16, rawBuckets));
  const info = await probeMediaInfo(mediaPath, resourcesRoot);
  if (!info.hasAudio) {
    return new Array<number>(safeBuckets).fill(0);
  }

  const binaryPath = resolveFfmpegBinary(resourcesRoot);
  // Streaming pyramid reducer keeps O(safeBuckets) memory (~3KB) even on multi-hour recordings
  const workingCapacity = safeBuckets * 2;
  const workingPeaks = new Float32Array(workingCapacity);
  let samplesPerBin = 1;
  let binIndex = 0;
  let samplesInBin = 0;
  let totalSamples = 0;
  let carry = Buffer.alloc(0);

  await new Promise<void>((resolve) => {
    const child = spawn(
      binaryPath,
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        mediaPath,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '4000',
        '-f',
        'f32le',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );

    child.stdout.on('data', (chunk: Buffer) => {
      const buf = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      const usableBytes = buf.byteLength - (buf.byteLength % 4);
      carry = usableBytes < buf.byteLength ? Buffer.from(buf.subarray(usableBytes)) : Buffer.alloc(0);

      for (let off = 0; off < usableBytes; off += 4) {
        const val = Math.abs(buf.readFloatLE(off));
        if (Number.isFinite(val) && val > workingPeaks[binIndex]!) {
          workingPeaks[binIndex] = val;
        }
        totalSamples++;
        samplesInBin++;
        if (samplesInBin >= samplesPerBin) {
          binIndex++;
          samplesInBin = 0;
          if (binIndex >= workingCapacity) {
            for (let i = 0; i < safeBuckets; i++) {
              workingPeaks[i] = Math.max(workingPeaks[i * 2]!, workingPeaks[i * 2 + 1]!);
            }
            workingPeaks.fill(0, safeBuckets);
            binIndex = safeBuckets;
            samplesPerBin *= 2;
          }
        }
      }
    });
    child.on('error', () => resolve());
    child.on('close', () => resolve());
  });

  const filledBins = binIndex + (samplesInBin > 0 ? 1 : 0);
  if (totalSamples === 0 || filledBins === 0) {
    return new Array<number>(safeBuckets).fill(0);
  }

  const peaks = new Array<number>(safeBuckets).fill(0);
  const binsPerOutput = filledBins / safeBuckets;
  let globalMax = 0;

  for (let b = 0; b < safeBuckets; b++) {
    const start = Math.floor(b * binsPerOutput);
    const end = Math.min(filledBins, Math.max(start + 1, Math.floor((b + 1) * binsPerOutput)));
    let peak = 0;
    for (let i = start; i < end; i++) {
      const v = workingPeaks[i]!;
      if (v > peak) peak = v;
    }
    peaks[b] = peak;
    if (peak > globalMax) globalMax = peak;
  }

  if (globalMax <= 0.0001) return peaks;
  return peaks.map((p) => Number(Math.min(1, p / globalMax).toFixed(3)));
}
