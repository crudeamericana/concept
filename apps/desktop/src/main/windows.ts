import path from 'node:path';
import { app, BrowserWindow, screen } from 'electron';
import type {
  CameraBubbleState,
  CaptureRegion,
  HudAction,
  RecorderHudState,
} from '@yarn/shared';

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
  private hudVisible = false;
  private pendingRegionFinish: ((region: CaptureRegion | null) => void) | null = null;

  constructor(
    private readonly preloadPath: string,
    private readonly rendererEntryUrl: string | null,
    private readonly rendererDistHtml: string
  ) {}

  private baseWebPreferences(backgroundThrottling = true): Electron.WebPreferences {
    return {
      preload: this.preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling,
      additionalArguments: [`--yarn-version=${app.getVersion()}`],
    };
  }

  private hardenNavigation(win: BrowserWindow): void {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, targetUrl) => {
      if (this.rendererEntryUrl && targetUrl.startsWith(this.rendererEntryUrl)) {
        return;
      }
      if (!this.rendererEntryUrl && targetUrl.startsWith('file://')) {
        return;
      }
      event.preventDefault();
    });
  }

  private loadView(win: BrowserWindow, hashRoute: string): void {
    if (this.rendererEntryUrl) {
      void win.loadURL(`${this.rendererEntryUrl}#/${hashRoute}`);
    } else {
      void win.loadFile(this.rendererDistHtml, { hash: `/${hashRoute}` });
    }
  }

  getMainWindow(): BrowserWindow | null {
    return this.windows.main && !this.windows.main.isDestroyed() ? this.windows.main : null;
  }

  createMainWindow(): BrowserWindow {
    if (this.windows.main && !this.windows.main.isDestroyed()) {
      if (this.windows.main.isMinimized()) {
        this.windows.main.restore();
      }
      this.windows.main.focus();
      return this.windows.main;
    }

    const win = new BrowserWindow({
      width: 1140,
      height: 780,
      minWidth: 880,
      minHeight: 620,
      title: 'Yarn',
      // Prevent Chromium from throttling canvas compositor & timers when user minimizes Yarn while recording
      webPreferences: this.baseWebPreferences(false),
    });

    this.hardenNavigation(win);
    this.loadView(win, 'main');
    win.on('closed', () => {
      if (this.windows.main === win) {
        this.windows.main = null;
      }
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

    // Use full display bounds consistently with the 'move' handler so normalized coordinates match
    const primary = screen.getPrimaryDisplay().bounds;
    const pxSize = Math.max(96, Math.round(primary.height * this.bubbleState.normSize));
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
      show: false,
      webPreferences: this.baseWebPreferences(false),
    });

    this.hardenNavigation(win);
    win.setContentProtection(true);
    win.setAlwaysOnTop(true, 'floating');
    if (process.platform === 'darwin') {
      win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    }

    win.once('ready-to-show', () => {
      if (!win.isDestroyed() && this.windows.bubble === win && this.bubbleState.visible) {
        win.showInactive();
      }
    });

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
      if (this.windows.bubble === win) {
        this.windows.bubble = null;
      }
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
    this.hudVisible = visible;
    if (!visible) {
      if (this.windows.hud && !this.windows.hud.isDestroyed()) {
        this.windows.hud.hide();
      }
      return;
    }

    if (!this.windows.hud || this.windows.hud.isDestroyed()) {
      const primary = screen.getPrimaryDisplay().workArea;
      const width = 468;
      const height = 64;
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
        show: false,
        webPreferences: this.baseWebPreferences(true),
      });

      this.hardenNavigation(win);
      win.setContentProtection(true);
      win.setAlwaysOnTop(true, 'floating');
      if (process.platform === 'darwin') {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      }
      win.once('ready-to-show', () => {
        if (!win.isDestroyed() && this.windows.hud === win && this.hudVisible) {
          win.showInactive();
          win.webContents.send('hud:state', this.hudState);
        }
      });
      win.on('closed', () => {
        if (this.windows.hud === win) {
          this.windows.hud = null;
        }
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
    if (this.pendingRegionFinish) {
      const prevFinish = this.pendingRegionFinish;
      this.pendingRegionFinish = null;
      prevFinish(null);
    }
    if (this.windows.region && !this.windows.region.isDestroyed()) {
      const prevWin = this.windows.region;
      this.windows.region = null;
      prevWin.close();
    }

    const displays = screen.getAllDisplays();
    const target =
      (displayId ? displays.find((d) => String(d.id) === String(displayId)) : undefined) ??
      screen.getPrimaryDisplay();

    return new Promise<CaptureRegion | null>((resolve) => {
      let settled = false;
      const finish = (region: CaptureRegion | null) => {
        if (settled) return;
        settled = true;
        if (this.pendingRegionFinish === finish) {
          this.pendingRegionFinish = null;
        }
        resolve(region);
      };
      this.pendingRegionFinish = finish;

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
        enableLargerThanScreen: true,
        show: false,
        webPreferences: this.baseWebPreferences(true),
      });

      this.hardenNavigation(win);
      win.setContentProtection(true);
      win.setAlwaysOnTop(true, 'screen-saver');
      if (process.platform === 'darwin') {
        win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      }

      win.once('ready-to-show', () => {
        if (!win.isDestroyed() && this.windows.region === win) {
          win.setBounds(target.bounds);
          win.show();
          win.focus();
        }
      });

      win.on('closed', () => {
        if (this.windows.region === win) {
          this.windows.region = null;
        }
        finish(null);
      });

      this.loadView(win, 'region');
      this.windows.region = win;
    });
  }

  submitRegionSelection(region: CaptureRegion | null): void {
    const finish = this.pendingRegionFinish;
    this.pendingRegionFinish = null;
    if (this.windows.region && !this.windows.region.isDestroyed()) {
      const win = this.windows.region;
      this.windows.region = null;
      win.close();
    }
    finish?.(region);
  }

  getBubbleState(): CameraBubbleState {
    return { ...this.bubbleState };
  }

  updateBubbleState(patch: Partial<CameraBubbleState>): CameraBubbleState {
    const next: CameraBubbleState = { ...this.bubbleState, ...patch };
    if (typeof next.normSize === 'number' && Number.isFinite(next.normSize)) {
      next.normSize = Math.min(0.45, Math.max(0.1, next.normSize));
    }
    if (typeof next.normX === 'number' && Number.isFinite(next.normX)) {
      next.normX = Math.min(1, Math.max(0, next.normX));
    }
    if (typeof next.normY === 'number' && Number.isFinite(next.normY)) {
      next.normY = Math.min(1, Math.max(0, next.normY));
    }
    this.bubbleState = next;

    // Close the bubble window when hidden so webcam LED turns off & exclusive OS camera handle is released
    if (!this.bubbleState.visible) {
      if (this.windows.bubble && !this.windows.bubble.isDestroyed()) {
        const win = this.windows.bubble;
        this.windows.bubble = null;
        win.close();
      }
      this.broadcastBubbleState();
      return this.getBubbleState();
    }

    const alreadyOpen = Boolean(this.windows.bubble && !this.windows.bubble.isDestroyed());
    const win = this.ensureCameraBubbleWindow();

    if (patch.normSize !== undefined && !win.isDestroyed()) {
      const display = screen.getDisplayMatching(win.getBounds()).bounds;
      const pxSize = Math.max(96, Math.round(display.height * this.bubbleState.normSize));
      const x = Math.round(display.x + display.width * this.bubbleState.normX - pxSize / 2);
      const y = Math.round(display.y + display.height * this.bubbleState.normY - pxSize / 2);
      win.setResizable(true);
      win.setBounds({ x, y, width: pxSize, height: pxSize });
      win.setResizable(false);
    }

    if (alreadyOpen && !win.isDestroyed()) {
      win.showInactive();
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
    this.hudVisible = false;
    if (this.pendingRegionFinish) {
      const finish = this.pendingRegionFinish;
      this.pendingRegionFinish = null;
      finish(null);
    }
    for (const key of ['bubble', 'hud', 'region'] as const) {
      const win = this.windows[key];
      this.windows[key] = null;
      if (win && !win.isDestroyed()) {
        win.close();
      }
    }
  }
}

export function resolvePreloadPath(mainDir: string): string {
  return path.join(mainDir, '../preload/index.cjs');
}
