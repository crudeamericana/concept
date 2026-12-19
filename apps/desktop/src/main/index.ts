import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, clipboard, ipcMain, net, protocol, safeStorage, shell } from 'electron';
import type {
  AiModelDownloadProgress,
  ByoConfigInput,
  CameraBubbleState,
  CaptureRegion,
  DesktopSettings,
  FinalizeRecordingInput,
  HudAction,
  ProjectEdl,
  RecorderHudState,
  ShareProgressEvent,
  StorageTier,
  UserAccountInfo,
} from '@freeloom/shared';
import { AiModelManager } from './aiModelManager.js';
import {
  probeAiRuntimes,
  readTranscript,
  suggestAutoTitleLocal,
  transcribeWithWhisperCpp,
} from './aiRunner.js';
import { ByoS3Client } from './byoClient.js';
import { listCaptureSources, registerDisplayMediaHandler, setActiveCaptureSelection } from './capture.js';
import { DeviceAuthStore } from './deviceAuth.js';
import {
  exportEdlToFaststartMp4,
  extractWaveformPeaks,
  readProjectEdl,
  writeProjectEdl,
} from './edlExport.js';
import { exportFaststartMp4, probeFfmpeg } from './ffmpeg.js';
import { LibraryDatabase } from './libraryDb.js';
import {
  getMediaPermissionsStatus,
  openPermissionSettings,
  requestMediaPermission,
  type MediaPermissionKind,
} from './permissions.js';
import { RecordingManager } from './recordingManager.js';
import { ShareManager, generateQrSvg } from './shareManager.js';
import { checkForAppUpdate } from './updater.js';
import { DesktopWindowManager, resolvePreloadPath } from './windows.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Register custom media scheme for safe local playback with HTTP Range scrubbing
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'freeloom-media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      bypassCSP: false,
    },
  },
]);

