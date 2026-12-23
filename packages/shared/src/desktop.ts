import type { AiModelDownloadProgress, AiModelStatus, AiRuntimeStatus } from './ai.js';
import type { UserAccountInfo } from './api.js';
import type { ByoConfigInput, ByoConnectionTestResult, ByoPublicConfig } from './byo.js';
import type { ShareStatus, StorageTier } from './constants.js';
import type { ProjectEdl } from './edl.js';
import type { Transcript } from './transcript.js';
import type {
  GuideCaptureState,
  GuideDocument,
  GuideExportFormat,
  GuideExportResult,
  GuidePermissionStatus,
  GuidePolishResult,
  GuideStartOptions,
  LocalGuideSummary,
} from './guide.js';

export type CaptureMode = 'screen' | 'window' | 'region';
export type CountdownSeconds = 0 | 3 | 5;
export type RecorderPhase = 'idle' | 'countdown' | 'recording' | 'paused' | 'finalizing';
export type HudAction = 'pause' | 'resume' | 'stop' | 'restart' | 'cancel' | 'toggle-mute' | 'add-step';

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

export interface RecorderHudState {
  phase: RecorderPhase;
  elapsedMs: number;
  countdownRemaining: number;
  segmentCount: number;
  muted: boolean;
  hudMode?: 'video' | 'guide';
  guideStepCount?: number;
}

export interface LocalRecordingShare {
  shareId: string;
  storageTier: StorageTier;
  status: ShareStatus;
  shareUrl: string;
  mediaUrl: string;
  expiresAt: number | null;
  uploadedAt: number;
}

export interface LocalRecording {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  durationMs: number;
  width: number;
  height: number;
  fps: number;
  sizeBytes: number;
  localDir: string;
  mediaPath: string;
  thumbnailPath: string | null;
  hasTranscript: boolean;
  edlHash: string | null;
  share: LocalRecordingShare | null;
}

export interface RecoverableSession {
  sessionId: string;
  segmentCount: number;
  totalSizeBytes: number;
  startedAt: number;
}

export interface FinalizeRecordingInput {
  sessionId: string;
  title?: string;
  durationMs: number;
  width: number;
  height: number;
  fps: number;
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
  width?: number;
  height?: number;
  faststartVerified: boolean;
  elapsedMs: number;
}

export interface ShareProgressEvent {
  recordingId: string;
  stage:
    | 'exporting'
    | 'initializing'
    | 'uploading_thumbnail'
    | 'uploading_video'
    | 'completing'
    | 'done'
    | 'error';
  percent: number;
  shareUrl?: string;
  message?: string;
}

export interface ShareRecordingResult {
  recording: LocalRecording;
  shareUrl: string;
  qrSvg: string;
}

export interface DesktopSettings {
  apiBaseUrl: string;
}

export type PermissionState = 'granted' | 'denied' | 'not-determined' | 'restricted' | 'unknown';

export interface MediaPermissionsStatus {
  platform: string;
  screen: PermissionState;
  camera: PermissionState;
  microphone: PermissionState;
  allGranted: boolean;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  checkedAt: number;
  error?: string;
}

export interface DesktopApi {
  platform: string;
  appVersion: string;
  // Capture & region selection
  listCaptureSources: () => Promise<CaptureSource[]>;
  selectCaptureSource: (sourceId: string, includeSystemAudio: boolean) => Promise<void>;
  openRegionSelector: (displayId?: string) => Promise<CaptureRegion | null>;
  submitRegionSelection: (region: CaptureRegion | null) => Promise<void>;

  // Camera bubble & floating HUD
  setCameraBubbleVisible: (visible: boolean) => Promise<CameraBubbleState>;
  updateCameraBubble: (patch: Partial<CameraBubbleState>) => Promise<CameraBubbleState>;
  getCameraBubbleState: () => Promise<CameraBubbleState>;
  onCameraBubbleChanged: (listener: (state: CameraBubbleState) => void) => () => void;
  setHudVisible: (visible: boolean) => Promise<void>;
  updateHudState: (state: RecorderHudState) => Promise<void>;
  getHudState: () => Promise<RecorderHudState>;
  onHudStateChanged: (listener: (state: RecorderHudState) => void) => () => void;
  sendHudAction: (action: HudAction) => Promise<void>;
  onHudAction: (listener: (action: HudAction) => void) => () => void;

  // FFmpeg & segmented crash-safe recording
  probeFfmpeg: () => Promise<FfmpegCapabilities>;
  saveRecordingChunk: (sessionId: string, chunkIndex: number, data: Uint8Array) => Promise<string>;
  appendSegmentChunk: (sessionId: string, segmentIndex: number, data: Uint8Array) => Promise<string>;
  finalizeRecording: (input: FinalizeRecordingInput) => Promise<LocalRecording>;
  discardRecordingSession: (sessionId: string) => Promise<void>;
  finalizeAndExportSpike: (
    sessionId: string,
    storageTier: StorageTier
  ) => Promise<SpikeExportResult>;

  // Crash recovery
  listRecoverableSessions: () => Promise<RecoverableSession[]>;
  recoverSession: (sessionId: string) => Promise<LocalRecording>;
  discardRecoverableSession: (sessionId: string) => Promise<void>;

