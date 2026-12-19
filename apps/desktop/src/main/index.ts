import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, ipcMain, net, protocol, shell } from 'electron';
import type {
  CameraBubbleState,
  CaptureRegion,
  FinalizeRecordingInput,
  HudAction,
  RecorderHudState,
  StorageTier,
} from '@freeloom/shared';
import { listCaptureSources, registerDisplayMediaHandler, setActiveCaptureSelection } from './capture.js';
import { exportFaststartMp4, probeFfmpeg } from './ffmpeg.js';
import { LibraryDatabase } from './libraryDb.js';
import { RecordingManager } from './recordingManager.js';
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
  const recordingManager = new RecordingManager(recordingsRoot, libraryDb, resourcesRoot);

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
  windowManager.createMainWindow();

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

  // Local Library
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
