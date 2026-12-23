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
});