  // Local Library, Local Editor & Instant Sharing
  listRecordings: (search?: string) => Promise<LocalRecording[]>;
  renameRecording: (id: string, title: string) => Promise<LocalRecording | null>;
  deleteRecording: (id: string) => Promise<boolean>;
  revealRecordingInFolder: (id: string) => Promise<void>;
  getProjectEdl: (recordingId: string) => Promise<ProjectEdl>;
  saveProjectEdl: (recordingId: string, edl: ProjectEdl) => Promise<LocalRecording | null>;
  getWaveformPeaks: (recordingId: string, bucketCount?: number) => Promise<number[]>;
  exportEditedRecording: (
    recordingId: string,
    storageTier: StorageTier
  ) => Promise<SpikeExportResult>;
  shareRecording: (recordingId: string, storageTier: StorageTier) => Promise<ShareRecordingResult>;
  unpublishRecording: (recordingId: string) => Promise<LocalRecording | null>;
  generateQrSvg: (url: string) => Promise<string>;
  onShareProgress: (listener: (event: ShareProgressEvent) => void) => () => void;
  copyToClipboard: (text: string) => Promise<void>;
  openExternalUrl: (url: string) => Promise<void>;
  getSettings: () => Promise<DesktopSettings>;
  updateSettings: (patch: Partial<DesktopSettings>) => Promise<DesktopSettings>;

  // On-Device AI Pack (100% local open models)
  listAiModels: () => Promise<AiModelStatus[]>;
  probeAiRuntimes: () => Promise<AiRuntimeStatus>;
  downloadAiModel: (modelId: string) => Promise<AiModelStatus>;
  cancelAiModelDownload: (modelId: string) => Promise<void>;
  uninstallAiModel: (modelId: string) => Promise<boolean>;
  onAiModelProgress: (listener: (event: AiModelDownloadProgress) => void) => () => void;
  getTranscript: (recordingId: string) => Promise<Transcript | null>;
  transcribeRecording: (recordingId: string, modelId?: string) => Promise<Transcript>;
  suggestAutoTitle: (recordingId: string) => Promise<{ title: string; source: 'llm' | 'extractive' }>;

  // BYO Storage (credentials stay strictly in OS Keychain)
  getByoConfig: () => Promise<ByoPublicConfig>;
  saveByoConfig: (input: ByoConfigInput) => Promise<ByoPublicConfig>;
  clearByoConfig: () => Promise<ByoPublicConfig>;
  testByoConnection: (input?: ByoConfigInput) => Promise<ByoConnectionTestResult>;

  // Optional Account & $10/mo Paid Hosting
  requestMagicLink: (email: string) => Promise<{ ok: boolean; devToken?: string }>;
  verifyMagicLink: (token: string) => Promise<UserAccountInfo>;
  getAccountInfo: () => Promise<UserAccountInfo | null>;
  signOutAccount: () => Promise<void>;
  startPaidCheckout: () => Promise<{ checkoutUrl: string }>;
  openBillingPortal: () => Promise<{ portalUrl: string }>;

  // OS Permissions Onboarding & Auto-Update Check
  getPermissionsStatus: () => Promise<MediaPermissionsStatus>;
  requestMediaPermission: (kind: 'camera' | 'microphone') => Promise<boolean>;
  openPermissionSettings: (kind: 'screen' | 'camera' | 'microphone') => Promise<void>;
  checkForUpdates: () => Promise<UpdateCheckResult>;

  // Guide Mode (local-first step-by-step SOP capture & export)
  guides: {
    getPermissions: () => Promise<GuidePermissionStatus>;
    openPermissionSettings: (kind: 'screen' | 'accessibility' | 'input') => Promise<void>;
    startCapture: (options?: GuideStartOptions) => Promise<GuideCaptureState>;
    pauseCapture: () => Promise<GuideCaptureState>;
    resumeCapture: () => Promise<GuideCaptureState>;
    addManualStep: () => Promise<GuideCaptureState>;
    stopCapture: () => Promise<GuideDocument | null>;
    getCaptureState: () => Promise<GuideCaptureState>;
    onCaptureStateChanged: (listener: (state: GuideCaptureState) => void) => () => void;
    list: (search?: string) => Promise<LocalGuideSummary[]>;
    get: (id: string) => Promise<GuideDocument | null>;
    createBlank: (title?: string) => Promise<GuideDocument>;
    save: (doc: GuideDocument) => Promise<LocalGuideSummary>;
    delete: (id: string) => Promise<boolean>;
    reveal: (id: string) => Promise<void>;
    export: (id: string, format: GuideExportFormat) => Promise<GuideExportResult>;
    share: (id: string, storageTier?: 'free' | 'paid') => Promise<{
      shareId: string;
      shareUrl: string;
      expiresAt: number | null;
      redactionsApplied: number;
      guide: LocalGuideSummary;
    }>;
    unpublish: (id: string) => Promise<LocalGuideSummary | null>;
    polish: (id: string) => Promise<GuidePolishResult>;
  };

  toMediaUrl: (filePath: string) => string;
}
