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
} from '@freeloom/shared';
import { probeFfmpeg, resolveFfmpegBinary } from './ffmpeg.js';

const execFileAsync = promisify(execFile);

function resolveSidecarBinary(
  envVarName: string,
  candidateNames: readonly string[],
  resourcesRoot?: string
): string | null {
  const override = process.env[envVarName]?.trim();
  if (override && existsSync(override)) return override;

  const suffix = process.platform === 'win32' ? '.exe' : '';
  if (resourcesRoot) {
    for (const name of candidateNames) {
      const bundled = path.join(
        resourcesRoot,
        'bin',
        `${process.platform}-${process.arch}`,
        `${name}${suffix}`
      );
      if (existsSync(bundled)) return bundled;
    }
  }

  return `${candidateNames[0]}${suffix}`;
}

async function checkBinaryExecutable(binaryPath: string | null): Promise<boolean> {
  if (!binaryPath) return false;
  try {
    await execFileAsync(binaryPath, ['--help'], { timeout: 3000 });
    return true;
  } catch (err) {
    // Some CLIs print help and exit with non-zero code; ENOENT means not installed
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code !== 'ENOENT';
  }
}

export async function probeAiRuntimes(resourcesRoot?: string): Promise<AiRuntimeStatus> {
  const whisperPath = resolveSidecarBinary('FREELOOM_WHISPER_PATH', ['whisper-cli', 'whisper'], resourcesRoot);
  const llamaPath = resolveSidecarBinary('FREELOOM_LLAMA_PATH', ['llama-cli', 'llama'], resourcesRoot);

  const [whisperOk, llamaOk, ffmpegCaps] = await Promise.all([
    checkBinaryExecutable(whisperPath),
    checkBinaryExecutable(llamaPath),
    probeFfmpeg(resourcesRoot),
  ]);

  return {
    whisperCliAvailable: whisperOk,
    whisperCliPath: whisperOk ? whisperPath : null,
    llamaCliAvailable: llamaOk,
    llamaCliPath: llamaOk ? llamaPath : null,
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
      let confSum = 0;
      let confCount = 0;

      const flushWord = () => {
        const cleaned = currentText.trim();
        if (!cleaned) return;
        const startMs = Math.max(0, Math.round(currentStartMs));
        const endMs = Math.max(startMs + 20, Math.round(currentEndMs));
        words.push({
          id: `w${++wordCounter}`,
          text: cleaned,
          startMs,
          endMs,
          confidence: confCount > 0 ? Number((confSum / confCount).toFixed(3)) : undefined,
        });
        currentText = '';
        confSum = 0;
        confCount = 0;
      };

      for (const tok of tokens) {
        const rawText = tok.text ?? '';
        // Skip whisper special control tokens like [_BEG_], [_TT_120], [BLANK_AUDIO]
        if (!rawText || /^\[.*\]$/.test(rawText.trim())) continue;

        const dtwMs =
          typeof tok.t_dtw === 'number' && tok.t_dtw > 0 ? Math.round(tok.t_dtw * 10) : null;
        const tokStart = tok.offsets?.from ?? dtwMs ?? seg.offsets?.from ?? currentEndMs;
        const tokEnd = tok.offsets?.to ?? (dtwMs !== null ? dtwMs + 80 : seg.offsets?.to ?? tokStart + 80);

        const startsNewWord = /^\s/.test(rawText) || currentText.length === 0;
        if (startsNewWord && currentText.length > 0) {
          flushWord();
        }

        if (currentText.length === 0) {
          currentStartMs = tokStart;
        }
        currentText += rawText;
        currentEndMs = Math.max(currentEndMs, tokEnd);
        if (typeof tok.p === 'number' && Number.isFinite(tok.p)) {
          confSum += tok.p;
          confCount += 1;
        }
      }
      flushWord();
    } else if (seg.text?.trim()) {
      // Fallback if whisper output lacked per-token timings: distribute segment timestamps across words
      const rawWords = seg.text.trim().split(/\s+/).filter(Boolean);
      const segStart = seg.offsets?.from ?? 0;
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
  const runtimes = await probeAiRuntimes(params.resourcesRoot);
  if (!runtimes.whisperCliAvailable || !runtimes.whisperCliPath) {
    throw new Error(
      'whisper.cpp CLI (`whisper-cli`) not found. Install whisper.cpp or set FREELOOM_WHISPER_PATH.'
    );
  }

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'freeloom-whisper-'));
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
        const { stdout } = await execFileAsync(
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
          ],
          { timeout: 25_000 }
        );
        const candidate = stdout
          .split(/\r?\n/)[0]
          ?.replace(/^["'\s-]+|["'\s.]+$/g, '')
          .trim();
        if (candidate && candidate.length >= 4 && candidate.length <= 80) {
          return { title: candidate, source: 'llm' };
        }
      } catch {
        // Fall through to deterministic extractive title
      }
    }
  }

  return { title: fallbackTitle, source: 'extractive' };
}
