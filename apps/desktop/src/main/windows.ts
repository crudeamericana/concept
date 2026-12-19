import path from 'node:path';
import { BrowserWindow, screen } from 'electron';
import type {
  CameraBubbleState,
  CaptureRegion,
  HudAction,
  RecorderHudState,
} from '@freeloom/shared';

export interface WindowRegistry {
  main: BrowserWindow | null;
  bubble: BrowserWindow | null;
  hud: BrowserWindow | null;
  region: BrowserWindow | null;
}

const DEFAULT_BUBBLE_STATE: CameraBubbleState = {
  visible: false,
  normX: 0.88,
  normY: 0.82,
  normSize: 0.22,
  mirrored: true,
};

const DEFAULT_HUD_STATE: RecorderHudState = {
  phase: 'idle',
  elapsedMs: 0,
  countdownRemaining: 0,
  segmentCount: 0,
  muted: false,
};

export class DesktopWindowManager {
  private readonly windows: WindowRegistry = {
    main: null,
    bubble: null,
    hud: null,
    region: null,
  };
  private bubbleState: CameraBubbleState = { ...DEFAULT_BUBBLE_STATE };
  private hudState: RecorderHudState = { ...DEFAULT_HUD_STATE };
  private pendingRegionResolve: ((region: CaptureRegion | null) => void) | null = null;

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
      width: 1140,
      height: 780,
      minWidth: 880,
      minHeight: 620,
      title: 'Free Loom Desktop',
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
   * Transparent, always-on-top draggable camera bubble isolated from OS screen capture
   * via setContentProtection(true). Position is synced as normalized coordinates to the compositor.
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
   * Interactive floating Recorder HUD (Timer, Pause/Resume, Mute, Restart, Stop, Cancel)
   * isolated via setContentProtection(true).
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
      const width = 420;
      const height = 60;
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
      this.windows.hud.webContents.send('hud:state', this.hudState);
    }
  }

  getHudState(): RecorderHudState {
    return { ...this.hudState };
  }

  updateHudState(state: RecorderHudState): void {
    this.hudState = { ...state };
    for (const win of [this.windows.hud, this.windows.main]) {
      if (win && !win.isDestroyed()) {
        win.webContents.send('hud:state', this.hudState);
      }
    }
  }

  dispatchHudAction(action: HudAction): void {
    if (this.windows.main && !this.windows.main.isDestroyed()) {
      this.windows.main.webContents.send('hud:action', action);
    }
  }

  /**
   * Opens a full-display transparent overlay so the user can drag a custom capture region.
   */
  openRegionSelector(displayId?: string): Promise<CaptureRegion | null> {
    if (this.windows.region && !this.windows.region.isDestroyed()) {
      this.windows.region.close();
    }

    const displays = screen.getAllDisplays();
    const target =
      (displayId ? displays.find((d) => String(d.id) === String(displayId)) : undefined) ??
      screen.getPrimaryDisplay();

    return new Promise<CaptureRegion | null>((resolve) => {
      this.pendingRegionResolve = resolve;

      const win = new BrowserWindow({
        x: target.bounds.x,
        y: target.bounds.y,
        width: target.bounds.width,
        height: target.bounds.height,
        frame: false,
        transparent: true,
        alwaysOnTop: true,
        resizable: false,
        movable: false,
        skipTaskbar: true,
        webPreferences: {
          preload: this.preloadPath,
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
        },
      });

      win.setContentProtection(true);
      win.setAlwaysOnTop(true, 'screen-saver');

      win.on('closed', () => {
        this.windows.region = null;
        if (this.pendingRegionResolve) {
          const done = this.pendingRegionResolve;
          this.pendingRegionResolve = null;
          done(null);
        }
      });

      this.loadView(win, 'region');
      this.windows.region = win;
    });
  }

  submitRegionSelection(region: CaptureRegion | null): void {
    const done = this.pendingRegionResolve;
    this.pendingRegionResolve = null;
    if (this.windows.region && !this.windows.region.isDestroyed()) {
      this.windows.region.close();
    }
    done?.(region);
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
    for (const key of ['bubble', 'hud', 'region'] as const) {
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
