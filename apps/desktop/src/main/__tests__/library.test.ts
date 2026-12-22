import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { ProjectEdlSchema } from '@yarn/shared';
import { probeFfmpeg, verifyMp4FaststartFile } from '../ffmpeg.js';
import { LibraryDatabase } from '../libraryDb.js';
import { RecordingManager } from '../recordingManager.js';

const execFileAsync = promisify(execFile);

describe('LibraryDatabase (node:sqlite)', () => {
  it('supports insert, list, search, rename, share join, and delete', () => {
    const db = new LibraryDatabase(':memory:');
    try {
      const rec1 = db.insertRecording({
        id: 'rec-1',
        title: 'Sprint Demo Walkthrough',
        createdAt: 1000,
        updatedAt: 1000,
        durationMs: 45_000,
        width: 1920,
        height: 1080,
        fps: 30,
        sizeBytes: 12_000_000,
        localDir: '/tmp/rec-1',
        mediaPath: '/tmp/rec-1/master.mp4',
        thumbnailPath: '/tmp/rec-1/thumbnail.jpg',
      });
      expect(rec1.share).toBeNull();

      db.insertRecording({
        id: 'rec-2',
        title: 'Bug Report Login',
        createdAt: 2000,
        updatedAt: 2000,
        durationMs: 20_000,
        width: 1280,
        height: 720,
        fps: 30,
        sizeBytes: 4_000_000,
        localDir: '/tmp/rec-2',
        mediaPath: '/tmp/rec-2/master.mp4',
        thumbnailPath: null,
      });

      // Sorted newest first
      const all = db.listRecordings();
      expect(all.map((r) => r.id)).toEqual(['rec-2', 'rec-1']);

      // Case-insensitive search
      const filtered = db.listRecordings('sprint');
      expect(filtered.map((r) => r.id)).toEqual(['rec-1']);

      // Rename
      const renamed = db.renameRecording('rec-1', 'Q4 Sprint Demo');
      expect(renamed?.title).toBe('Q4 Sprint Demo');

      // Attach share metadata
      const shared = db.upsertShare('rec-1', {
        shareId: 'abc1234567',
        storageTier: 'free',
        status: 'active',
        shareUrl: 'https://v.yarn.example/abc1234567',
        mediaUrl: 'https://free-media.yarn.example/v/abc1234567/tok.mp4',
        expiresAt: 9_999_999_999_999,
        uploadedAt: 3000,
      });
      expect(shared?.share?.shareId).toBe('abc1234567');

      // Delete
      expect(db.deleteRecording('rec-2')?.id).toBe('rec-2');
      expect(db.listRecordings().map((r) => r.id)).toEqual(['rec-1']);

      // Literal LIKE wildcard search (% and _ must not act as wildcards)
      db.insertRecording({
        id: 'rec-pct',
        title: '100% pass_rate',
        createdAt: 3000,
        updatedAt: 3000,
        durationMs: 10_000,
        width: 1280,
        height: 720,
        fps: 30,
        sizeBytes: 1_000,
        localDir: '/tmp/rec-pct',
        mediaPath: '/tmp/rec-pct/master.mp4',
        thumbnailPath: null,
      });
      expect(db.listRecordings('100%').map((r) => r.id)).toEqual(['rec-pct']);
      expect(db.listRecordings('pass_rate').map((r) => r.id)).toEqual(['rec-pct']);
      expect(db.listRecordings('%').map((r) => r.id)).toEqual(['rec-pct']);
    } finally {
      db.close();
      // Idempotent double close must not throw
      expect(() => db.close()).not.toThrow();
    }
  });

  it('excludes live active sessions from listRecoverableSessions until process restart', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'yarn-active-sess-'));
    const db = new LibraryDatabase(path.join(tmpRoot, 'library.sqlite'));
    const recordingsRoot = path.join(tmpRoot, 'recordings');
    const liveManager = new RecordingManager(recordingsRoot, db);

    try {
      await liveManager.appendSegmentChunk('live-session-1', 0, new Uint8Array([1, 2, 3, 4]));
      // Live in-flight session must NOT be surfaced as crashed
      expect(await liveManager.listRecoverableSessions()).toHaveLength(0);

      // A fresh manager instance (simulating restart after crash) DOES see it as recoverable
      const restartedManager = new RecordingManager(recordingsRoot, db);
      const recoveredList = await restartedManager.listRecoverableSessions();
      expect(recoveredList).toHaveLength(1);
      expect(recoveredList[0]?.sessionId).toBe('live-session-1');
    } finally {
      db.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe('RecordingManager (multi-segment pause/resume & crash recovery)', () => {
  it('concatenates paused/resumed segments into master.mp4, extracts thumbnail, writes project.json, and recovers crashed sessions', async () => {
    const caps = await probeFfmpeg();
    if (!caps.available || !caps.binaryPath || !caps.preferredH264Encoder) {
      return;
    }

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'yarn-phase1-'));
    const db = new LibraryDatabase(path.join(tmpRoot, 'library.sqlite'));
    const manager = new RecordingManager(path.join(tmpRoot, 'recordings'), db);

    try {
      // Simulate a recording session with 2 segments (Pause -> Resume)
      const sessionId = 'session-pause-resume-1';
      const { rawDir } = manager.getSessionPaths(sessionId);
      const seg0Path = path.join(rawDir, 'segment-000.mkv');
      const seg1Path = path.join(rawDir, 'segment-001.mkv');

      // Ensure directory via appendSegmentChunk or mkdir; generate two 1-second synthetic segments
      await manager.appendSegmentChunk(sessionId, 99, new Uint8Array(0)); // creates rawDir cleanly
      await execFileAsync(caps.binaryPath, [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc=duration=1:size=640x360:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
        '-c:v', caps.preferredH264Encoder, '-c:a', 'aac',
        seg0Path,
      ]);
      await execFileAsync(caps.binaryPath, [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-f', 'lavfi', '-i', 'testsrc2=duration=1:size=640x360:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=660:duration=1',
        '-c:v', caps.preferredH264Encoder, '-c:a', 'aac',
        seg1Path,
      ]);

      // Before finalization, it should show up as a crash-recoverable session!
      const recoverable = await manager.listRecoverableSessions();
      expect(recoverable).toHaveLength(1);
      expect(recoverable[0]?.sessionId).toBe(sessionId);
      expect(recoverable[0]?.segmentCount).toBe(2);

      // Recover (finalizes into master.mp4 + thumbnail.jpg + project.json + SQLite)
      const rec = await manager.recoverSession(sessionId);
      expect(rec.title).toContain('Recovered Recording');
      expect(rec.durationMs).toBeGreaterThanOrEqual(1800); // ~2 seconds combined
      expect(rec.width).toBe(640);
      expect(rec.height).toBe(360);
      expect(rec.thumbnailPath).not.toBeNull();
      expect(await verifyMp4FaststartFile(rec.mediaPath)).toBe(true);

      const thumbInfo = await stat(rec.thumbnailPath!);
      expect(thumbInfo.size).toBeGreaterThan(500);

      // Verify non-destructive project.json EDL
      const edlRaw = JSON.parse(await readFile(path.join(rec.localDir, 'project.json'), 'utf8'));
      const parsedEdl = ProjectEdlSchema.parse(edlRaw);
      expect(parsedEdl.keepSegments).toHaveLength(1);
      expect(parsedEdl.speed).toBe(1);

      // No longer shows as recoverable once saved in SQLite
      expect(await manager.listRecoverableSessions()).toHaveLength(0);

      // Delete cleans both SQLite and disk folder
      expect(await manager.deleteRecording(rec.id)).toBe(true);
      expect(db.listRecordings()).toHaveLength(0);
    } finally {
      db.close();
      await rm(tmpRoot, { recursive: true, force: true });
    }
  });
});
