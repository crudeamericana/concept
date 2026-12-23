import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  DEFAULT_FULL_CROP,
  GuideDocumentSchema,
  buildTemplateInstruction,
  countEnabledRedactions,
  countVisibleSteps,
  createGuideDocument,
  detectSensitiveText,
  expandNormRect,
  isSensitiveLabel,
  shouldMergeOrSuppressStep,
  type GuideCaptureState,
  type GuideDocument,
  type GuidePermissionStatus,
  type GuideRedaction,
  type GuideStartOptions,
  type GuideStep,
  type LocalGuideSummary,
} from '@yarn/shared';
import type { GuideHelperCapturedStep, GuideHelperClient, GuideHelperEvent } from './guideHelper.js';
import type { LibraryDatabase } from './libraryDb.js';

function makeGuideId(): string {
  return `g_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function makeStepId(seq: number): string {
  return `step_${seq}_${randomUUID().slice(0, 6)}`;
}

function safeGuideId(id: string): string {
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(id)) {
    throw new Error(`Invalid guide ID: ${id}`);
  }
  return id;
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmpPath, JSON.stringify(data, null, 2), 'utf8');
  await rename(tmpPath, filePath);
}

export interface GuideManagerOptions {
  guidesRoot: string;
  libraryDb: LibraryDatabase;
  helper: GuideHelperClient;
  onStateChanged?: (state: GuideCaptureState) => void;
}

interface ActiveSession {
  id: string;
  dir: string;
  stepsDir: string;
  startedAt: number;
  pausedAccumulatedMs: number;
  pausedAt: number | null;
  mode: 'window' | 'display';
  autoRedact: boolean;
  title?: string;
  steps: GuideStep[];
  stepIdBySeq: Map<number, string>;
  lastWarning: string | null;
}

/**
 * Coordinates local-first Guide Mode capture, step filtering/merging,
 * deterministic template wording, OCR→redaction mapping, and atomic persistence.
 */
export class GuideManager {
  private readonly guidesRoot: string;
  private readonly libraryDb: LibraryDatabase;
  private readonly helper: GuideHelperClient;
  private readonly onStateChanged?: (state: GuideCaptureState) => void;
  private active: ActiveSession | null = null;
  private phase: GuideCaptureState['phase'] = 'idle';
  private eventQueue: Promise<void> = Promise.resolve();

  constructor(options: GuideManagerOptions) {
    this.guidesRoot = options.guidesRoot;
    this.libraryDb = options.libraryDb;
    this.helper = options.helper;
    this.onStateChanged = options.onStateChanged;

    this.helper.on('event', (evt: GuideHelperEvent) => {
      this.eventQueue = this.eventQueue
        .then(() => this.handleHelperEvent(evt))
        .catch(() => undefined);
    });
  }

  getGuidesRoot(): string {
    return this.guidesRoot;
  }

  getGuideDir(id: string): string {
    return path.join(this.guidesRoot, safeGuideId(id));
  }

  getCaptureState(): GuideCaptureState {
    const active = this.active;
    const elapsedMs = active
      ? Math.max(
          0,
          (active.pausedAt ?? Date.now()) - active.startedAt - active.pausedAccumulatedMs
        )
      : 0;

    return {
      phase: this.phase,
      sessionId: active?.id ?? null,
      elapsedMs,
      stepCount: active ? active.steps.filter((s) => !s.hiddenAsLowConfidence).length : 0,
      mode: active?.mode ?? 'window',
      autoRedact: active?.autoRedact ?? true,
      helperMode: this.helper.mode,
      lastWarning: active?.lastWarning ?? null,
    };
  }

  private emitState(): void {
    this.onStateChanged?.(this.getCaptureState());
  }

  async getPermissions(): Promise<GuidePermissionStatus> {
    return this.helper.checkPermissions();
  }

  async openPermissionSettings(kind: 'screen' | 'accessibility' | 'input'): Promise<void> {
    return this.helper.openPermissionSettings(kind);
  }

  async startCapture(options: GuideStartOptions = {}): Promise<GuideCaptureState> {
    if (this.active) {
      throw new Error('A Guide Mode capture is already active.');
    }

    const id = makeGuideId();
    const dir = this.getGuideDir(id);
    const stepsDir = path.join(dir, 'steps');
    const tmpDir = path.join(dir, '.tmp');
    await mkdir(stepsDir, { recursive: true });
    await mkdir(tmpDir, { recursive: true });

    const session: ActiveSession = {
      id,
      dir,
      stepsDir,
      startedAt: Date.now(),
      pausedAccumulatedMs: 0,
      pausedAt: null,
      mode: options.mode ?? 'window',
      autoRedact: options.autoRedact ?? true,
      title: options.title?.trim() || undefined,
      steps: [],
      stepIdBySeq: new Map(),
      lastWarning: null,
    };
    this.active = session;
    this.phase = 'recording';

    const excludedApps = Array.from(
      new Set(['app.yarn.desktop', ...(options.excludedApps ?? [])])
    );

    await this.helper.startCapture({
      sessionId: id,
      mode: session.mode,
      excludedApps,
      autoRedact: session.autoRedact,
      outputDir: tmpDir,
    });

    this.emitState();
    return this.getCaptureState();
  }

  async pauseCapture(): Promise<GuideCaptureState> {
    if (!this.active || this.phase !== 'recording') {
      return this.getCaptureState();
    }
    this.active.pausedAt = Date.now();
    this.phase = 'paused';
    await this.helper.pauseCapture();
    this.emitState();
    return this.getCaptureState();
  }

  async resumeCapture(): Promise<GuideCaptureState> {
    if (!this.active || this.phase !== 'paused') {
      return this.getCaptureState();
    }
    if (this.active.pausedAt !== null) {
      this.active.pausedAccumulatedMs += Date.now() - this.active.pausedAt;
      this.active.pausedAt = null;
    }
    this.phase = 'recording';
    await this.helper.resumeCapture();
    this.emitState();
    return this.getCaptureState();
  }

  async addManualStep(): Promise<GuideCaptureState> {
    if (!this.active) {
      return this.getCaptureState();
    }
    await this.helper.addManualStep();
    return this.getCaptureState();
  }

  private async handleHelperEvent(evt: GuideHelperEvent): Promise<void> {
    const session = this.active;
    if (!session) return;

    if (evt.type === 'warning') {
      session.lastWarning = evt.message;
      this.emitState();
      return;
    }

    if (evt.type === 'error') {
      session.lastWarning = evt.message;
      this.emitState();
      return;
    }

    if (evt.type === 'step.captured' && evt.sessionId === session.id) {
      const step = await this.ingestCapturedStep(session, evt);
      if (step) {
        this.emitState();
      }
      return;
    }

    if (evt.type === 'step.afterFrame' && evt.sessionId === session.id) {
      const targetId = session.stepIdBySeq.get(evt.seq);
      const target = targetId ? session.steps.find((s) => s.id === targetId) : undefined;
      if (target && target.screenshot && existsSync(evt.afterFramePath)) {
        const ext = path.extname(evt.afterFramePath) || '.webp';
        const rel = `steps/${String(evt.seq).padStart(4, '0')}-after${ext}`;
        await copyFile(evt.afterFramePath, path.join(session.dir, rel));
        target.screenshot.afterLocalPath = rel;
        target.evidence.frameDiff = evt.frameDiff;
      }
    }
  }

  private async ingestCapturedStep(
    session: ActiveSession,
    raw: GuideHelperCapturedStep
  ): Promise<GuideStep | null> {
    const templateInstruction = buildTemplateInstruction({
      kind: raw.kind,
      appName: raw.appName,
      windowTitle: raw.windowTitle,
      elementRole: raw.elementRole,
      elementLabel: raw.elementLabel,
      fieldLabel: raw.fieldLabel,
      keyLabel: raw.keyLabel,
      isSecureField: raw.isSecureField,
    });

    const redactions: GuideRedaction[] = [];
    const nearbyText: string[] = [];

    if (raw.ocrBlocks?.length) {
      for (const block of raw.ocrBlocks) {
        const trimmed = block.text.trim();
        if (trimmed && nearbyText.length < 40) {
          nearbyText.push(trimmed.slice(0, 240));
        }

        if (!session.autoRedact || !trimmed) continue;

        const matches = detectSensitiveText(trimmed);
        const firstMatch = matches[0];
        if (firstMatch) {
          redactions.push({
            id: `red_${randomUUID().slice(0, 8)}`,
            rect: expandNormRect(block.box, 0.008, 0.006),
            reason: firstMatch.reason,
            source: 'auto',
            enabled: true,
          });
        } else if (isSensitiveLabel(trimmed)) {
          redactions.push({
            id: `red_${randomUUID().slice(0, 8)}`,
            rect: expandNormRect(block.box, 0.008, 0.006),
            reason: 'label',
            source: 'auto',
            enabled: true,
          });
        }
      }
    }

    let screenshot: GuideStep['screenshot'];
    if (raw.beforeFramePath && existsSync(raw.beforeFramePath)) {
      const ext = path.extname(raw.beforeFramePath) || '.webp';
      const rel = `steps/${String(raw.seq).padStart(4, '0')}-before${ext}`;
      const absTarget = path.join(session.dir, rel);
      if (path.resolve(raw.beforeFramePath) !== path.resolve(absTarget)) {
        await copyFile(raw.beforeFramePath, absTarget);
      }

      let afterLocalPath: string | undefined;
      if (raw.afterFramePath && existsSync(raw.afterFramePath)) {
        const afterExt = path.extname(raw.afterFramePath) || '.webp';
        const afterRel = `steps/${String(raw.seq).padStart(4, '0')}-after${afterExt}`;
        const absAfter = path.join(session.dir, afterRel);
        if (path.resolve(raw.afterFramePath) !== path.resolve(absAfter)) {
          await copyFile(raw.afterFramePath, absAfter);
        }
        afterLocalPath = afterRel;
      }

      screenshot = {
        localPath: rel,
        afterLocalPath,
        width: Math.max(1, Math.round(raw.frameWidth ?? 1280)),
        height: Math.max(1, Math.round(raw.frameHeight ?? 720)),
        crop: { ...DEFAULT_FULL_CROP },
        highlight: raw.frame ? expandNormRect(raw.frame, 0.004, 0.004) : undefined,
        redactions,
        annotations: [],
      };
    }

    const candidate: GuideStep = {
      id: makeStepId(raw.seq),
      kind: raw.kind,
      instruction: templateInstruction,
      appName: raw.appName,
      windowTitle: raw.windowTitle,
      url: raw.url,
      element:
        raw.frame && raw.clickPoint
          ? {
              role: raw.elementRole ?? 'control',
              label: raw.elementLabel,
              frame: raw.frame,
              clickPoint: raw.clickPoint,
              confidence: raw.confidence ?? 0.9,
            }
          : undefined,
      screenshot,
      evidence: {
        timestampMs: raw.timestampMs,
        nearbyText,
        frameDiff: raw.frameDiff,
        isSecureField: raw.isSecureField,
        keyLabel: raw.keyLabel,
        fieldLabel: raw.fieldLabel,
        templateInstruction,
      },
    };

    const prev = session.steps[session.steps.length - 1];
    const decision = shouldMergeOrSuppressStep(prev, candidate);

    if (decision.decision === 'suppress') {
      return null;
    }

    if (decision.decision === 'merge-with-prev') {
      if (prev) {
        prev.evidence.timestampMs = candidate.evidence.timestampMs;
        if (candidate.screenshot) {
          prev.screenshot = prev.screenshot ?? candidate.screenshot;
        }
        session.stepIdBySeq.set(raw.seq, prev.id);
        return prev;
      }
      return null;
    }

    candidate.hiddenAsLowConfidence = decision.hiddenAsLowConfidence;
    session.steps.push(candidate);
    session.stepIdBySeq.set(raw.seq, candidate.id);
    return candidate;
  }

  async stopCapture(): Promise<GuideDocument | null> {
    const session = this.active;
    if (!session) return null;

    this.phase = 'processing';
    this.emitState();

    await this.helper.stopCapture();

    // Wait for all queued helper events (including async screenshot copies) to finish deterministically
    await this.eventQueue;

    const firstApp = session.steps.find((s) => s.appName)?.appName;
    const defaultTitle =
      session.title ||
      (firstApp ? `${firstApp} walkthrough` : `Guide ${new Date().toLocaleDateString()}`);

    const visibleCount = session.steps.filter((s) => !s.hiddenAsLowConfidence).length;
    const doc = createGuideDocument({
      id: session.id,
      title: defaultTitle,
      summary:
        visibleCount > 0
          ? `${visibleCount} step${visibleCount === 1 ? '' : 's'} captured locally.`
          : 'Captured locally with Yarn Guide Mode.',
      source: 'guide-recording',
      steps: session.steps,
    });

    await this.save(doc);

    await rm(path.join(session.dir, '.tmp'), { recursive: true, force: true });

    this.active = null;
    this.phase = 'idle';
    this.emitState();

    return doc;
  }

  async createBlank(title?: string): Promise<GuideDocument> {
    const id = makeGuideId();
    const doc = createGuideDocument({
      id,
      title: title?.trim() || 'Untitled Guide',
      summary: '',
      source: 'manual',
      steps: [
        {
          id: makeStepId(1),
          kind: 'manual',
          instruction: 'Describe your first step.',
          evidence: {
            timestampMs: 0,
            nearbyText: [],
            templateInstruction: 'Describe your first step.',
          },
        },
      ],
    });
    await this.save(doc);
    return doc;
  }

  async get(id: string): Promise<GuideDocument | null> {
    const jsonPath = path.join(this.getGuideDir(id), 'guide.json');
    if (!existsSync(jsonPath)) return null;
    const raw = await readFile(jsonPath, 'utf8');
    const parsed = GuideDocumentSchema.parse(JSON.parse(raw));
    return parsed;
  }

  async save(doc: GuideDocument): Promise<LocalGuideSummary> {
    const validated = GuideDocumentSchema.parse({
      ...doc,
      title: doc.title.trim() || 'Untitled Guide',
      updatedAt: Date.now(),
    });

    const dir = this.getGuideDir(validated.id);
    await mkdir(path.join(dir, 'steps'), { recursive: true });
    await writeJsonAtomic(path.join(dir, 'guide.json'), validated);

    const firstShot = validated.steps.find((s) => !s.hiddenAsLowConfidence && s.screenshot)?.screenshot;
    const thumbnailPath = firstShot ? path.join(dir, firstShot.localPath) : null;

    return this.libraryDb.upsertGuide({
      id: validated.id,
      title: validated.title,
      summary: validated.summary,
      createdAt: validated.createdAt,
      updatedAt: validated.updatedAt,
      stepCount: countVisibleSteps(validated),
      redactionCount: countEnabledRedactions(validated),
      localDir: dir,
      thumbnailPath: thumbnailPath && existsSync(thumbnailPath) ? thumbnailPath : null,
      linkedRecordingId: validated.linkedRecordingId ?? null,
    });
  }

  list(search?: string): LocalGuideSummary[] {
    return this.libraryDb.listGuides(search);
  }

  async delete(id: string): Promise<boolean> {
    const deleted = this.libraryDb.deleteGuide(safeGuideId(id));
    if (!deleted) return false;
    await rm(deleted.localDir, { recursive: true, force: true });
    return true;
  }
}
