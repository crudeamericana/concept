import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import type {
  GuidePermissionState,
  GuidePermissionStatus,
  GuideStepKind,
  NormPoint,
  NormRect,
} from '@yarn/shared';

const PERMISSIONS_CHECK_TIMEOUT_MS = 5000;

export interface GuideHelperOcrBlock {
  text: string;
  box: NormRect;
}

export interface GuideHelperCapturedStep {
  sessionId: string;
  seq: number;
  timestampMs: number;
  kind: GuideStepKind;
  appName?: string;
  windowTitle?: string;
  url?: string;
  elementRole?: string;
  elementLabel?: string;
  fieldLabel?: string;
  keyLabel?: string;
  isSecureField?: boolean;
  frame?: NormRect;
  clickPoint?: NormPoint;
  confidence?: number;
  beforeFramePath?: string;
  afterFramePath?: string;
  frameWidth?: number;
  frameHeight?: number;
  frameDiff?: number;
  ocrBlocks?: GuideHelperOcrBlock[];
}

export type GuideHelperEvent =
  | { type: 'ready'; protocolVersion: number; platform: string; ocrAvailable: boolean }
  | {
      type: 'permissions.status';
      screen: GuidePermissionState;
      accessibility: GuidePermissionState;
      inputMonitoring: GuidePermissionState;
      elevatedWarning: boolean;
    }
  | ({ type: 'step.captured' } & GuideHelperCapturedStep)
  | { type: 'step.afterFrame'; sessionId: string; seq: number; afterFramePath: string; frameDiff: number }
  | { type: 'warning'; code: string; message: string }
  | { type: 'stopped'; sessionId: string; totalEvents: number }
  | { type: 'error'; code: string; message: string; fatal?: boolean };

