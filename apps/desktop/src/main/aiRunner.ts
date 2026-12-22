import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  TranscriptSchema,
  generateExtractiveTitle,
  getAiModelCatalogEntry,
  type AiRuntimeStatus,
  type Transcript,
  type TranscriptWord,
} from '@yarn/shared';
import { probeFfmpeg, probeMediaInfo, resolveFfmpegBinary } from './ffmpeg.js';

const execFileAsync = promisify(execFile);

function resolveSidecarCandidates(
  envVarName: string,
  candidateNames: readonly string[],
  resourcesRoot?: string
): string[] {
  const candidates: string[] = [];
  const override = process.env[envVarName]?.trim();
  if (override && existsSync(override)) {
    candidates.push(override);
  }

  const suffix = process.platform === 'win32' ? '.exe' : '';
  if (resourcesRoot) {
    for (const name of candidateNames) {
      const bundled = path.join(
        resourcesRoot,
        'bin',
        `${process.platform}-${process.arch}`,
        `${name}${suffix}`
      );
      if (existsSync(bundled)) {
        candidates.push(bundled);
      }
    }
  }

  for (const name of candidateNames) {
    candidates.push(`${name}${suffix}`);
  }
  return candidates;
}

async function checkBinaryExecutable(binaryPath: string | null): Promise<boolean> {
  if (!binaryPath) return false;
  try {
    await execFileAsync(binaryPath, ['--help'], { timeout: 3000 });
    return true;
  } catch (err) {
    // Only treat as executable when the process actually ran and exited with a numeric exit code
    const execErr = err as (NodeJS.ErrnoException & { killed?: boolean; code?: string | number }) | undefined;
    if (!execErr || execErr.killed) return false;
    return typeof execErr.code === 'number';
  }
}

async function findExecutableCandidate(candidates: readonly string[]): Promise<string | null> {
  for (const candidate of candidates) {
    if (await checkBinaryExecutable(candidate)) {
      return candidate;
    }
  }
  return null;
}

export async function probeAiRuntimes(resourcesRoot?: string): Promise<AiRuntimeStatus> {
  const whisperCandidates = resolveSidecarCandidates(
    'YARN_WHISPER_PATH',
    ['whisper-cli', 'whisper'],
    resourcesRoot
  );
  const llamaCandidates = resolveSidecarCandidates(
    'YARN_LLAMA_PATH',
    ['llama-cli', 'llama'],
    resourcesRoot
  );

  const [whisperPath, llamaPath, ffmpegCaps] = await Promise.all([
    findExecutableCandidate(whisperCandidates),
    findExecutableCandidate(llamaCandidates),
    probeFfmpeg(resourcesRoot),
  ]);

  return {
    whisperCliAvailable: whisperPath !== null,
    whisperCliPath: whisperPath,
    llamaCliAvailable: llamaPath !== null,
    llamaCliPath: llamaPath,
    ffmpegRnnoiseAvailable: ffmpegCaps.supportsRnnoise,
  };
}

/**
 * Extracts a 16kHz mono 16-bit PCM WAV file required by whisper.cpp.
 */