function isPathInsideRoot(targetPath: string, rootDir: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`);
}

async function bootstrap(): Promise<void> {
  await app.whenReady();

  registerDisplayMediaHandler();

  const userDataDir = app.getPath('userData');
  const recordingsRoot = path.join(userDataDir, 'recordings');
  const resourcesRoot = app.isPackaged ? process.resourcesPath : path.join(__dirname, '../../resources');

  const libraryDb = new LibraryDatabase(path.join(userDataDir, 'library.sqlite'));
  const deviceAuth = new DeviceAuthStore(userDataDir, safeStorage);
  const aiModelManager = new AiModelManager(path.join(userDataDir, 'models'), libraryDb);
  const recordingManager = new RecordingManager(recordingsRoot, libraryDb, resourcesRoot);
  const shareManager = new ShareManager(libraryDb, deviceAuth, resourcesRoot, fetch, aiModelManager);

  // Serve local recordings & thumbnails strictly scoped inside recordingsRoot
  protocol.handle('freeloom-media', (request) => {
    try {
      const parsed = new URL(request.url);
      const rawPath = parsed.searchParams.get('path');
      if (!rawPath || !isPathInsideRoot(rawPath, recordingsRoot)) {
        return new Response('Forbidden', { status: 403 });
      }
      return net.fetch(pathToFileURL(path.resolve(rawPath)).toString(), {
        headers: request.headers,
      });
    } catch {
      return new Response('Bad Request', { status: 400 });
    }
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL ?? null;
  const rendererDistHtml = path.join(__dirname, '../../dist/index.html');
  const preloadPath = resolvePreloadPath(__dirname);

  const windowManager = new DesktopWindowManager(preloadPath, devServerUrl, rendererDistHtml);
  const mainWin = windowManager.createMainWindow();

  // Capture & region selector
  ipcMain.handle('capture:listSources', () => listCaptureSources());
  ipcMain.handle(
    'capture:selectSource',
    (_evt, sourceId: string, includeSystemAudio: boolean) => {
      setActiveCaptureSelection(sourceId, includeSystemAudio);
    }
  );
  ipcMain.handle('region:open', (_evt, displayId?: string) =>
    windowManager.openRegionSelector(displayId)
  );
  ipcMain.handle('region:submit', (_evt, region: CaptureRegion | null) => {
    windowManager.submitRegionSelection(region);
  });

  // Camera bubble & floating HUD
  ipcMain.handle('bubble:setVisible', (_evt, visible: boolean) =>
    windowManager.updateBubbleState({ visible })
  );
  ipcMain.handle('bubble:update', (_evt, patch: Partial<CameraBubbleState>) =>
    windowManager.updateBubbleState(patch)
  );
  ipcMain.handle('bubble:getState', () => windowManager.getBubbleState());
  ipcMain.handle('hud:setVisible', (_evt, visible: boolean) => {
    windowManager.setHudVisible(visible);
  });
  ipcMain.handle('hud:updateState', (_evt, state: RecorderHudState) => {
    windowManager.updateHudState(state);
  });
  ipcMain.handle('hud:getState', () => windowManager.getHudState());
  ipcMain.handle('hud:action', (_evt, action: HudAction) => {
    windowManager.dispatchHudAction(action);
  });

  // FFmpeg & crash-safe segmented recording
  ipcMain.handle('ffmpeg:probe', () => probeFfmpeg(resourcesRoot));
  ipcMain.handle(
    'recording:saveChunk',
    (_evt, sessionId: string, _chunkIndex: number, data: Uint8Array) =>
      recordingManager.appendSegmentChunk(sessionId, 0, data, 'webm')
  );
  ipcMain.handle(
    'recording:appendSegmentChunk',
    (_evt, sessionId: string, segmentIndex: number, data: Uint8Array) =>
      recordingManager.appendSegmentChunk(sessionId, segmentIndex, data, 'webm')
  );
  ipcMain.handle('recording:finalize', (_evt, input: FinalizeRecordingInput) =>
    recordingManager.finalizeRecording(input)
  );
  ipcMain.handle('recording:discardSession', (_evt, sessionId: string) =>
    recordingManager.discardSession(sessionId)
  );
  ipcMain.handle(
    'recording:finalizeAndExportSpike',
    async (_evt, sessionId: string, storageTier: StorageTier) => {
      const { rawDir, sessionDir } = recordingManager.getSessionPaths(sessionId);
      const rawPath = path.join(rawDir, 'segment-000.webm');
      const outputPath = path.join(sessionDir, 'export.mp4');
      return exportFaststartMp4({ inputPath: rawPath, outputPath, storageTier }, resourcesRoot);
    }
  );

  // Crash recovery
  ipcMain.handle('recovery:list', () => recordingManager.listRecoverableSessions());
  ipcMain.handle('recovery:recover', (_evt, sessionId: string) =>
    recordingManager.recoverSession(sessionId)
  );
  ipcMain.handle('recovery:discard', (_evt, sessionId: string) =>
    recordingManager.discardSession(sessionId)
  );

  // Local Library & Instant Sharing
  ipcMain.handle('library:list', (_evt, search?: string) => libraryDb.listRecordings(search));
  ipcMain.handle('library:rename', (_evt, id: string, title: string) =>
    libraryDb.renameRecording(id, title)
  );
  ipcMain.handle('library:delete', (_evt, id: string) => recordingManager.deleteRecording(id));
  ipcMain.handle('library:reveal', (_evt, id: string) => {
    const rec = libraryDb.getRecordingById(id);
    if (rec) {
      shell.showItemInFolder(rec.mediaPath);
    }
  });

  // Local non-destructive Editor (project.json EDL, waveform peaks, edited MP4 export)
  ipcMain.handle('editor:getEdl', async (_evt, recordingId: string) => {
    const rec = libraryDb.getRecordingById(recordingId);
    if (!rec) throw new Error(`Recording ${recordingId} not found`);
    return readProjectEdl(rec.localDir, rec.durationMs);
  });
  ipcMain.handle('editor:saveEdl', async (_evt, recordingId: string, edl: ProjectEdl) => {
    const rec = libraryDb.getRecordingById(recordingId);
    if (!rec) return null;
    const hash = await writeProjectEdl(rec.localDir, edl);
    return libraryDb.updateEdlHash(recordingId, hash);
  });
  ipcMain.handle('editor:waveform', async (_evt, recordingId: string, bucketCount?: number) => {
    const rec = libraryDb.getRecordingById(recordingId);
    if (!rec) return [];
    return extractWaveformPeaks(rec.mediaPath, bucketCount ?? 120, resourcesRoot);
  });
  ipcMain.handle(
    'editor:export',
    async (_evt, recordingId: string, storageTier: StorageTier) => {
      const rec = libraryDb.getRecordingById(recordingId);
      if (!rec) throw new Error(`Recording ${recordingId} not found`);
      const edl = await readProjectEdl(rec.localDir, rec.durationMs);
      const outputPath = path.join(rec.localDir, 'export.mp4');
      const rnnoiseModelPath = aiModelManager.getFirstInstalledByKind('denoise')?.localPath ?? null;
      return exportEdlToFaststartMp4({
        inputPath: rec.mediaPath,
        outputPath,
        edl,
        storageTier,
        fps: rec.fps,
        resourcesRoot,
        rnnoiseModelPath,
      });
    }
  );

  // On-Device AI Pack (100% local open models)
  ipcMain.handle('ai:listModels', () => aiModelManager.listModels());
  ipcMain.handle('ai:probeRuntimes', () => probeAiRuntimes(resourcesRoot));
  ipcMain.handle('ai:downloadModel', (_evt, modelId: string) =>
    aiModelManager.downloadModel(modelId, (progress: AiModelDownloadProgress) => {
      if (!mainWin.isDestroyed()) {
        mainWin.webContents.send('ai:modelProgress', progress);
      }
    })
  );
  ipcMain.handle('ai:cancelDownload', (_evt, modelId: string) => {
    aiModelManager.cancelDownload(modelId);
  });
  ipcMain.handle('ai:uninstallModel', (_evt, modelId: string) =>
    aiModelManager.uninstallModel(modelId)
  );
  ipcMain.handle('ai:getTranscript', async (_evt, recordingId: string) => {
    const rec = libraryDb.getRecordingById(recordingId);
    if (!rec) return null;
    return readTranscript(rec.localDir);
  });
  ipcMain.handle('ai:transcribe', async (_evt, recordingId: string, modelId?: string) => {
    const rec = libraryDb.getRecordingById(recordingId);
    if (!rec) throw new Error(`Recording ${recordingId} not found`);

    const installed = modelId
      ? libraryDb.getInstalledAiModel(modelId)
      : aiModelManager.getFirstInstalledByKind('stt');
    if (!installed) {
      throw new Error(
        'No local Whisper model installed. Open the AI Models tab to download Whisper Base (English) or Whisper Small.'
      );
    }

    const transcript = await transcribeWithWhisperCpp({
      mediaPath: rec.mediaPath,
      localDir: rec.localDir,
      modelId: installed.modelId,
      modelPath: installed.localPath,
      resourcesRoot,
    });
    libraryDb.setHasTranscript(rec.id, transcript.words.length > 0);
    return transcript;
  });
  ipcMain.handle('ai:suggestTitle', async (_evt, recordingId: string) => {
    const rec = libraryDb.getRecordingById(recordingId);
    if (!rec) throw new Error(`Recording ${recordingId} not found`);
    const transcript = await readTranscript(rec.localDir);
    if (!transcript || transcript.words.length === 0) {
      throw new Error('Generate a local transcript first before auto-titling.');
    }
    const llamaModelPath = aiModelManager.getFirstInstalledByKind('title')?.localPath ?? null;
    return suggestAutoTitleLocal({ transcript, llamaModelPath, resourcesRoot });
  });

  ipcMain.handle(
    'share:recording',
    async (_evt, recordingId: string, storageTier: StorageTier) => {
      const result = await shareManager.shareRecording(
        recordingId,
        storageTier,
        (progress: ShareProgressEvent) => {
          if (!mainWin.isDestroyed()) {
            mainWin.webContents.send('share:progress', progress);
          }
          if (progress.stage === 'uploading_thumbnail' && progress.shareUrl) {
            // Instant clipboard copy as soon as the hash link is minted
            clipboard.writeText(progress.shareUrl);
          }
        }
      );
      clipboard.writeText(result.shareUrl);
      return result;
    }
  );
  ipcMain.handle('share:unpublish', (_evt, recordingId: string) =>
    shareManager.unpublishRecording(recordingId)
  );
  ipcMain.handle('share:qr', (_evt, url: string) => generateQrSvg(url));

  ipcMain.handle('system:copy', (_evt, text: string) => {
    clipboard.writeText(text);
  });
  ipcMain.handle('system:openExternal', async (_evt, url: string) => {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      await shell.openExternal(parsed.toString());
    }
  });
  ipcMain.handle('settings:get', () => deviceAuth.getSettings());
  ipcMain.handle('settings:update', (_evt, patch: Partial<DesktopSettings>) =>
    deviceAuth.updateSettings(patch)
  );

  // BYO Storage (credentials stored strictly in OS Keychain)
  ipcMain.handle('byo:get', () => deviceAuth.getByoPublicConfig());
  ipcMain.handle('byo:save', (_evt, input: ByoConfigInput) => deviceAuth.saveByoCredentials(input));
  ipcMain.handle('byo:clear', () => deviceAuth.clearByoCredentials());
  ipcMain.handle('byo:test', async (_evt, input?: ByoConfigInput) => {
    const config = input ?? (await deviceAuth.getByoCredentials());
    if (!config) {
      return {
        ok: false,
        canWrite: false,
        publicHeadOk: false,
        range206Ok: false,
        corsOk: false,
        cleanedUp: false,
        message: 'Fill in or save your BYO bucket credentials before testing.',
      };
    }
    return new ByoS3Client(config).testConnection();
  });

  // Optional Account & $10/mo Paid Hosting
  ipcMain.handle('account:requestMagicLink', async (_evt, email: string) => {
    const { apiBaseUrl } = await deviceAuth.getSettings();
    const res = await fetch(`${apiBaseUrl}/api/v1/auth/magic-link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email }),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => res.statusText);
      throw new Error(`Magic link request failed (${res.status}): ${msg}`);
    }
    return (await res.json()) as { ok: boolean; devToken?: string };
  });

  ipcMain.handle('account:verifyMagicLink', async (_evt, token: string) => {
    const { apiBaseUrl } = await deviceAuth.getSettings();
    const res = await fetch(`${apiBaseUrl}/api/v1/auth/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => res.statusText);
      throw new Error(`Verification failed (${res.status}): ${msg}`);
    }
    const data = (await res.json()) as { sessionToken: string; user: UserAccountInfo };
    await deviceAuth.saveSessionToken(data.sessionToken);
    return data.user;
  });

  ipcMain.handle('account:getInfo', async () => {
    const [token, { apiBaseUrl }] = await Promise.all([
      deviceAuth.getSessionToken(),
      deviceAuth.getSettings(),
    ]);
    if (!token) return null;
    try {
      const res = await fetch(`${apiBaseUrl}/api/v1/auth/me`, {
        headers: { authorization: `Bearer ${token}` },
      });
      if (!res.ok) return null;
      return (await res.json()) as UserAccountInfo;
    } catch {
      return null;
    }
  });

  ipcMain.handle('account:signOut', () => deviceAuth.clearSessionToken());

  ipcMain.handle('billing:checkout', async () => {
    const [token, { apiBaseUrl }] = await Promise.all([
      deviceAuth.getSessionToken(),
      deviceAuth.getSettings(),
    ]);
    if (!token) throw new Error('Sign in first to start Paid Hosting ($10/mo).');
    const res = await fetch(`${apiBaseUrl}/api/v1/billing/checkout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => res.statusText);
      throw new Error(`Checkout failed (${res.status}): ${msg}`);
    }
    const data = (await res.json()) as { checkoutUrl: string };
    const parsed = new URL(data.checkoutUrl);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      await shell.openExternal(parsed.toString());
    }
    return data;
  });

  ipcMain.handle('billing:portal', async () => {
    const [token, { apiBaseUrl }] = await Promise.all([
      deviceAuth.getSessionToken(),
      deviceAuth.getSettings(),
    ]);
    if (!token) throw new Error('Sign in first to open Billing Portal.');
    const res = await fetch(`${apiBaseUrl}/api/v1/billing/portal`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      const msg = await res.text().catch(() => res.statusText);
      throw new Error(`Billing portal failed (${res.status}): ${msg}`);
    }
    const data = (await res.json()) as { portalUrl: string };
    const parsed = new URL(data.portalUrl);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      await shell.openExternal(parsed.toString());
    }
    return data;
  });

  // OS Permissions Onboarding & Auto-Update Check
  ipcMain.handle('permissions:status', () => getMediaPermissionsStatus());
  ipcMain.handle('permissions:request', (_evt, kind: 'camera' | 'microphone') =>
    requestMediaPermission(kind)
  );
  ipcMain.handle('permissions:openSettings', (_evt, kind: MediaPermissionKind) =>
    openPermissionSettings(kind)
  );
  ipcMain.handle('app:checkUpdates', () => checkForAppUpdate(app.getVersion()));

  app.on('activate', () => {
    windowManager.createMainWindow();
  });

  app.on('before-quit', () => {
    libraryDb.close();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}

void bootstrap();