export function resolveNativeGuideHelperPath(resourcesRoot?: string): string | null {
  const override = process.env.YARN_GUIDE_HELPER_PATH?.trim();
  if (override && existsSync(override)) {
    return override;
  }

  if (resourcesRoot) {
    const suffix = process.platform === 'win32' ? '.exe' : '';
    const candidate = path.join(
      resourcesRoot,
      'bin',
      `${process.platform}-${process.arch}`,
      `yarn-guide-helper${suffix}`
    );
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  return null;
}

export interface GuideHelperClientOptions {
  resourcesRoot?: string;
  forceMock?: boolean;
  permissionsTimeoutMs?: number;
  /** Optional screenshot callback used by mock helper during manual steps */
  onMockCaptureFrame?: (sessionId: string, seq: number) => Promise<{
    localPath: string;
    width: number;
    height: number;
  } | null>;
}

/**
 * Manages the JSON-lines stdio protocol with the OS-native Guide Mode helper
 * (macOS Swift / Windows Rust or C#), with a deterministic mock fallback when
 * native binaries are not installed (Linux dev, CI, E2E tests).
 */
export class GuideHelperClient extends EventEmitter {
  private readonly binaryPath: string | null;
  private readonly forceMock: boolean;
  private readonly permissionsTimeoutMs: number;
  private readonly onMockCaptureFrame?: GuideHelperClientOptions['onMockCaptureFrame'];
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: readline.Interface | null = null;
  private activeSessionId: string | null = null;
  private mockSeq = 0;
  private mockStartMs = 0;
  private mockPaused = false;
  private lastPermissions: GuidePermissionStatus;
  private permissionWaiters: Array<{
    resolve: (status: GuidePermissionStatus) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(options: GuideHelperClientOptions = {}) {
    super();
    this.forceMock = Boolean(options.forceMock);
    this.permissionsTimeoutMs = options.permissionsTimeoutMs ?? PERMISSIONS_CHECK_TIMEOUT_MS;
    this.onMockCaptureFrame = options.onMockCaptureFrame;
    this.binaryPath = this.forceMock ? null : resolveNativeGuideHelperPath(options.resourcesRoot);
    this.lastPermissions = this.buildDefaultPermissions();
  }

  private resolvePermissionWaiters(): void {
    const waiters = this.permissionWaiters;
    this.permissionWaiters = [];
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ...this.lastPermissions });
    }
  }

  get mode(): 'native' | 'mock' {
    return this.binaryPath ? 'native' : 'mock';
  }

  private buildDefaultPermissions(): GuidePermissionStatus {
    const isMock = !this.binaryPath;
    return {
      platform: process.platform,
      helperMode: isMock ? 'mock' : 'native',
      screen: isMock ? 'granted' : process.platform === 'darwin' ? 'not-determined' : 'granted',
      accessibility: isMock ? 'granted' : process.platform === 'darwin' ? 'not-determined' : 'granted',
      inputMonitoring: isMock ? 'granted' : process.platform === 'darwin' ? 'not-determined' : 'granted',
      elevatedWarning: false,
      ocrAvailable: !isMock && (process.platform === 'darwin' || process.platform === 'win32'),
      ready: isMock || process.platform !== 'darwin',
    };
  }

  private ensureNativeProcess(): boolean {
    if (!this.binaryPath) return false;
    if (this.child && !this.child.killed) return true;

    const proc = spawn(this.binaryPath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = proc;
    this.rl = readline.createInterface({ input: proc.stdout });

    this.rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const evt = JSON.parse(trimmed) as GuideHelperEvent;
        if (evt.type === 'ready' && typeof evt.ocrAvailable === 'boolean') {
          this.lastPermissions = {
            ...this.lastPermissions,
            ocrAvailable: evt.ocrAvailable,
          };
        }
        if (evt.type === 'permissions.status') {
          this.lastPermissions = {
            ...this.lastPermissions,
            screen: evt.screen,
            accessibility: evt.accessibility,
            inputMonitoring: evt.inputMonitoring,
            elevatedWarning: evt.elevatedWarning,
            ready:
              evt.screen === 'granted' &&
              evt.accessibility === 'granted' &&
              (process.platform !== 'darwin' || evt.inputMonitoring !== 'denied'),
          };
          this.resolvePermissionWaiters();
        }
        this.emit('event', evt);
      } catch {
        this.emit('event', {
          type: 'warning',
          code: 'helper_bad_json',
          message: 'Ignored malformed event from capture helper.',
        } satisfies GuideHelperEvent);
      }
    });

    proc.on('exit', () => {
      this.rl?.close();
      this.rl = null;
      this.child = null;
      this.resolvePermissionWaiters();
    });

    proc.on('error', (err) => {
      this.emit('event', {
        type: 'error',
        code: 'helper_spawn_error',
        message: err.message,
        fatal: true,
      } satisfies GuideHelperEvent);
      this.resolvePermissionWaiters();
    });

    return true;
  }

  private sendCommand(cmd: Record<string, unknown>): void {
    if (!this.child || !this.child.stdin.writable) return;
    this.child.stdin.write(`${JSON.stringify(cmd)}\n`);
  }

  async checkPermissions(): Promise<GuidePermissionStatus> {
    if (this.mode === 'mock') {
      return {
        platform: process.platform,
        helperMode: 'mock',
        screen: 'granted',
        accessibility: 'granted',
        inputMonitoring: 'granted',
        elevatedWarning: false,
        ocrAvailable: false,
        ready: true,
      };
    }

    if (this.ensureNativeProcess()) {
      return new Promise<GuidePermissionStatus>((resolve) => {
        const waiter = {
          resolve,
          timer: setTimeout(() => {
            this.permissionWaiters = this.permissionWaiters.filter((w) => w !== waiter);
            resolve({ ...this.lastPermissions });
          }, this.permissionsTimeoutMs),
        };
        this.permissionWaiters.push(waiter);
        this.sendCommand({ type: 'permissions.check' });
      });
    }
    return { ...this.lastPermissions };
  }

  async openPermissionSettings(kind: 'screen' | 'accessibility' | 'input'): Promise<void> {
    if (this.mode === 'native' && this.ensureNativeProcess()) {
      this.sendCommand({ type: 'permissions.open', kind });
    }
  }

  async startCapture(options: {
    sessionId: string;
    mode: 'window' | 'display';
    excludedApps: string[];
    autoRedact: boolean;
    outputDir?: string;
  }): Promise<void> {
    this.activeSessionId = options.sessionId;
    this.mockSeq = 0;
    this.mockStartMs = Date.now();
    this.mockPaused = false;

    if (this.mode === 'native' && this.ensureNativeProcess()) {
      this.sendCommand({
        type: 'capture.start',
        sessionId: options.sessionId,
        mode: options.mode,
        excludedApps: options.excludedApps,
        redactPatterns: options.autoRedact,
        ...(options.outputDir ? { outputDir: options.outputDir } : {}),
      });
      return;
    }

    this.emit('event', {
      type: 'ready',
      protocolVersion: 1,
      platform: 'mock',
      ocrAvailable: false,
    } satisfies GuideHelperEvent);
  }

  async pauseCapture(): Promise<void> {
    this.mockPaused = true;
    if (this.mode === 'native') {
      this.sendCommand({ type: 'capture.pause' });
    }
  }

  async resumeCapture(): Promise<void> {
    this.mockPaused = false;
    if (this.mode === 'native') {
      this.sendCommand({ type: 'capture.resume' });
    }
  }

  async addManualStep(override?: Partial<GuideHelperCapturedStep>): Promise<void> {
    if (!this.activeSessionId) return;

    if (this.mode === 'native') {
      this.sendCommand({ type: 'capture.addManualStep' });
      return;
    }

    if (this.mockPaused) return;
    this.mockSeq += 1;
    const seq = this.mockSeq;
    const frame = this.onMockCaptureFrame
      ? await this.onMockCaptureFrame(this.activeSessionId, seq).catch(() => null)
      : null;

    this.emit('event', {
      type: 'step.captured',
      sessionId: this.activeSessionId,
      seq,
      timestampMs: Math.max(0, Date.now() - this.mockStartMs),
      kind: override?.kind ?? 'manual',
      appName: override?.appName ?? 'Manual Step',
      windowTitle: override?.windowTitle,
      url: override?.url,
      elementRole: override?.elementRole ?? 'manual',
      elementLabel: override?.elementLabel ?? `Step ${seq}`,
      fieldLabel: override?.fieldLabel,
      keyLabel: override?.keyLabel,
      isSecureField: override?.isSecureField,
      frame: override?.frame ?? { x: 0.35, y: 0.35, w: 0.3, h: 0.12 },
      clickPoint: override?.clickPoint ?? { x: 0.5, y: 0.41 },
      confidence: override?.confidence ?? 1,
      beforeFramePath: override?.beforeFramePath ?? frame?.localPath,
      frameWidth: override?.frameWidth ?? frame?.width ?? 1280,
      frameHeight: override?.frameHeight ?? frame?.height ?? 720,
      frameDiff: override?.frameDiff ?? 1,
      ocrBlocks: override?.ocrBlocks,
    } satisfies GuideHelperEvent);
  }

  /**
   * Injects a synthetic event (used by unit/integration tests and mock verification).
   */
  emitSyntheticEvent(evt: GuideHelperEvent): void {
    this.emit('event', evt);
  }

  async stopCapture(): Promise<number> {
    const sessionId = this.activeSessionId;
    const total = this.mockSeq;
    this.activeSessionId = null;

    if (this.mode === 'native' && sessionId) {
      this.sendCommand({ type: 'capture.stop' });
      return total;
    }

    if (sessionId) {
      this.emit('event', {
        type: 'stopped',
        sessionId,
        totalEvents: total,
      } satisfies GuideHelperEvent);
    }
    return total;
  }

  dispose(): void {
    this.resolvePermissionWaiters();
    this.rl?.close();
    this.rl = null;
    if (this.child && !this.child.killed) {
      this.child.kill();
    }
    this.child = null;
    this.removeAllListeners();
  }
}