export async function extractAudio16kWav(
  mediaPath: string,
  outputWavPath: string,
  resourcesRoot?: string
): Promise<void> {
  const ffmpeg = resolveFfmpegBinary(resourcesRoot);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      ffmpeg,
      [
        '-y',
        '-hide_banner',
        '-loglevel',
        'error',
        '-i',
        mediaPath,
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'pcm_s16le',
        outputWavPath,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > 64 * 1024) stderr = stderr.slice(-64 * 1024);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Failed to extract 16kHz WAV for transcription (exit ${code}): ${stderr.trim()}`));
    });
  });
}

interface WhisperJsonToken {
  text?: string;
  offsets?: { from?: number; to?: number };
  t_dtw?: number;
  p?: number;
}

interface WhisperJsonSegment {
  offsets?: { from?: number; to?: number };
  text?: string;
  tokens?: WhisperJsonToken[];
}

interface WhisperJsonOutput {
  result?: { language?: string };
  transcription?: WhisperJsonSegment[];
}

/**
 * Parses `whisper.cpp --output-json-full` output into a validated word-level Transcript,
 * merging sub-word BPE tokens into clean words and stripping special tokens (`[_BEG_]`, `[BLANK_AUDIO]`, etc.).
 */
export function parseWhisperCppJson(raw: unknown, modelId: string): Transcript {
  const data = raw as WhisperJsonOutput;
  const language = data?.result?.language?.trim() || 'en';
  const segments = Array.isArray(data?.transcription) ? data.transcription : [];
  const words: TranscriptWord[] = [];

  let wordCounter = 0;

  for (const seg of segments) {
    const tokens = Array.isArray(seg.tokens) ? seg.tokens : [];
    if (tokens.length > 0) {
      let currentText = '';
      let currentStartMs = 0;
      let currentEndMs = 0;
      let lastEndMs = seg.offsets?.from ?? 0;
      let confSum = 0;
      let confCount = 0;

      const flushWord = () => {
        const cleaned = currentText.trim();
        currentText = '';
        if (!cleaned) {
          currentEndMs = 0;
          confSum = 0;
          confCount = 0;
          return;
        }
        const startMs = Math.max(0, Math.round(currentStartMs));
        const endMs = Math.max(startMs + 20, Math.round(currentEndMs));
        const avgConf = confCount > 0 ? Math.min(1, Math.max(0, confSum / confCount)) : undefined;
        words.push({
          id: `w${++wordCounter}`,
          text: cleaned,
          startMs,
          endMs,
          confidence: avgConf !== undefined ? Number(avgConf.toFixed(3)) : undefined,
        });
        lastEndMs = endMs;
        currentStartMs = 0;
        currentEndMs = 0;
        confSum = 0;
        confCount = 0;
      };

      for (const tok of tokens) {
        const rawText = tok.text ?? '';
        // Skip whisper special control tokens like [_BEG_], [_TT_120], [BLANK_AUDIO]
        if (!rawText || /^\[.*\]$/.test(rawText.trim())) continue;

        // Prefer DTW word alignment (10ms frames) when present; whisper uses -1 when DTW is inactive
        const dtwMs =
          typeof tok.t_dtw === 'number' && Number.isFinite(tok.t_dtw) && tok.t_dtw >= 0
            ? Math.round(tok.t_dtw * 10)
            : null;
        const tokStart = dtwMs ?? tok.offsets?.from ?? seg.offsets?.from ?? lastEndMs;
        const tokEnd =
          dtwMs !== null
            ? Math.max(dtwMs + 60, tok.offsets?.to ?? dtwMs + 80)
            : tok.offsets?.to ?? seg.offsets?.to ?? tokStart + 80;

        const startsNewWord = /^\s/.test(rawText) || currentText.length === 0;
        if (startsNewWord && currentText.length > 0) {
          flushWord();
        }

        if (currentText.length === 0) {
          currentStartMs = tokStart;
          currentEndMs = tokEnd;
        } else {
          currentEndMs = Math.max(currentEndMs, tokEnd);
        }
        currentText += rawText;
        if (typeof tok.p === 'number' && Number.isFinite(tok.p)) {
          confSum += Math.min(1, Math.max(0, tok.p));
          confCount += 1;
        }
      }
      flushWord();
    } else if (seg.text?.trim()) {
      // Fallback if whisper output lacked per-token timings: distribute segment timestamps across words
      const rawWords = seg.text.trim().split(/\s+/).filter(Boolean);
      const segStart = Math.max(0, seg.offsets?.from ?? 0);
      const segEnd = Math.max(segStart + rawWords.length * 100, seg.offsets?.to ?? segStart + 1000);
      const step = (segEnd - segStart) / Math.max(1, rawWords.length);
      for (let i = 0; i < rawWords.length; i++) {
        words.push({
          id: `w${++wordCounter}`,
          text: rawWords[i]!,
          startMs: Math.round(segStart + i * step),
          endMs: Math.round(segStart + (i + 1) * step),
        });
      }
    }
  }

  return TranscriptSchema.parse({
    version: 1,
    language,
    modelId,
    words,
  });
}

export async function readTranscript(localDir: string): Promise<Transcript | null> {
  const filePath = path.join(localDir, 'transcript.json');
  try {
    const raw = JSON.parse(await readFile(filePath, 'utf8')) as unknown;
    return TranscriptSchema.parse(raw);
  } catch {
    return null;
  }
}

export async function writeTranscript(localDir: string, transcript: Transcript): Promise<string> {
  const validated = TranscriptSchema.parse(transcript);
  const filePath = path.join(localDir, 'transcript.json');
  await writeFile(filePath, JSON.stringify(validated, null, 2), 'utf8');
  return filePath;
}

/**
 * Runs local `whisper.cpp` (`whisper-cli`) with `--dtw` word alignment on a recording
 * and persists the resulting `transcript.json` in `localDir`.
 */
export async function transcribeWithWhisperCpp(params: {
  mediaPath: string;
  localDir: string;
  modelId: string;
  modelPath: string;
  resourcesRoot?: string;
}): Promise<Transcript> {
  const mediaInfo = await probeMediaInfo(params.mediaPath, params.resourcesRoot);
  if (!mediaInfo.hasAudio) {
    throw new Error('This recording has no audio track to transcribe.');
  }

  const runtimes = await probeAiRuntimes(params.resourcesRoot);
  if (!runtimes.whisperCliAvailable || !runtimes.whisperCliPath) {
    throw new Error(
      'whisper.cpp CLI (`whisper-cli`) not found. Install whisper.cpp or set YARN_WHISPER_PATH.'
    );
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'yarn-whisper-'));
  try {
    const wavPath = path.join(tmpDir, 'audio.wav');
    const outPrefix = path.join(tmpDir, 'out');
    await extractAudio16kWav(params.mediaPath, wavPath, params.resourcesRoot);

    const catalogEntry = getAiModelCatalogEntry(params.modelId);
    const args: string[] = [
      '-m',
      params.modelPath,
      '-f',
      wavPath,
      '--output-json-full',
      '-of',
      outPrefix,
      '--no-prints',
    ];
    // Multilingual Whisper models need `-l auto` so non-English speech is auto-detected
    if (!params.modelId.endsWith('.en')) {
      args.push('-l', 'auto');
    }
    if (catalogEntry?.whisperDtwPreset) {
      args.push('--dtw', catalogEntry.whisperDtwPreset);
    }

    await execFileAsync(runtimes.whisperCliPath, args, { timeout: 10 * 60 * 1000 });
    const jsonRaw = JSON.parse(await readFile(`${outPrefix}.json`, 'utf8')) as unknown;
    const transcript = parseWhisperCppJson(jsonRaw, params.modelId);
    await writeTranscript(params.localDir, transcript);
    return transcript;
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

async function runLlamaPrompt(binaryPath: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(binaryPath, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    let stdout = '';
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(stdout);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(new Error('llama-cli timed out'));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.length > 16 * 1024) stdout = stdout.slice(0, 16 * 1024);
    });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (code === 0) finish();
      else finish(new Error(`llama-cli exited with code ${code}`));
    });
  });
}

/**
 * Generates a concise local title from a transcript.
 * Uses local `llama.cpp` + `Qwen2.5-0.5B-Instruct` when installed, and always falls back
 * seamlessly to instant zero-download extractive title generation.
 */
export async function suggestAutoTitleLocal(params: {
  transcript: Transcript;
  llamaModelPath?: string | null;
  resourcesRoot?: string;
}): Promise<{ title: string; source: 'llm' | 'extractive' }> {
  const fallbackTitle = generateExtractiveTitle(params.transcript);

  if (params.llamaModelPath && existsSync(params.llamaModelPath)) {
    const runtimes = await probeAiRuntimes(params.resourcesRoot);
    if (runtimes.llamaCliAvailable && runtimes.llamaCliPath) {
      try {
        const snippet = params.transcript.words
          .slice(0, 140)
          .map((w) => w.text)
          .join(' ');
        const prompt = `Write a concise 4-to-7 word video title for this screen recording transcript. Output only the title without quotes:\n\n${snippet}\n\nTitle:`;
        const stdout = await runLlamaPrompt(
          runtimes.llamaCliPath,
          [
            '-m',
            params.llamaModelPath,
            '-p',
            prompt,
            '-n',
            '24',
            '--temp',
            '0.2',
            '--no-display-prompt',
            '-no-cnv',
          ],
          25_000
        );
        const firstNonEmpty = stdout
          .split(/\r?\n/)
          .map((line) => line.replace(/^["'\s-]+|["'\s.]+$/g, '').trim())
          .find((line) => line.length > 0);
        if (firstNonEmpty && firstNonEmpty.length >= 4 && firstNonEmpty.length <= 80) {
          return { title: firstNonEmpty, source: 'llm' };
        }
      } catch {
        // Fall through to deterministic extractive title
      }
    }
  }

  return { title: fallbackTitle, source: 'extractive' };
}
