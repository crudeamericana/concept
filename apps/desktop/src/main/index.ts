import { createReadStream, existsSync } from 'node:fs';
import { mkdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { writeFile } from 'node:fs/promises';
import { app, BrowserWindow, clipboard, ipcMain, protocol, safeStorage, shell } from 'electron';
import {
  ByoConfigInputSchema,
  type AiModelDownloadProgress,
  type ByoConfigInput,
  type CameraBubbleState,
  type CaptureRegion,
  type DesktopSettings,
  type FinalizeRecordingInput,
  type GuideDocument,
  type GuideExportFormat,
  type GuideStartOptions,
  type HudAction,
  type ProjectEdl,
  type RecorderHudState,
  type ShareProgressEvent,
  type StorageTier,
  type UserAccountInfo,
} from '@yarn/shared';
import { AiModelManager } from './aiModelManager.js';
import { exportGuideDocument } from './guideExport.js';
import { GuideHelperClient } from './guideHelper.js';
import { GuideManager } from './guideManager.js';
import { GuideShareManager } from './guideShareManager.js';
import {
  polishGuideLocal,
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
    scheme: 'yarn-media',
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      bypassCSP: false,
    },
  },
]);

const ALLOWED_MEDIA_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

async function extractJsonError(res: Response): Promise<string> {
  const raw = await res.text().catch(() => res.statusText);
  try {
    const parsed = JSON.parse(raw) as { error?: string; message?: string };
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
  } catch {
    // Plain text response
  }
  return raw.trim() || res.statusText;
}

async function resolveSafeMediaPath(
  rawPath: string,
  allowedRoots: string[]
): Promise<string | null> {
  let realTarget: string;
  try {
    realTarget = await realpath(rawPath);
  } catch {
    return null;
  }

  for (const root of allowedRoots) {
    await mkdir(root, { recursive: true });
    const realRoot = await realpath(root);
    const rel = path.relative(realRoot, realTarget);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return realTarget;
    }
  }
  return null;
}

function parseSingleByteRange(
  rangeHeader: string,
  totalSize: number
): { start: number; end: number } | 'unsatisfiable' | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return null;
  const startRaw = match[1] ?? '';
  const endRaw = match[2] ?? '';
  if (!startRaw && !endRaw) return 'unsatisfiable';

  let start: number;
  let end: number;
  if (!startRaw) {
    const suffixLen = Number(endRaw);
    if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) return 'unsatisfiable';
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number(startRaw);
    end = endRaw ? Number(endRaw) : totalSize - 1;
  }

  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    start >= totalSize ||
    end < start
  ) {
    return 'unsatisfiable';
  }
  return { start, end: Math.min(end, totalSize - 1) };
}

async function handleYarnMediaRequest(
  request: Request,
  allowedRoots: string[]
): Promise<Response> {
  try {
    const method = request.method.toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    const parsed = new URL(request.url);
    const rawPath = parsed.searchParams.get('path');
    if (!rawPath) {
      return new Response('Forbidden', { status: 403 });
    }

    const ext = path.extname(rawPath).toLowerCase();
    const contentType = ALLOWED_MEDIA_MIME[ext];
    if (!contentType) {
      return new Response('Forbidden', { status: 403 });
    }

    const realTarget = await resolveSafeMediaPath(rawPath, allowedRoots);
    if (!realTarget) {
      // Distinguish nonexistent file inside an allowed root (404) from traversal attempt (403)
      const resolvedTarget = path.resolve(rawPath);
      const insideAnyRoot = allowedRoots.some((root) => {
        const rel = path.relative(path.resolve(root), resolvedTarget);
        return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
      });
      if (insideAnyRoot && !existsSync(resolvedTarget)) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response('Forbidden', { status: 403 });
    }

    const info = await stat(realTarget);
    if (!info.isFile()) {
      return new Response('Not Found', { status: 404 });
    }

    const baseHeaders: Record<string, string> = {
      'content-type': contentType,
      'accept-ranges': 'bytes',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    };

    const rangeHeader = request.headers.get('range');
    if (rangeHeader && info.size > 0) {
      const range = parseSingleByteRange(rangeHeader, info.size);
      if (range === 'unsatisfiable') {
        return new Response('Range Not Satisfiable', {
          status: 416,
          headers: { ...baseHeaders, 'content-range': `bytes */${info.size}` },
        });
      }
      if (range) {
        const chunkLen = range.end - range.start + 1;
        const headers = {
          ...baseHeaders,
          'content-range': `bytes ${range.start}-${range.end}/${info.size}`,
          'content-length': String(chunkLen),
        };
        if (method === 'HEAD') {
          return new Response(null, { status: 206, headers });
        }
        const stream = Readable.toWeb(
          createReadStream(realTarget, { start: range.start, end: range.end })
        ) as unknown as ReadableStream;
        return new Response(stream, { status: 206, headers });
      }
    }

    const headers = { ...baseHeaders, 'content-length': String(info.size) };
    if (method === 'HEAD') {
      return new Response(null, { status: 200, headers });
    }
    const stream = Readable.toWeb(createReadStream(realTarget)) as unknown as ReadableStream;
    return new Response(stream, { status: 200, headers });
  } catch {
    return new Response('Bad Request', { status: 400 });
  }
}

