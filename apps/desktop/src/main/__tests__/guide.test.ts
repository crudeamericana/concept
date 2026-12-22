import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { buildGuideImageFilter, exportGuideDocument } from '../guideExport.js';
import { GuideHelperClient } from '../guideHelper.js';
import { GuideManager } from '../guideManager.js';
import { LibraryDatabase } from '../libraryDb.js';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'yarn-guide-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('Guide Mode backend integration', () => {
  it('persists guides and guide_shares in SQLite with search and cascade delete', async () => {
    const dir = await makeTempDir();
    const db = new LibraryDatabase(path.join(dir, 'library.sqlite'));
    try {
      const now = Date.now();
      db.upsertGuide({
        id: 'g_alpha',
        title: 'Onboarding Checklist',
        summary: 'Set up workspace',
        createdAt: now,
        updatedAt: now,
        stepCount: 4,
        redactionCount: 1,
        localDir: path.join(dir, 'g_alpha'),
        thumbnailPath: null,
      });
      db.upsertGuide({
        id: 'g_beta',
        title: 'Deploy Release',
        summary: 'Tag and ship',
        createdAt: now,
        updatedAt: now + 100,
        stepCount: 3,
        redactionCount: 0,
        localDir: path.join(dir, 'g_beta'),
        thumbnailPath: null,
      });

      expect(db.listGuides().map((g) => g.id)).toEqual(['g_beta', 'g_alpha']);
      expect(db.listGuides('onboarding').map((g) => g.id)).toEqual(['g_alpha']);

      const withShare = db.upsertGuideShare('g_alpha', {
        shareId: 'sh_123',
        storageTier: 'free',
        status: 'active',
        shareUrl: 'https://yarn.example/g/sh_123',
        expiresAt: now + 86_400_000,
        uploadedAt: now,
        remotePrefix: 'guides/sh_123',
      });
      expect(withShare?.share?.shareId).toBe('sh_123');

      expect(db.deleteGuide('g_alpha')?.id).toBe('g_alpha');
      expect(db.getGuideById('g_alpha')).toBeNull();
    } finally {
      db.close();
    }
  });

  it('captures, filters noise, auto-redacts OCR PII, and exports with FFmpeg', async () => {
    const dir = await makeTempDir();
    const guidesRoot = path.join(dir, 'guides');
    const db = new LibraryDatabase(path.join(dir, 'library.sqlite'));
    const helper = new GuideHelperClient({ forceMock: true });
    const manager = new GuideManager({ guidesRoot, libraryDb: db, helper });

    // Generate a real 320x180 PNG frame using FFmpeg
    const sampleFrame = path.join(dir, 'sample.png');
    await execFileAsync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=#F7F6F2:s=320x180:d=1',
      '-frames:v',
      '1',
      sampleFrame,
    ]);

    try {
      const startState = await manager.startCapture({
        mode: 'window',
        autoRedact: true,
        title: 'Invite Teammate',
      });
      expect(startState.phase).toBe('recording');
      const sessionId = startState.sessionId!;

      // Step 1: meaningful click with sensitive email OCR block
      helper.emitSyntheticEvent({
        type: 'step.captured',
        sessionId,
        seq: 1,
        timestampMs: 1000,
        kind: 'click',
        appName: 'Browser',
        elementRole: 'button',
        elementLabel: 'Invite',
        frame: { x: 0.4, y: 0.4, w: 0.2, h: 0.12 },
        clickPoint: { x: 0.5, y: 0.46 },
        confidence: 0.95,
        beforeFramePath: sampleFrame,
        frameWidth: 320,
        frameHeight: 180,
        frameDiff: 0.3,
        ocrBlocks: [
          {
            text: 'alice@example.com',
            box: { x: 0.1, y: 0.1, w: 0.4, h: 0.1 },
          },
        ],
      });

      // Duplicate rapid zero-diff click — must be suppressed
      helper.emitSyntheticEvent({
        type: 'step.captured',
        sessionId,
        seq: 2,
        timestampMs: 1200,
        kind: 'click',
        appName: 'Browser',
        elementRole: 'button',
        elementLabel: 'Invite',
        frame: { x: 0.4, y: 0.4, w: 0.2, h: 0.12 },
        clickPoint: { x: 0.5, y: 0.46 },
        confidence: 0.95,
        frameDiff: 0.01,
      });

      // Step 2: secure password field — must never leak value
      helper.emitSyntheticEvent({
        type: 'step.captured',
        sessionId,
        seq: 3,
        timestampMs: 2500,
        kind: 'type',
        appName: 'Browser',
        fieldLabel: 'Password',
        isSecureField: true,
        confidence: 0.9,
      });

      // Low-confidence click — kept hiddenAsLowConfidence
      helper.emitSyntheticEvent({
        type: 'step.captured',
        sessionId,
        seq: 4,
        timestampMs: 4000,
        kind: 'click',
        appName: 'Browser',
        elementRole: 'group',
        frame: { x: 0.05, y: 0.05, w: 0.1, h: 0.1 },
        clickPoint: { x: 0.1, y: 0.1 },
        confidence: 0.25,
      });

      // Wait briefly for async frame copies in event listener
      await new Promise((resolve) => setTimeout(resolve, 120));

      const doc = await manager.stopCapture();
      expect(doc).not.toBeNull();
      expect(doc!.title).toBe('Invite Teammate');
      expect(doc!.steps).toHaveLength(3); // duplicate suppressed
      expect(doc!.steps[0].screenshot?.redactions).toHaveLength(1);
      expect(doc!.steps[0].screenshot?.redactions[0].reason).toBe('email');
      expect(doc!.steps[1].instruction).toBe('Enter your password in **Password**.');
      expect(doc!.steps[2].hiddenAsLowConfidence).toBe(true);

      const guideDir = manager.getGuideDir(doc!.id);
      expect(existsSync(path.join(guideDir, 'guide.json'))).toBe(true);

      // Verify filter graph generation
      const filterInfo = buildGuideImageFilter(doc!.steps[0]);
      expect(filterInfo.redactionCount).toBe(1);
      expect(filterInfo.filter).toContain('drawbox=');

      // Export Markdown & HTML with real FFmpeg destructive redaction baking
      const mdResult = await exportGuideDocument({
        guide: doc!,
        guideDir,
        format: 'markdown',
      });
      expect(mdResult.redactionsApplied).toBe(1);
      expect(mdResult.sizeBytes).toBeGreaterThan(20);
      const mdContent = await readFile(mdResult.outputPath, 'utf8');
      expect(mdContent).toContain('# Invite Teammate');
      expect(mdContent).toContain('assets/step-0001.png');

      // Exported redacted image must exist and differ from original frame
      const originalBytes = await readFile(path.join(guideDir, doc!.steps[0].screenshot!.localPath));
      const redactedBytes = await readFile(path.join(guideDir, 'exports', 'assets', 'step-0001.png'));
      expect(redactedBytes.length).toBeGreaterThan(0);
      expect(Buffer.compare(originalBytes, redactedBytes)).not.toBe(0);

      const htmlResult = await exportGuideDocument({
        guide: doc!,
        guideDir,
        format: 'html',
      });
      const htmlContent = await readFile(htmlResult.outputPath, 'utf8');
      expect(htmlContent).toContain('data:image/png;base64,');
      expect(htmlContent).toContain('Invite Teammate');
      expect(htmlContent).not.toContain('alice@example.com');

      // Verify blank guide creation + deletion cleans up disk
      const blank = await manager.createBlank('Temp Blank');
      const blankDir = manager.getGuideDir(blank.id);
      expect(existsSync(blankDir)).toBe(true);
      expect(await manager.delete(blank.id)).toBe(true);
      expect(existsSync(blankDir)).toBe(false);

      // Sanity check unrelated write isn't affected
      const sampleJson = path.join(guideDir, 'guide.json');
      const raw = await readFile(sampleJson, 'utf8');
      await writeFile(sampleJson, raw, 'utf8');
    } finally {
      helper.dispose();
      db.close();
    }
  });
});
