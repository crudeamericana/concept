import { desktopCapturer, session } from 'electron';
import type { CaptureSource } from '@freeloom/shared';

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
 * Spike A: Wires Electron's setDisplayMediaRequestHandler so getDisplayMedia()
 * receives the chosen display/window plus native OS system audio loopback
 * (macOS 13+ ScreenCaptureKit / Windows WASAPI) without virtual audio drivers.
 */
export function registerDisplayMediaHandler(): void {
  session.defaultSession.setDisplayMediaRequestHandler(async (_request, callback) => {
    try {
      const sources = await desktopCapturer.getSources({ types: ['screen', 'window'] });
      const chosen =
        (selection.sourceId ? sources.find((s) => s.id === selection.sourceId) : undefined) ??
        sources[0];

      if (!chosen) {
        callback({});
        return;
      }

      if (selection.includeSystemAudio) {
        callback({ video: chosen, audio: 'loopback' });
      } else {
        callback({ video: chosen });
      }
    } catch {
      callback({});
    }
  });
}