async function bootstrap(): Promise<void> {
  const gotLock = app.requestSingleInstanceLock();
  if (!gotLock) {
    app.quit();
    return;
  }

  await app.whenReady();

  registerDisplayMediaHandler();

  const userDataDir = app.getPath('userData');
  const recordingsRoot = path.join(userDataDir, 'recordings');
  const guidesRoot = path.join(userDataDir, 'guides');
  const resourcesRoot = app.isPackaged ? process.resourcesPath : path.join(__dirname, '../../resources');

  const libraryDb = new LibraryDatabase(path.join(userDataDir, 'library.sqlite'));
  const deviceAuth = new DeviceAuthStore(userDataDir, safeStorage);
  const aiModelManager = new AiModelManager(path.join(userDataDir, 'models'), libraryDb);
  const recordingManager = new RecordingManager(recordingsRoot, libraryDb, resourcesRoot);
  const shareManager = new ShareManager(libraryDb, deviceAuth, resourcesRoot, fetch, aiModelManager);

  const guideHelper = new GuideHelperClient({ resourcesRoot });
  const guideManager = new GuideManager({
    guidesRoot,
    libraryDb,
    helper: guideHelper,
    onStateChanged: (state) => {
      const mainWin = windowManager.getMainWindow();
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send('guides:captureState', state);
      }
    },
  });
  const guideShareManager = new GuideShareManager(
    libraryDb,
    guideManager,
    deviceAuth,
    resourcesRoot
  );

  // Serve local recordings, thumbnails, and guide screenshots strictly scoped inside allowed roots
  protocol.handle('yarn-media', (request) =>
    handleYarnMediaRequest(request, [recordingsRoot, guidesRoot])
  );

  const devServerUrl = !app.isPackaged ? (process.env.VITE_DEV_SERVER_URL ?? null) : null;
  const rendererDistHtml = path.join(__dirname, '../../dist/index.html');
  const preloadPath = resolvePreloadPath(__dirname);

  const windowManager = new DesktopWindowManager(preloadPath, devServerUrl, rendererDistHtml);
  windowManager.createMainWindow();

  app.on('render-process-gone', () => {
    recordingManager.clearActiveSessions();
  });

  app.on('second-instance', () => {
    windowManager.createMainWindow();
  });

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
  ipcMain.handle('library:rename', (_evt, id: string, title: string) => {
    if (typeof title !== 'string') return libraryDb.getRecordingById(id);
    return libraryDb.renameRecording(id, title.slice(0, 160));
  });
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
  ipcMain.handle('ai:downloadModel', (evt, modelId: string) =>
    aiModelManager.downloadModel(modelId, (progress: AiModelDownloadProgress) => {
      const win = windowManager.getMainWindow();
      if (win) {
        win.webContents.send('ai:modelProgress', progress);
      } else if (!evt.sender.isDestroyed()) {
        evt.sender.send('ai:modelProgress', progress);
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
    if (!installed || installed.kind !== 'stt' || !existsSync(installed.localPath)) {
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
    async (evt, recordingId: string, storageTier: StorageTier) => {
      const result = await shareManager.shareRecording(
        recordingId,
        storageTier,
        (progress: ShareProgressEvent) => {
          const win = windowManager.getMainWindow();
          if (win) {
            win.webContents.send('share:progress', progress);
          } else if (!evt.sender.isDestroyed()) {
            evt.sender.send('share:progress', progress);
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
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        await shell.openExternal(parsed.toString());
      }
    } catch {
      // Ignore malformed URLs safely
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
    let config: ByoConfigInput | null = null;
    if (input) {
      const parsed = ByoConfigInputSchema.safeParse(input);
      if (!parsed.success) {
        return {
          ok: false,
          canWrite: false,
          publicHeadOk: false,
          range206Ok: false,
          corsOk: false,
          cleanedUp: false,
          message: parsed.error.issues[0]?.message ?? 'Invalid BYO bucket configuration.',
        };
      }
      config = parsed.data;
    } else {
      config = await deviceAuth.getByoCredentials();
    }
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
    const apiBase = apiBaseUrl.replace(/\/+$/, '');
    const res = await fetch(`${apiBase}/api/v1/auth/magic-link`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: email.trim() }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const msg = await extractJsonError(res);
      throw new Error(`Magic link request failed (${res.status}): ${msg}`);
    }
    return (await res.json()) as { ok: boolean; devToken?: string };
  });

  ipcMain.handle('account:verifyMagicLink', async (_evt, token: string) => {
    const { apiBaseUrl } = await deviceAuth.getSettings();
    const apiBase = apiBaseUrl.replace(/\/+$/, '');
    const res = await fetch(`${apiBase}/api/v1/auth/verify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: token.trim() }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const msg = await extractJsonError(res);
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
    const apiBase = apiBaseUrl.replace(/\/+$/, '');
    try {
      const res = await fetch(`${apiBase}/api/v1/auth/me`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 401) {
        await deviceAuth.clearSessionToken();
        return null;
      }
      if (!res.ok) return null;
      return (await res.json()) as UserAccountInfo;
    } catch {
      return null;
    }
  });

  ipcMain.handle('account:signOut', async () => {
    const [token, { apiBaseUrl }] = await Promise.all([
      deviceAuth.getSessionToken(),
      deviceAuth.getSettings(),
    ]);
    await deviceAuth.clearSessionToken();
    if (token) {
      const apiBase = apiBaseUrl.replace(/\/+$/, '');
      // Best-effort server-side session revocation
      await fetch(`${apiBase}/api/v1/auth/logout`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5_000),
      }).catch(() => undefined);
    }
  });

  ipcMain.handle('billing:checkout', async () => {
    const [token, { apiBaseUrl }] = await Promise.all([
      deviceAuth.getSessionToken(),
      deviceAuth.getSettings(),
    ]);
    if (!token) throw new Error('Sign in first to start Paid Hosting ($10/mo).');
    const apiBase = apiBaseUrl.replace(/\/+$/, '');
    const res = await fetch(`${apiBase}/api/v1/billing/checkout`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const msg = await extractJsonError(res);
      throw new Error(`Checkout failed (${res.status}): ${msg}`);
    }
    const data = (await res.json()) as { checkoutUrl: string };
    let parsed: URL;
    try {
      parsed = new URL(data.checkoutUrl);
    } catch {
      throw new Error('Server returned an invalid billing URL.');
    }
    if (parsed.protocol !== 'https:') {
      throw new Error('Server returned an invalid billing URL.');
    }
    await shell.openExternal(parsed.toString());
    return data;
  });

  ipcMain.handle('billing:portal', async () => {
    const [token, { apiBaseUrl }] = await Promise.all([
      deviceAuth.getSessionToken(),
      deviceAuth.getSettings(),
    ]);
    if (!token) throw new Error('Sign in first to open Billing Portal.');
    const apiBase = apiBaseUrl.replace(/\/+$/, '');
    const res = await fetch(`${apiBase}/api/v1/billing/portal`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const msg = await extractJsonError(res);
      throw new Error(`Billing portal failed (${res.status}): ${msg}`);
    }
    const data = (await res.json()) as { portalUrl: string };
    let parsed: URL;
    try {
      parsed = new URL(data.portalUrl);
    } catch {
      throw new Error('Server returned an invalid billing URL.');
    }
    if (parsed.protocol !== 'https:') {
      throw new Error('Server returned an invalid billing URL.');
    }
    await shell.openExternal(parsed.toString());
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

  // Guide Mode (local-first step-by-step SOP capture & export)
  ipcMain.handle('guides:getPermissions', () => guideManager.getPermissions());
  ipcMain.handle(
    'guides:openPermissionSettings',
    (_evt, kind: 'screen' | 'accessibility' | 'input') =>
      guideManager.openPermissionSettings(kind)
  );
  ipcMain.handle('guides:startCapture', (_evt, options?: GuideStartOptions) =>
    guideManager.startCapture(options)
  );
  ipcMain.handle('guides:pauseCapture', () => guideManager.pauseCapture());
  ipcMain.handle('guides:resumeCapture', () => guideManager.resumeCapture());
  ipcMain.handle('guides:addManualStep', () => guideManager.addManualStep());
  ipcMain.handle('guides:stopCapture', () => guideManager.stopCapture());
  ipcMain.handle('guides:getCaptureState', () => guideManager.getCaptureState());
  ipcMain.handle('guides:list', (_evt, search?: string) => guideManager.list(search));
  ipcMain.handle('guides:get', (_evt, id: string) => guideManager.get(id));
  ipcMain.handle('guides:createBlank', (_evt, title?: string) => guideManager.createBlank(title));
  ipcMain.handle('guides:save', (_evt, doc: GuideDocument) => guideManager.save(doc));
  ipcMain.handle('guides:delete', (_evt, id: string) => guideManager.delete(id));
  ipcMain.handle('guides:reveal', (_evt, id: string) => {
    const dir = guideManager.getGuideDir(id);
    if (existsSync(dir)) {
      shell.showItemInFolder(path.join(dir, 'guide.json'));
    }
  });
  ipcMain.handle('guides:export', async (_evt, id: string, format: GuideExportFormat) => {
    const guide = await guideManager.get(id);
    if (!guide) throw new Error(`Guide not found: ${id}`);
    const guideDir = guideManager.getGuideDir(id);
    return exportGuideDocument({
      guide,
      guideDir,
      format,
      resourcesRoot,
      renderPdfFromHtml: async (html, outputPath) => {
        const win = new BrowserWindow({
          show: false,
          webPreferences: {
            sandbox: true,
            javascript: false,
            nodeIntegration: false,
            contextIsolation: true,
          },
        });
        try {
          await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
          const pdfBytes = await win.webContents.printToPDF({
            printBackground: true,
            pageSize: 'Letter',
          });
          await writeFile(outputPath, pdfBytes);
        } finally {
          if (!win.isDestroyed()) win.destroy();
        }
      },
    });
  });
  ipcMain.handle('guides:share', (_evt, id: string, storageTier?: 'free' | 'paid') =>
    guideShareManager.shareGuide(id, storageTier)
  );
  ipcMain.handle('guides:unpublish', (_evt, id: string) =>
    guideShareManager.unpublishGuide(id)
  );
  ipcMain.handle('guides:polish', async (_evt, id: string) => {
    const guide = await guideManager.get(id);
    if (!guide) throw new Error(`Guide not found: ${id}`);
    const llamaModelPath = aiModelManager.getFirstInstalledByKind('title')?.localPath ?? null;
    return polishGuideLocal({ guide, llamaModelPath, resourcesRoot });
  });

  app.on('activate', () => {
    windowManager.createMainWindow();
  });

  app.on('will-quit', () => {
    guideHelper.dispose();
    aiModelManager.abortAllDownloads();
    libraryDb.close();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}

bootstrap().catch((err) => {
  console.error('Fatal Yarn desktop bootstrap error:', err);
  app.quit();
});
