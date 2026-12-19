import type { StorageTier } from './constants.js';

export type CaptureMode = 'screen' | 'window' | 'region';

export interface CaptureSource {
  id: string;
  name: string;
  kind: 'screen' | 'window';
  thumbnailDataUrl: string;
  displayId?: string;
}

export interface CaptureRegion {
  /** Normalized 0..1 coordinates relative to the target display */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CameraBubbleState {
  visible: boolean;
  /** Normalized 0..1 center position on the captured surface */
  normX: number;
  normY: number;
  /** Diameter as fraction of capture height (e.g. 0.16 = small, 0.22 = medium, 0.28 = large) */
  normSize: number;
  mirrored: boolean;
}

export interface FfmpegCapabilities {
  available: boolean;
  binaryPath: string | null;
  version: string | null;
  preferredH264Encoder: string | null;
  availableH264Encoders: string[];
  supportsRnnoise: boolean;
  isLgplCompatibleChoice: boolean;
}

export interface SpikeExportRequest {
  inputPath: string;
  outputPath?: string;
  storageTier: StorageTier;
  width?: number;
  height?: number;
  fps?: number;
}

export interface SpikeExportResult {
  outputPath: string;
  encoderUsed: string;
  sizeBytes: number;
  durationMs: number;
  faststartVerified: boolean;
  elapsedMs: number;
}

export interface DesktopApi {
  platform: string;
  listCaptureSources: () => Promise<CaptureSource[]>;
  selectCaptureSource: (sourceId: string, includeSystemAudio: boolean) => Promise<void>;
  setCameraBubbleVisible: (visible: boolean) => Promise<CameraBubbleState>;
  updateCameraBubble: (patch: Partial<CameraBubbleState>) => Promise<CameraBubbleState>;
  getCameraBubbleState: () => Promise<CameraBubbleState>;
  onCameraBubbleChanged: (listener: (state: CameraBubbleState) => void) => () => void;
  setHudVisible: (visible: boolean) => Promise<void>;
  probeFfmpeg: () => Promise<FfmpegCapabilities>;
  saveRecordingChunk: (sessionId: string, chunkIndex: number, data: Uint8Array) => Promise<string>;
  finalizeAndExportSpike: (
    sessionId: string,
    storageTier: StorageTier
  ) => Promise<SpikeExportResult>;
}
