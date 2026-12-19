export type AiModelKind = 'stt' | 'denoise' | 'title';

export interface AiModelCatalogEntry {
  id: string;
  name: string;
  kind: AiModelKind;
  version: string;
  license: string;
  description: string;
  filename: string;
  approxSizeBytes: number;
  downloadUrl: string;
  /** Optional pinned SHA-256 hex digest; if present, downloads failing checksum are rejected */
  expectedSha256?: string;
  /** Optional whisper.cpp --dtw preset name */
  whisperDtwPreset?: string;
}

export interface InstalledAiModel {
  modelId: string;
  kind: AiModelKind;
  version: string;
  sha256: string;
  localPath: string;
  sizeBytes: number;
  installedAt: number;
}

export interface AiModelStatus extends AiModelCatalogEntry {
  installed: boolean;
  installedInfo: InstalledAiModel | null;
}

export interface AiModelDownloadProgress {
  modelId: string;
  stage: 'downloading' | 'verifying' | 'done' | 'canceled' | 'error';
  downloadedBytes: number;
  totalBytes: number;
  percent: number;
  message?: string;
}

export interface AiRuntimeStatus {
  whisperCliAvailable: boolean;
  whisperCliPath: string | null;
  llamaCliAvailable: boolean;
  llamaCliPath: string | null;
  ffmpegRnnoiseAvailable: boolean;
}

/**
 * Curated catalog of 100% free, permissively licensed open-weight models
 * that run strictly on-device with zero cloud AI cost.
 */
export const AI_MODEL_CATALOG: readonly AiModelCatalogEntry[] = [
  {
    id: 'whisper-base-en',
    name: 'Whisper Base (English)',
    kind: 'stt',
    version: '1.0',
    license: 'MIT',
    description: 'Fast on-device English transcription with word-level timestamps for captions & edit-by-transcript.',
    filename: 'ggml-base.en.bin',
    approxSizeBytes: 147_951_465,
    downloadUrl:
      'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin',
    whisperDtwPreset: 'base.en',
  },
  {
    id: 'whisper-small',
    name: 'Whisper Small (Multilingual)',
    kind: 'stt',
    version: '1.0',
    license: 'MIT',
    description: 'Higher-accuracy multilingual on-device speech-to-text across 90+ languages.',
    filename: 'ggml-small.bin',
    approxSizeBytes: 487_601_967,
    downloadUrl:
      'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin',
    whisperDtwPreset: 'small',
  },
  {
    id: 'rnnoise-bd',
    name: 'RNNoise Voice Denoiser',
    kind: 'denoise',
    version: '1.0',
    license: 'BSD-3-Clause',
    description: 'Ultra-lightweight neural background noise suppression model for FFmpeg arnndn audio cleanup.',
    filename: 'bd.rnnn',
    approxSizeBytes: 112_000,
    downloadUrl:
      'https://raw.githubusercontent.com/GregorR/rnnoise-models/master/beguiling-drafter-2018-08-30/bd.rnnn',
  },
  {
    id: 'qwen2.5-0.5b',
    name: 'Qwen2.5 0.5B Instruct (Auto Title)',
    kind: 'title',
    version: 'q4_k_m',
    license: 'Apache-2.0',
    description: 'Tiny local LLM for smart concise video titles via llama.cpp (optional; instant heuristic title works without it).',
    filename: 'qwen2.5-0.5b-instruct-q4_k_m.gguf',
    approxSizeBytes: 417_000_000,
    downloadUrl:
      'https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/qwen2.5-0.5b-instruct-q4_k_m.gguf',
  },
] as const;

export function getAiModelCatalogEntry(modelId: string): AiModelCatalogEntry | undefined {
  return AI_MODEL_CATALOG.find((m) => m.id === modelId);
}
