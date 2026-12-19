import path from 'node:path';
import { BrowserWindow, screen } from 'electron';
import type { CameraBubbleState } from '@freeloom/shared';

export interface WindowRegistry {
  main: BrowserWindow | null;
  bubble: BrowserWindow | null;
  hud: BrowserWindow | null;
}

const DEFAULT_BUBBLE_STATE: CameraBubbleState = {
  visible: false,
  normX: 0.88,
  normY: 0.82,
  normSize: 0.22,
  mirrored: true,
};

export class DesktopWindowManager {
  private readonly windows: WindowRegistry = { main: null, bubble: null, hud: null };
  private bubbleState: CameraBubbleState = { ...DEFAULT_BUBBLE_STATE };

  constructor(
    private readonly preloadPath: string,
    private readonly rendererEntryUrl: string | null,
    private readonly rendererDistHtml: string
  ) {}

  private loadView(win: BrowserWindow, hashRoute: string): void {
    if (this.rendererEntryUrl) {
      void win.loadURL(`${this.rendererEntryUrl}#/${hashRoute}`);
    } else {
      void win.loadFile(this.rendererDistHtml, { hash: `/${hashRoute}` });
    }
  }

  createMainWindow(): BrowserWindow {
    if (this.windows.main && !this.windows.main.isDestroyed()) {
      this.windows.main.focus();
      return this.windows.main;
    }

    const win = new BrowserWindow({
      width: 1080,
      height: 760,
      minWidth: 840,
      minHeight: 600,
      title: 'Free Loom Desktop — Phase 0 Harness',
      webPreferences: {
        preload: this.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });

    this.loadView(win, 'main');
    win.on('closed', () => {
      this.windows.main = null;
      this.destroyOverlayWindows();
    });

    this.windows.main = win;
    return win;
  }

  /**
   * Spike B: Creates a frameless, transparent, always-on-top draggable camera bubble
   * with setContentProtection(true) so OS screen capture never double-records the bubble.
   * Coordinates stay synced to the renderer compositor as normalized (normX, normY, normSize).
   */
  ensureCameraBubbleWindow(): BrowserWindow {
    if (this.windows.bubble && !this.windows.bubble.isDestroyed()) {
      return this.windows.bubble;
    }

    const primary = screen.getPrimaryDisplay().workArea;
    const pxSize = Math.round(primary.height * this.bubbleState.normSize);
    const x = Math.round(primary.x + primary.width * this.bubbleState.normX - pxSize / 2);
    const y = Math.round(primary.y + primary.height * this.bubbleState.normY - pxSize / 2);

    const win = new BrowserWindow({
      width: pxSize,
      height: pxSize,
      x,
      y,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      resizable: false,
      hasShadow: false,
      skipTaskbar: true,
      show: this.bubbleState.visible,
      webPreferences: {
        preload: this.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });

    // Critical Spike B isolation: exclude live preview bubble from OS screen capture
    win.setContentProtection(true);
    win.setAlwaysOnTop(true, 'floating');
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }

    win.on('move', () => {
      if (win.isDestroyed()) return;
      const bounds = win.getBounds();
      const display = screen.getDisplayMatching(bounds).bounds;
      const centerX = bounds.x + bounds.width / 2;
      const centerY = bounds.y + bounds.height / 2;

      this.bubbleState = {
        ...this.bubbleState,
        normX: Math.min(1, Math.max(0, (centerX - display.x) / display.width)),
        normY: Math.min(1, Math.max(0, (centerY - display.y) / display.height)),
      };
      this.broadcastBubbleState();
    });

    win.on('closed', () => {
      this.windows.bubble = null;
    });

    this.loadView(win, 'bubble');
    this.windows.bubble = win;
    return win;
  }

  /**
   * Spike B: Floating Recorder HUD (Pause/Stop/Timer) isolated via setContentProtection(true)
   * so recording controls never appear in the captured video.
   */
  setHudVisible(visible: boolean): void {
    if (!visible) {
      if (this.windows.hud && !this.windows.hud.isDestroyed()) {
        this.windows.hud.hide();
      }
      return;
    }

    if (!this.windows.hud || this.windows.hud.isDestroyed()) {
      const primary = screen.getPrimaryDisplay().workArea;
      const width = 260;
      const height = 56;
      const win = new BrowserWindow({
        width,
        height,
        x: Math.round(primary.x + (primary.width - width) / 2),
        y: primary.y + primary.height - height - 24,
        frame: false,
        transparent: true,
        alwaysOnTop: true,
        resizable: false,
        skipTaskbar: true,
        webPreferences: {
          preload: this.preloadPath,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        },
      });

      win.setContentProtection(true);
      win.setAlwaysOnTop(true, 'floating');
      if (process.platform === 'darwin') {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      }
      win.on('closed', () => {
        this.windows.hud = null;
      });
      this.loadView(win, 'hud');
      this.windows.hud = win;
    } else {
      this.windows.hud.showInactive();
    }
  }

  getBubbleState(): CameraBubbleState {
    return { ...this.bubbleState };
  }

  updateBubbleState(patch: Partial<CameraBubbleState>): CameraBubbleState {
    this.bubbleState = { ...this.bubbleState, ...patch };
    const win = this.ensureCameraBubbleWindow();

    if (patch.normSize !== undefined && !win.isDestroyed()) {
      const display = screen.getDisplayMatching(win.getBounds()).bounds;
      const pxSize = Math.max(96, Math.round(display.height * this.bubbleState.normSize));
      win.setSize(pxSize, pxSize);
    }

    if (patch.visible !== undefined && !win.isDestroyed()) {
      if (patch.visible) win.showInactive();
      else win.hide();
    }

    this.broadcastBubbleState();
    return this.getBubbleState();
  }

  private broadcastBubbleState(): void {
    for (const win of [this.windows.main, this.windows.bubble, this.windows.hud]) {
      if (win && !win.isDestroyed()) {
        win.webContents.send('bubble:changed', this.bubbleState);
      }
    }
  }

  destroyOverlayWindows(): void {
    for (const key of ['bubble', 'hud'] as const) {
      const win = this.windows[key];
      if (win && !win.isDestroyed()) {
        win.close();
      }
      this.windows[key] = null;
    }
  }
}

export function resolvePreloadPath(mainDir: string): string {
  return path.join(mainDir, '../preload/index.cjs');
}
