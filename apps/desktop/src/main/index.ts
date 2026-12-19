import { mkdir, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app, ipcMain } from 'electron';
import type { CameraBubbleState, StorageTier } from '@freeloom/shared';
import { listCaptureSources, registerDisplayMediaHandler, setActiveCaptureSelection } from './capture.js';
import { exportFaststartMp4, probeFfmpeg } from './ffmpeg.js';
import { DesktopWindowManager, resolvePreloadPath } from './windows.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function getSessionRawFile(sessionId: string): { dir: string; rawPath: string } {
  const safeId = sessionId.replace(/[^A-Za-z0-9_-]/g, '');
  if (!safeId) throw new Error('Invalid sessionId');
  const dir = path.join(app.getPath('userData'), 'recordings', safeId, 'raw');
  return { dir, rawPath: path.join(dir, 'capture.webm') };
}

async function bootstrap(): Promise<void> {
  await app.whenReady();

  registerDisplayMediaHandler();

  const devServerUrl = process.env.VITE_DEV_SERVER_URL ?? null;
  const rendererDistHtml = path.join(__dirname, '../../dist/index.html');
  const preloadPath = resolvePreloadPath(__dirname);
  const resourcesRoot = app.isPackaged ? process.resourcesPath : path.join(__dirname, '../../resources');

  const windowManager = new DesktopWindowManager(preloadPath, devServerUrl, rendererDistHtml);
  windowManager.createMainWindow();

  ipcMain.handle('capture:listSources', () => listCaptureSources());
  ipcMain.handle(
    'capture:selectSource',
    (_evt, sourceId: string, includeSystemAudio: boolean) => {
      setActiveCaptureSelection(sourceId, includeSystemAudio);
    }
  );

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

  ipcMain.handle('ffmpeg:probe', () => probeFfmpeg(resourcesRoot));

  ipcMain.handle(
    'recording:saveChunk',
    async (_evt, sessionId: string, _chunkIndex: number, data: Uint8Array) => {
      const { dir, rawPath } = getSessionRawFile(sessionId);
      await mkdir(dir, { recursive: true });
      await appendFile(rawPath, Buffer.from(data));
      return rawPath;
    }
  );

  ipcMain.handle(
    'recording:finalizeAndExportSpike',
    async (_evt, sessionId: string, storageTier: StorageTier) => {
      const { dir, rawPath } = getSessionRawFile(sessionId);
      const outputPath = path.join(path.dirname(dir), 'export.mp4');
      return exportFaststartMp4({ inputPath: rawPath, outputPath, storageTier }, resourcesRoot);
    }
  );

  app.on('activate', () => {
    windowManager.createMainWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}

void bootstrap();
