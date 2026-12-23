import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GuideHelperClient, type GuideHelperEvent } from '../guideHelper.js';

const tempDirs: string[] = [];

afterEach(async () => {
  delete process.env.YARN_GUIDE_HELPER_PATH;
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('GuideHelperClient native stdio JSONL protocol v1', () => {
  it('spawns external helper over stdin/stdout pipes and parses events cleanly', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'yarn-helper-proto-'));
    tempDirs.push(dir);
    const fakeBin = path.join(dir, 'yarn-guide-helper');

    await writeFile(
      fakeBin,
      `#!/usr/bin/env node
const readline = require('node:readline');
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'ready', protocolVersion: 1, platform: 'test', ocrAvailable: true });
let sessionId = null;
let seq = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'permissions.check') {
    emit({ type: 'permissions.status', screen: 'granted', accessibility: 'granted', inputMonitoring: 'granted', elevatedWarning: false });
  } else if (msg.type === 'capture.start') {
    sessionId = msg.sessionId;
    seq = 0;
  } else if (msg.type === 'capture.addManualStep' && sessionId) {
    seq += 1;
    emit({
      type: 'step.captured',
      sessionId,
      seq,
      timestampMs: 420,
      kind: 'click',
      appName: 'DemoApp',
      elementRole: 'button',
      elementLabel: 'Continue',
      frame: { x: 0.4, y: 0.4, w: 0.2, h: 0.1 },
      clickPoint: { x: 0.5, y: 0.45 },
      confidence: 0.94,
    });
  } else if (msg.type === 'capture.stop' && sessionId) {
    emit({ type: 'stopped', sessionId, totalEvents: seq });
    sessionId = null;
  }
});
`,
      'utf8'
    );
    await chmod(fakeBin, 0o755);

    process.env.YARN_GUIDE_HELPER_PATH = fakeBin;
    const helper = new GuideHelperClient();
    const events: GuideHelperEvent[] = [];
    helper.on('event', (evt: GuideHelperEvent) => events.push(evt));

    try {
      expect(helper.mode).toBe('native');
      const perms = await helper.checkPermissions();
      expect(perms.ready).toBe(true);
      expect(perms.screen).toBe('granted');

      await helper.startCapture({
        sessionId: 'g_proto_01',
        mode: 'window',
        excludedApps: ['app.yarn.desktop'],
        autoRedact: true,
      });
      await helper.addManualStep();
      await helper.stopCapture();

      // Wait briefly for stdout pipe flush
      await new Promise((resolve) => setTimeout(resolve, 120));

      const types = events.map((e) => e.type);
      expect(types).toContain('ready');
      expect(types).toContain('permissions.status');
      expect(types).toContain('step.captured');
      expect(types).toContain('stopped');

      const stepEvt = events.find((e) => e.type === 'step.captured');
      expect(stepEvt && stepEvt.type === 'step.captured' ? stepEvt.elementLabel : null).toBe('Continue');
    } finally {
      helper.dispose();
    }
  });

  it('waits for delayed permissions.status instead of returning stale defaults', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'yarn-helper-delay-'));
    tempDirs.push(dir);
    const fakeBin = path.join(dir, 'yarn-guide-helper');

    await writeFile(
      fakeBin,
      `#!/usr/bin/env node
const readline = require('node:readline');
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'ready', protocolVersion: 1, platform: 'test', ocrAvailable: false });
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'permissions.check') {
    setTimeout(() => {
      emit({
        type: 'permissions.status',
        screen: 'denied',
        accessibility: 'granted',
        inputMonitoring: 'denied',
        elevatedWarning: true,
      });
    }, 300);
  }
});
`,
      'utf8'
    );
    await chmod(fakeBin, 0o755);

    process.env.YARN_GUIDE_HELPER_PATH = fakeBin;
    const helper = new GuideHelperClient();

    try {
      const start = Date.now();
      const perms = await helper.checkPermissions();
      const elapsed = Date.now() - start;

      expect(elapsed).toBeGreaterThanOrEqual(250);
      expect(perms.screen).toBe('denied');
      expect(perms.accessibility).toBe('granted');
      expect(perms.inputMonitoring).toBe('denied');
      expect(perms.elevatedWarning).toBe(true);
      expect(perms.ready).toBe(false);
    } finally {
      helper.dispose();
    }
  });

  it('resolves with last-known permissions on checkPermissions timeout without throwing', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'yarn-helper-timeout-'));
    tempDirs.push(dir);
    const fakeBin = path.join(dir, 'yarn-guide-helper');

    await writeFile(
      fakeBin,
      `#!/usr/bin/env node
const readline = require('node:readline');
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'ready', protocolVersion: 1, platform: 'test', ocrAvailable: false });
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', () => {
  // Intentionally never reply to permissions.check
});
`,
      'utf8'
    );
    await chmod(fakeBin, 0o755);

    process.env.YARN_GUIDE_HELPER_PATH = fakeBin;
    const helper = new GuideHelperClient({ permissionsTimeoutMs: 100 });

    try {
      const start = Date.now();
      const perms = await helper.checkPermissions();
      const elapsed = Date.now() - start;

      expect(elapsed).toBeGreaterThanOrEqual(80);
      expect(perms.helperMode).toBe('native');
      expect(perms.platform).toBe(process.platform);
      expect(perms.elevatedWarning).toBe(false);
    } finally {
      helper.dispose();
    }
  });

  it('updates ocrAvailable dynamically from the ready event', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'yarn-helper-ocr-'));
    tempDirs.push(dir);
    const fakeBin = path.join(dir, 'yarn-guide-helper');

    await writeFile(
      fakeBin,
      `#!/usr/bin/env node
const readline = require('node:readline');
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'ready', protocolVersion: 1, platform: 'test', ocrAvailable: true });
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'permissions.check') {
    setTimeout(() => {
      emit({
        type: 'permissions.status',
        screen: 'granted',
        accessibility: 'granted',
        inputMonitoring: 'granted',
        elevatedWarning: false,
      });
    }, 30);
  }
});
`,
      'utf8'
    );
    await chmod(fakeBin, 0o755);

    process.env.YARN_GUIDE_HELPER_PATH = fakeBin;
    const helper = new GuideHelperClient();

    try {
      const perms = await helper.checkPermissions();
      expect(perms.ocrAvailable).toBe(true);
    } finally {
      helper.dispose();
    }
  });

  it('preserves step.afterFrame ordering and forwards outputDir only when provided', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'yarn-helper-afterframe-'));
    tempDirs.push(dir);
    const fakeBin = path.join(dir, 'yarn-guide-helper');

    await writeFile(
      fakeBin,
      `#!/usr/bin/env node
const readline = require('node:readline');
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'ready', protocolVersion: 1, platform: 'test', ocrAvailable: true });
let sessionId = null;
let seq = 0;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'capture.start') {
    sessionId = msg.sessionId;
    seq = 0;
    const hasOutputDir = Object.prototype.hasOwnProperty.call(msg, 'outputDir');
    emit({
      type: 'warning',
      code: hasOutputDir ? 'output_dir_present' : 'output_dir_omitted',
      message: hasOutputDir ? String(msg.outputDir) : 'OMITTED',
    });
  } else if (msg.type === 'capture.addManualStep' && sessionId) {
    seq += 1;
    const currentSeq = seq;
    emit({
      type: 'step.captured',
      sessionId,
      seq: currentSeq,
      timestampMs: 100,
      kind: 'click',
      appName: 'DemoApp',
      elementRole: 'button',
      elementLabel: 'Save',
      frame: { x: 0.2, y: 0.2, w: 0.1, h: 0.08 },
      clickPoint: { x: 0.25, y: 0.24 },
      confidence: 0.95,
    });
    setTimeout(() => {
      emit({
        type: 'step.afterFrame',
        sessionId,
        seq: currentSeq,
        afterFramePath: '/tmp/after-1.jpg',
        frameDiff: 0.42,
      });
    }, 40);
  } else if (msg.type === 'capture.stop' && sessionId) {
    emit({ type: 'stopped', sessionId, totalEvents: seq });
    sessionId = null;
  }
});
`,
      'utf8'
    );
    await chmod(fakeBin, 0o755);

    process.env.YARN_GUIDE_HELPER_PATH = fakeBin;
    const helper = new GuideHelperClient();
    const events: GuideHelperEvent[] = [];
    helper.on('event', (evt: GuideHelperEvent) => events.push(evt));

    const waitForEvent = (
      predicate: (evt: GuideHelperEvent) => boolean,
      label: string,
      timeoutMs = 3000
    ): Promise<GuideHelperEvent> => {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          helper.off('event', onEvent);
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`));
        }, timeoutMs);
        const onEvent = (evt: GuideHelperEvent) => {
          if (predicate(evt)) {
            clearTimeout(timer);
            helper.off('event', onEvent);
            resolve(evt);
          }
        };
        helper.on('event', onEvent);
      });
    };

    try {
      const customTmpDir = path.join(dir, '.tmp');
      await helper.startCapture({
        sessionId: 'g_after_01',
        mode: 'window',
        excludedApps: ['app.yarn.desktop'],
        autoRedact: true,
        outputDir: customTmpDir,
      });
      await helper.addManualStep();
      await waitForEvent(
        (e) => e.type === 'warning' && e.code === 'output_dir_present',
        'warning/output_dir_present'
      );
      await waitForEvent((e) => e.type === 'step.afterFrame', 'step.afterFrame');

      const warningsWithDir = events.filter((e) => e.type === 'warning');
      expect(warningsWithDir).toContainEqual({
        type: 'warning',
        code: 'output_dir_present',
        message: customTmpDir,
      });

      const types = events.map((e) => e.type);
      const capturedIdx = types.indexOf('step.captured');
      const afterIdx = types.indexOf('step.afterFrame');
      expect(capturedIdx).toBeGreaterThanOrEqual(0);
      expect(afterIdx).toBeGreaterThan(capturedIdx);

      const afterEvt = events[afterIdx];
      expect(afterEvt.type).toBe('step.afterFrame');
      if (afterEvt.type === 'step.afterFrame') {
        expect(afterEvt.seq).toBe(1);
        expect(afterEvt.frameDiff).toBe(0.42);
      }

      // Now verify omitted outputDir sends no property
      events.length = 0;
      await helper.startCapture({
        sessionId: 'g_after_02',
        mode: 'display',
        excludedApps: ['app.yarn.desktop'],
        autoRedact: false,
      });
      await waitForEvent(
        (e) => e.type === 'warning' && e.code === 'output_dir_omitted',
        'warning/output_dir_omitted'
      );

      const warningsWithoutDir = events.filter((e) => e.type === 'warning');
      expect(warningsWithoutDir).toContainEqual({
        type: 'warning',
        code: 'output_dir_omitted',
        message: 'OMITTED',
      });
    } finally {
      helper.dispose();
    }
  });
});
