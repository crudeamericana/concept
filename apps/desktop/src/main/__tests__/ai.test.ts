import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import type { AiModelCatalogEntry, AiModelDownloadProgress } from '@yarn/shared';
import { AiModelManager } from '../aiModelManager.js';
import {
  extractAudio16kWav,
  parseWhisperCppJson,
  suggestAutoTitleLocal,
} from '../aiRunner.js';
import { buildEdlFilterScript } from '../edlExport.js';
import { probeFfmpeg } from '../ffmpeg.js';
import { LibraryDatabase } from '../libraryDb.js';

const execFileAsync = promisify(execFile);

describe('AiModelManager (opt-in downloads, SHA-256 verification, uninstall)', () => {
  it('downloads a model, verifies SHA-256, registers it in SQLite, and cleanly uninstalls it', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'yarn-ai-models-'));
    const db = new LibraryDatabase(path.join(tmpRoot, 'library.sqlite'));
    const payload = Buffer.from('synthetic-open-model-weights-v1');
    const expectedSha256 = createHash('sha256').update(payload).digest('hex');

    const testCatalog: AiModelCatalogEntry[] = [
      {
        id: 'test-whisper',
        name: 'Test Whisper',
        kind: 'stt',
        version: '1.0',
        license: 'MIT',
        description: 'Unit test model',
        filename: 'test-whisper.bin',
        approxSizeBytes: payload.byteLength,
        downloadUrl: 'https://models.yarn.test/test-whisper.bin',
        expectedSha256,
      },
      {
        id: 'bad-checksum-model',
        name: 'Corrupted Model',
        kind: 'denoise',
        version: '1.0',
        license: 'BSD-3-Clause',
        description: 'Should fail checksum',
        filename: 'bad.rnnn',
        approxSizeBytes: payload.byteLength,
        downloadUrl: 'https://models.yarn.test/bad.rnnn',
        expectedSha256: '0'.repeat(64),
      },
    ];

    const mockFetch = (async () =>
      new Response(payload, {
        status: 200,
        headers: { 'content-length': String(payload.byteLength) },
      })) as unknown as typeof fetch;

    const manager = new AiModelManager(path.join(tmpRoot, 'models'), db, testCatalog, mockFetch);

    try {
      expect(manager.listModels().every((m) => !m.installed)).toBe(true);

      const stages: AiModelDownloadProgress['stage'][] = [];
      const installed = await manager.downloadModel('test-whisper', (e) => stages.push(e.stage));
      expect(installed.installed).toBe(true);
      expect(installed.installedInfo?.sha256).toBe(expectedSha256);
      expect(stages).toContain('verifying');
      expect(stages).toContain('done');
      expect(existsSync(installed.installedInfo!.localPath)).toBe(true);

      // Mismatched SHA-256 must fail and clean up temporary files
      await expect(manager.downloadModel('bad-checksum-model')).rejects.toThrow(/SHA-256/);
      expect(manager.getInstalledPath('bad-checksum-model')).toBeNull();

      // Uninstall removes file & SQLite row
      expect(await manager.uninstallModel('test-whisper')).toBe(true);
      expect(existsSync(installed.installedInfo!.localPath)).toBe(false);
      expect(manager.getInstalledPath('test-whisper')).toBeNull();
    } finally {
      db.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('Local AI runner (whisper.cpp JSON parser, 16kHz WAV, RNNoise filter, extractive auto-title)', () => {
  it('merges sub-word whisper.cpp JSON tokens and strips control tokens', () => {
    const raw = {
      result: { language: 'en' },
      transcription: [
        {
          offsets: { from: 0, to: 2200 },
          tokens: [
            { text: '[_BEG_]', offsets: { from: 0, to: 0 }, p: 1 },
            { text: ' Hello', offsets: { from: 100, to: 450 }, p: 0.95 },
            { text: ' world', offsets: { from: 500, to: 700 }, p: 0.92 },
            { text: '!', offsets: { from: 700, to: 780 }, p: 0.9 },
            { text: ' [BLANK_AUDIO]', offsets: { from: 800, to: 1200 }, p: 0.8 },
            { text: ' ship', offsets: { from: 1300, to: 1600 }, p: 0.94 },
            { text: 'ping', offsets: { from: 1600, to: 1900 }, p: 0.96 },
          ],
        },
      ],
    };

    const transcript = parseWhisperCppJson(raw, 'whisper-base-en');
    expect(transcript.language).toBe('en');
    expect(transcript.words.map((w) => w.text)).toEqual(['Hello', 'world!', 'shipping']);
    expect(transcript.words[2]?.startMs).toBe(1300);
    expect(transcript.words[2]?.endMs).toBe(1900);
  });

  it('resets currentEndMs between words and prefers valid t_dtw timestamps', () => {
    const raw = {
      result: { language: 'en' },
      transcription: [
        {
          offsets: { from: 0, to: 4000 },
          tokens: [
            // Token 1 has an abnormally large end offset; token 2 must NOT inherit it
            { text: ' First', offsets: { from: 100, to: 3900 }, p: 1.5 },
            { text: ' Second', offsets: { from: 500, to: 800 }, t_dtw: 62, p: 0.9 },
          ],
        },
      ],
    };
    const transcript = parseWhisperCppJson(raw, 'whisper-base-en');
    expect(transcript.words).toHaveLength(2);
    expect(transcript.words[0]?.confidence).toBeLessThanOrEqual(1);
    expect(transcript.words[1]?.startMs).toBe(620); // t_dtw=62 centiseconds => 620ms
    expect(transcript.words[1]?.endMs).toBe(800); // NOT polluted by 3900 from previous word
  });

  it('includes RNNoise arnndn filter with escaped path when audioCleanup is enabled', () => {
    const script = buildEdlFilterScript({
      keepSegments: [{ startMs: 0, endMs: 5000 }],
      speed: 1,
      hasAudio: true,
      maxHeight: 1080,
      audioCleanup: true,
      rnnoiseModelPath: "C:\\Users\\demo\\models\\bd.rnnn",
    });

    expect(script).toContain('highpass=f=80');
    expect(script).toContain("arnndn=m='C\\:/Users/demo/models/bd.rnnn'");
    expect(script).toContain('loudnorm=I=-16:TP=-1.5:LRA=11');
  });

  it('extracts 16kHz mono WAV via FFmpeg and suggests an extractive auto-title offline', async () => {
    const caps = await probeFfmpeg();
    if (!caps.available || !caps.binaryPath || !caps.preferredH264Encoder) {
      return;
    }

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'yarn-wav-'));
    try {
      const mp4Path = path.join(tmpDir, 'sample.mp4');
      const wavPath = path.join(tmpDir, 'audio.wav');

      await execFileAsync(caps.binaryPath, [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=1:size=320x180:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
        '-c:v', caps.preferredH264Encoder, '-c:a', 'aac',
        mp4Path,
      ]);

      await extractAudio16kWav(mp4Path, wavPath);
      const info = await stat(wavPath);
      // 1 second of 16kHz 16-bit mono PCM WAV is ~32,044 bytes
      expect(info.size).toBeGreaterThan(28_000);

      const suggested = await suggestAutoTitleLocal({
        transcript: {
          version: 1,
          language: 'en',
          modelId: 'whisper-base-en',
          words: [
            { id: '1', text: 'So', startMs: 0, endMs: 200 },
            { id: '2', text: 'um', startMs: 200, endMs: 400 },
            { id: '3', text: 'deploying', startMs: 450, endMs: 800 },
            { id: '4', text: 'Cloudflare', startMs: 850, endMs: 1200 },
            { id: '5', text: 'R2', startMs: 1250, endMs: 1400 },
            { id: '6', text: 'lifecycle', startMs: 1450, endMs: 1800 },
            { id: '7', text: 'rules.', startMs: 1850, endMs: 2100 },
          ],
        },
        llamaModelPath: null,
      });

      expect(suggested).toEqual({
        title: 'Deploying Cloudflare R2 lifecycle rules',
        source: 'extractive',
      });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
