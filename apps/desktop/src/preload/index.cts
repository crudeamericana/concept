import { contextBridge, ipcRenderer } from 'electron';
import type {
  AiModelDownloadProgress,
  ByoConfigInput,
  CameraBubbleState,
  CaptureRegion,
  DesktopApi,
  DesktopSettings,
  FinalizeRecordingInput,
  GuideCaptureState,
  GuideDocument,
  GuideExportFormat,
  GuideStartOptions,
  HudAction,
  ProjectEdl,
  RecorderHudState,
  ShareProgressEvent,
  StorageTier,
} from '@yarn/shared';

const versionArg = process.argv.find((arg) => arg.startsWith('--yarn-version='));
const appVersion =
  (versionArg ? versionArg.slice('--yarn-version='.length) : '') ||
  process.env.npm_package_version ||
  '0.1.0';

const desktopApi: DesktopApi = {
  platform: process.platform,
  appVersion,
  listCaptureSources: () => ipcRenderer.invoke('capture:listSources'),
  selectCaptureSource: (sourceId: string, includeSystemAudio: boolean) =>
    ipcRenderer.invoke('capture:selectSource', sourceId, includeSystemAudio),
  openRegionSelector: (displayId?: string) => ipcRenderer.invoke('region:open', displayId),
  submitRegionSelection: (region: CaptureRegion | null) =>
    ipcRenderer.invoke('region:submit', region),

  setCameraBubbleVisible: (visible: boolean) => ipcRenderer.invoke('bubble:setVisible', visible),
  updateCameraBubble: (patch: Partial<CameraBubbleState>) =>
    ipcRenderer.invoke('bubble:update', patch),
  getCameraBubbleState: () => ipcRenderer.invoke('bubble:getState'),
  onCameraBubbleChanged: (listener: (state: CameraBubbleState) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, state: CameraBubbleState) => {
      listener(state);
    };
    ipcRenderer.on('bubble:changed', wrapped);
    return () => {
      ipcRenderer.removeListener('bubble:changed', wrapped);
    };
  },

  setHudVisible: (visible: boolean) => ipcRenderer.invoke('hud:setVisible', visible),
  updateHudState: (state: RecorderHudState) => ipcRenderer.invoke('hud:updateState', state),
  getHudState: () => ipcRenderer.invoke('hud:getState'),
  onHudStateChanged: (listener: (state: RecorderHudState) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, state: RecorderHudState) => {
      listener(state);
    };
    ipcRenderer.on('hud:state', wrapped);
    return () => {
      ipcRenderer.removeListener('hud:state', wrapped);
    };
  },
  sendHudAction: (action: HudAction) => ipcRenderer.invoke('hud:action', action),
  onHudAction: (listener: (action: HudAction) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, action: HudAction) => {
      listener(action);
    };
    ipcRenderer.on('hud:action', wrapped);
    return () => {
      ipcRenderer.removeListener('hud:action', wrapped);
    };
  },

  probeFfmpeg: () => ipcRenderer.invoke('ffmpeg:probe'),
  saveRecordingChunk: (sessionId: string, chunkIndex: number, data: Uint8Array) =>
    ipcRenderer.invoke('recording:saveChunk', sessionId, chunkIndex, data),
  appendSegmentChunk: (sessionId: string, segmentIndex: number, data: Uint8Array) =>
    ipcRenderer.invoke('recording:appendSegmentChunk', sessionId, segmentIndex, data),
  finalizeRecording: (input: FinalizeRecordingInput) =>
    ipcRenderer.invoke('recording:finalize', input),
  discardRecordingSession: (sessionId: string) =>
    ipcRenderer.invoke('recording:discardSession', sessionId),
  finalizeAndExportSpike: (sessionId: string, storageTier: StorageTier) =>
    ipcRenderer.invoke('recording:finalizeAndExportSpike', sessionId, storageTier),

  listRecoverableSessions: () => ipcRenderer.invoke('recovery:list'),
  recoverSession: (sessionId: string) => ipcRenderer.invoke('recovery:recover', sessionId),
  discardRecoverableSession: (sessionId: string) =>
    ipcRenderer.invoke('recovery:discard', sessionId),

  listRecordings: (search?: string) => ipcRenderer.invoke('library:list', search),
  renameRecording: (id: string, title: string) => ipcRenderer.invoke('library:rename', id, title),
  deleteRecording: (id: string) => ipcRenderer.invoke('library:delete', id),
  revealRecordingInFolder: (id: string) => ipcRenderer.invoke('library:reveal', id),

  getProjectEdl: (recordingId: string) => ipcRenderer.invoke('editor:getEdl', recordingId),
  saveProjectEdl: (recordingId: string, edl: ProjectEdl) =>
    ipcRenderer.invoke('editor:saveEdl', recordingId, edl),
  getWaveformPeaks: (recordingId: string, bucketCount?: number) =>
    ipcRenderer.invoke('editor:waveform', recordingId, bucketCount),
  exportEditedRecording: (recordingId: string, storageTier: StorageTier) =>
    ipcRenderer.invoke('editor:export', recordingId, storageTier),

  shareRecording: (recordingId: string, storageTier: StorageTier) =>
    ipcRenderer.invoke('share:recording', recordingId, storageTier),
  unpublishRecording: (recordingId: string) => ipcRenderer.invoke('share:unpublish', recordingId),
  generateQrSvg: (url: string) => ipcRenderer.invoke('share:qr', url),
  onShareProgress: (listener: (event: ShareProgressEvent) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, event: ShareProgressEvent) => {
      listener(event);
    };
    ipcRenderer.on('share:progress', wrapped);
    return () => {
      ipcRenderer.removeListener('share:progress', wrapped);
    };
  },
  copyToClipboard: (text: string) => ipcRenderer.invoke('system:copy', text),
  openExternalUrl: (url: string) => ipcRenderer.invoke('system:openExternal', url),
  getSettings: () => ipcRenderer.invoke('settings:get'),
  updateSettings: (patch: Partial<DesktopSettings>) => ipcRenderer.invoke('settings:update', patch),

  listAiModels: () => ipcRenderer.invoke('ai:listModels'),
  probeAiRuntimes: () => ipcRenderer.invoke('ai:probeRuntimes'),
  downloadAiModel: (modelId: string) => ipcRenderer.invoke('ai:downloadModel', modelId),
  cancelAiModelDownload: (modelId: string) => ipcRenderer.invoke('ai:cancelDownload', modelId),
  uninstallAiModel: (modelId: string) => ipcRenderer.invoke('ai:uninstallModel', modelId),
  onAiModelProgress: (listener: (event: AiModelDownloadProgress) => void) => {
    const wrapped = (_event: Electron.IpcRendererEvent, event: AiModelDownloadProgress) => {
      listener(event);
    };
    ipcRenderer.on('ai:modelProgress', wrapped);
    return () => {
      ipcRenderer.removeListener('ai:modelProgress', wrapped);
    };
  },
  getTranscript: (recordingId: string) => ipcRenderer.invoke('ai:getTranscript', recordingId),
  transcribeRecording: (recordingId: string, modelId?: string) =>
    ipcRenderer.invoke('ai:transcribe', recordingId, modelId),
  suggestAutoTitle: (recordingId: string) => ipcRenderer.invoke('ai:suggestTitle', recordingId),

  getByoConfig: () => ipcRenderer.invoke('byo:get'),
  saveByoConfig: (input: ByoConfigInput) => ipcRenderer.invoke('byo:save', input),
  clearByoConfig: () => ipcRenderer.invoke('byo:clear'),
  testByoConnection: (input?: ByoConfigInput) => ipcRenderer.invoke('byo:test', input),

  requestMagicLink: (email: string) => ipcRenderer.invoke('account:requestMagicLink', email),
  verifyMagicLink: (token: string) => ipcRenderer.invoke('account:verifyMagicLink', token),
  getAccountInfo: () => ipcRenderer.invoke('account:getInfo'),
  signOutAccount: () => ipcRenderer.invoke('account:signOut'),
  startPaidCheckout: () => ipcRenderer.invoke('billing:checkout'),
  openBillingPortal: () => ipcRenderer.invoke('billing:portal'),

  getPermissionsStatus: () => ipcRenderer.invoke('permissions:status'),
  requestMediaPermission: (kind: 'camera' | 'microphone') =>
    ipcRenderer.invoke('permissions:request', kind),
  openPermissionSettings: (kind: 'screen' | 'camera' | 'microphone') =>
    ipcRenderer.invoke('permissions:openSettings', kind),
  checkForUpdates: () => ipcRenderer.invoke('app:checkUpdates'),

  guides: {
    getPermissions: () => ipcRenderer.invoke('guides:getPermissions'),
    openPermissionSettings: (kind: 'screen' | 'accessibility' | 'input') =>
      ipcRenderer.invoke('guides:openPermissionSettings', kind),
    startCapture: (options?: GuideStartOptions) =>
      ipcRenderer.invoke('guides:startCapture', options),
    pauseCapture: () => ipcRenderer.invoke('guides:pauseCapture'),
    resumeCapture: () => ipcRenderer.invoke('guides:resumeCapture'),
    addManualStep: () => ipcRenderer.invoke('guides:addManualStep'),
    stopCapture: () => ipcRenderer.invoke('guides:stopCapture'),
    getCaptureState: () => ipcRenderer.invoke('guides:getCaptureState'),
    onCaptureStateChanged: (listener: (state: GuideCaptureState) => void) => {
      const wrapped = (_event: Electron.IpcRendererEvent, state: GuideCaptureState) => {
        listener(state);
      };
      ipcRenderer.on('guides:captureState', wrapped);
      return () => {
        ipcRenderer.removeListener('guides:captureState', wrapped);
      };
    },
    list: (search?: string) => ipcRenderer.invoke('guides:list', search),
    get: (id: string) => ipcRenderer.invoke('guides:get', id),
    createBlank: (title?: string) => ipcRenderer.invoke('guides:createBlank', title),
    save: (doc: GuideDocument) => ipcRenderer.invoke('guides:save', doc),
    delete: (id: string) => ipcRenderer.invoke('guides:delete', id),
    reveal: (id: string) => ipcRenderer.invoke('guides:reveal', id),
    export: (id: string, format: GuideExportFormat) =>
      ipcRenderer.invoke('guides:export', id, format),
    share: (id: string, storageTier?: 'free' | 'paid') =>
      ipcRenderer.invoke('guides:share', id, storageTier),
    unpublish: (id: string) => ipcRenderer.invoke('guides:unpublish', id),
    polish: (id: string) => ipcRenderer.invoke('guides:polish', id),
  },

  toMediaUrl: (filePath: string) => `yarn-media://local?path=${encodeURIComponent(filePath)}`,
};

contextBridge.exposeInMainWorld('yarn', desktopApi);
