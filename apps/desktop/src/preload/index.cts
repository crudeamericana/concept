import { contextBridge, ipcRenderer } from 'electron';
import type { CameraBubbleState, DesktopApi, StorageTier } from '@freeloom/shared';

const desktopApi: DesktopApi = {
  platform: process.platform,
  listCaptureSources: () => ipcRenderer.invoke('capture:listSources'),
  selectCaptureSource: (sourceId: string, includeSystemAudio: boolean) =>
    ipcRenderer.invoke('capture:selectSource', sourceId, includeSystemAudio),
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
  probeFfmpeg: () => ipcRenderer.invoke('ffmpeg:probe'),
  saveRecordingChunk: (sessionId: string, chunkIndex: number, data: Uint8Array) =>
    ipcRenderer.invoke('recording:saveChunk', sessionId, chunkIndex, data),
  finalizeAndExportSpike: (sessionId: string, storageTier: StorageTier) =>
    ipcRenderer.invoke('recording:finalizeAndExportSpike', sessionId, storageTier),
};

contextBridge.exposeInMainWorld('freeloom', desktopApi);
