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
} from '@freeloom/shared';
import {
  probeFfmpeg,
  probeMediaInfo,
  resolveFfmpegBinary,
  verifyMp4FaststartFile,
} from './ffmpeg.js';

const MAX_SEGMENTS_PER_PASS = 40;
const BATCH_CHUNK_SIZE = 25;

export function buildAtempoChain(speed: number): string {
  if (Math.abs(speed - 1) < 0.001) return '';
  const filters: string[] = [];
  let remaining = speed;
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

function escapeFfmpegFilterPath(filePath: string): string {
  // FFmpeg filtergraphs treat backslashes, colons, and single quotes specially
  return filePath
    .replaceAll('\\', '/')
    .replaceAll(':', '\\:')
    .replaceAll("'", "\\'");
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
}): string {
  const segments = normalizeRanges(params.keepSegments);
  if (segments.length === 0) {
    throw new Error('Cannot compile EDL filtergraph with zero keepSegments');
  }

  const lines: string[] = [];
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

  let videoSource = '[v0]';
  if (segments.length > 1) {
    lines.push(`${vInputs.join('')}concat=n=${segments.length}:v=1:a=0[vcat];`);
    videoSource = '[vcat]';
  }

  const vPost: string[] = [];
  if (Math.abs(params.speed - 1) >= 0.001) {
    vPost.push(`setpts=PTS/${Number(params.speed.toFixed(4))}`);
  }
  if (params.maxHeight !== null) {
    vPost.push(`scale=-2:'min(${params.maxHeight},ih)'`);
  } else {
    vPost.push('scale=trunc(iw/2)*2:trunc(ih/2)*2');
  }
  lines.push(`${videoSource}${vPost.join(',')}[vout]`);

  if (params.hasAudio) {
    // Add semicolon to previous line before appending audio chain
    lines[lines.length - 1] = `${lines[lines.length - 1]};`;

    let audioSource = '[a0]';
    if (segments.length > 1) {
      lines.push(`${aInputs.join('')}concat=n=${segments.length}:v=0:a=1[acat];`);
      audioSource = '[acat]';
    }

    const aPost: string[] = [];
    const atempo = buildAtempoChain(params.speed);
    if (atempo) aPost.push(atempo);
    if (params.audioCleanup) {
      aPost.push('highpass=f=80');
      if (params.rnnoiseModelPath) {
        aPost.push(`arnndn=m='${escapeFfmpegFilterPath(params.rnnoiseModelPath)}'`);
      }
      aPost.push('loudnorm=I=-16:TP=-1.5:LRA=11');
    }

    if (aPost.length > 0) {
      lines.push(`${audioSource}${aPost.join(',')}[aout]`);
    } else {
      lines.push(`${audioSource}anull[aout]`);
    }
  }

  return lines.join('\n');
}

async function runFfmpegArgs(binaryPath: string, args: string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(binaryPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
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
}): Promise<string> {
  const limits = TIER_LIMITS[params.storageTier];
  const targetFps = Math.min(params.fps || 30, limits.maxFps);
  const videoBitrate = `${limits.targetVideoBitrateKbps}k`;
  const audioBitrate = `${limits.audioBitrateKbps}k`;

  const scriptContent = buildEdlFilterScript({
    keepSegments: params.keepSegments,
    speed: params.speed,
    hasAudio: params.hasAudio,
    maxHeight: limits.maxHeight,
    audioCleanup: params.audioCleanup,
    rnnoiseModelPath: params.rnnoiseModelPath,
  });

  const scriptPath = path.join(
    os.tmpdir(),
    `freeloom-edl-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.ffscript`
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
          args.push('-c:a', 'aac', '-b:a', audioBitrate);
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
    const batchDir = await mkdtemp(path.join(os.tmpdir(), 'freeloom-edl-batch-'));
    try {
      const batchFiles: string[] = [];
      for (let i = 0; i < segments.length; i += BATCH_CHUNK_SIZE) {
        const chunk = segments.slice(i, i + BATCH_CHUNK_SIZE);
        const batchOut = path.join(batchDir, `batch-${String(batchFiles.length).padStart(3, '0')}.mp4`);
        await renderSingleEdlPass({
          binaryPath: caps.binaryPath,
          encoders: caps.availableH264Encoders,
          inputPath: params.inputPath,
          outputPath: batchOut,
          keepSegments: chunk,
          speed: 1,
          hasAudio: mediaInfo.hasAudio,
          storageTier: params.storageTier,
          fps,
          audioCleanup: false,
        });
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
        encoders: caps.availableH264Encoders,
        inputPath: mergedPath,
        outputPath: params.outputPath,
        keepSegments: [{ startMs: 0, endMs: Math.max(100, mergedInfo.durationMs) }],
        speed: parsedEdl.speed,
        hasAudio: mergedInfo.hasAudio,
        storageTier: params.storageTier,
        fps,
        audioCleanup: parsedEdl.audioCleanup,
        rnnoiseModelPath: usableRnnoisePath,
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
 * using FFmpeg PCM output so the timeline displays an accurate visual audio waveform.
 */
export async function extractWaveformPeaks(
  mediaPath: string,
  bucketCount = 120,
  resourcesRoot?: string
): Promise<number[]> {
  const safeBuckets = Math.min(400, Math.max(16, Math.round(bucketCount)));
  const info = await probeMediaInfo(mediaPath, resourcesRoot);
  if (!info.hasAudio) {
    return new Array<number>(safeBuckets).fill(0);
  }

  const binaryPath = resolveFfmpegBinary(resourcesRoot);
  const chunks: Buffer[] = [];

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
    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    child.on('error', () => resolve());
    child.on('close', () => resolve());
  });

  const pcm = Buffer.concat(chunks);
  const totalSamples = Math.floor(pcm.byteLength / 4);
  if (totalSamples === 0) {
    return new Array<number>(safeBuckets).fill(0);
  }

  const peaks = new Array<number>(safeBuckets).fill(0);
  const samplesPerBucket = totalSamples / safeBuckets;
  let globalMax = 0;

  for (let b = 0; b < safeBuckets; b++) {
    const start = Math.floor(b * samplesPerBucket);
    const end = Math.min(totalSamples, Math.max(start + 1, Math.floor((b + 1) * samplesPerBucket)));
    let peak = 0;
    for (let s = start; s < end; s++) {
      const val = Math.abs(pcm.readFloatLE(s * 4));
      if (Number.isFinite(val) && val > peak) peak = val;
    }
    peaks[b] = peak;
    if (peak > globalMax) globalMax = peak;
  }

  if (globalMax <= 0.0001) return peaks;
  return peaks.map((p) => Number(Math.min(1, p / globalMax).toFixed(3)));
}
