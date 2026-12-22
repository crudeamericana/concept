import { desktopCapturer, session } from 'electron';
import type { CaptureSource } from '@yarn/shared';

interface ActiveCaptureSelection {
  sourceId: string | null;
  includeSystemAudio: boolean;
}

const selection: ActiveCaptureSelection = {
  sourceId: null,
  includeSystemAudio: true,
};

/**
 * Spike A: Enumerates full displays and application windows via Electron desktopCapturer.
 */
export async function listCaptureSources(): Promise<CaptureSource[]> {
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'],
    thumbnailSize: { width: 320, height: 180 },
    fetchWindowIcons: false,
  });

  return sources.map((src) => ({
    id: src.id,
    name: src.name,
    kind: src.id.startsWith('screen:') ? 'screen' : 'window',
    thumbnailDataUrl: src.thumbnail.toDataURL(),
    displayId: src.display_id || undefined,
  }));
}

export function setActiveCaptureSelection(sourceId: string, includeSystemAudio: boolean): void {
  selection.sourceId = sourceId;
  selection.includeSystemAudio = includeSystemAudio;
}

/**
 * Wires Electron's setDisplayMediaRequestHandler so getDisplayMedia()
 * receives the chosen display/window plus Windows WASAPI loopback audio
 * when requested (Electron's 'loopback' audio string is Windows-only).
 */
export function registerDisplayMediaHandler(): void {
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 0, height: 0 },
        fetchWindowIcons: false,
      });

      const chosen = selection.sourceId
        ? sources.find((s) => s.id === selection.sourceId)
        : sources[0];

      if (!chosen) {
        callback({});
        return;
      }

      const useLoopback =
        process.platform === 'win32' &&
        request.audioRequested &&
        selection.includeSystemAudio;

      if (useLoopback) {
        callback({ video: chosen, audio: 'loopback' });
      } else {
        callback({ video: chosen });
      }
    } catch {
      callback({});
    }
  });
}
