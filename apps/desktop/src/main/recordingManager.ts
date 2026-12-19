import { createHash } from 'node:crypto';
import { appendFile, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  FinalizeRecordingInput,
  LocalRecording,
  ProjectEdl,
  RecoverableSession,
} from '@freeloom/shared';
import { concatenateSegmentsToMasterMp4, extractThumbnailJpg } from './ffmpeg.js';
import type { LibraryDatabase } from './libraryDb.js';

function sanitizeSessionId(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, '');
  if (!safe || safe.length > 80) {
    throw new Error('Invalid recording sessionId');
  }
  return safe;
}

function defaultRecordingTitle(timestampMs: number, recovered = false): string {
  const d = new Date(timestampMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return recovered ? `Recovered Recording — ${stamp}` : `Recording — ${stamp}`;
}

export class RecordingManager {
  constructor(
    private readonly recordingsRoot: string,
    private readonly db: LibraryDatabase,
    private readonly resourcesRoot?: string
  ) {}

  getSessionPaths(sessionId: string): {
    safeId: string;
    sessionDir: string;
    rawDir: string;
    masterPath: string;
    thumbnailPath: string;
    projectJsonPath: string;
  } {
    const safeId = sanitizeSessionId(sessionId);
    const sessionDir = path.join(this.recordingsRoot, safeId);
    return {
      safeId,
      sessionDir,
      rawDir: path.join(sessionDir, 'raw'),
      masterPath: path.join(sessionDir, 'master.mp4'),
      thumbnailPath: path.join(sessionDir, 'thumbnail.jpg'),
      projectJsonPath: path.join(sessionDir, 'project.json'),
    };
  }

  /**
   * Appends a chunk to a specific recording segment file (`raw/segment-000.webm`, etc.).
   * Pausing finalizes segment N and resuming writes to segment N+1 for crash safety.
   */
  async appendSegmentChunk(
    sessionId: string,
    segmentIndex: number,
    data: Uint8Array,
    extension: 'webm' | 'mkv' = 'webm'
  ): Promise<string> {
    const { rawDir } = this.getSessionPaths(sessionId);
    await mkdir(rawDir, { recursive: true });
    const padded = String(Math.max(0, Math.floor(segmentIndex))).padStart(3, '0');
    const segPath = path.join(rawDir, `segment-${padded}.${extension}`);
    await appendFile(segPath, Buffer.from(data));
    return segPath;
  }

  private async listRawSegmentFiles(rawDir: string): Promise<string[]> {
    let entries: string[];
    try {
      entries = await readdir(rawDir);
    } catch {
      return [];
    }

    const candidates = entries
      .filter((name) => /^segment-\d+\.(webm|mkv|mp4)$/i.test(name) || name === 'capture.webm')
      .sort();

    const nonEmpty: string[] = [];
    for (const name of candidates) {
      const fullPath = path.join(rawDir, name);
      try {
        const info = await stat(fullPath);
        if (info.isFile() && info.size > 0) {
          nonEmpty.push(fullPath);
        }
      } catch {
        // Ignore disappeared temp files
      }
    }
    return nonEmpty;
  }

  async finalizeRecording(
    input: FinalizeRecordingInput,
    options?: { recovered?: boolean }
  ): Promise<LocalRecording> {
    const { safeId, sessionDir, rawDir, masterPath, thumbnailPath, projectJsonPath } =
      this.getSessionPaths(input.sessionId);

    const segments = await this.listRawSegmentFiles(rawDir);
    if (segments.length === 0) {
      throw new Error(`No recorded segments found for session ${safeId}`);
    }

    const concatRes = await concatenateSegmentsToMasterMp4(
      segments,
      masterPath,
      this.resourcesRoot
    );

    const hasThumb = await extractThumbnailJpg(masterPath, thumbnailPath, this.resourcesRoot);
    const now = Date.now();
    const durationMs = Math.max(100, concatRes.info.durationMs || input.durationMs);
    const width = concatRes.info.width || input.width || 1280;
    const height = concatRes.info.height || input.height || 720;
    const fps = concatRes.info.fps || input.fps || 30;

    // Persist initial non-destructive EDL (project.json)
    const initialEdl: ProjectEdl = {
      version: 1,
      speed: 1,
      audioCleanup: false,
      keepSegments: [{ startMs: 0, endMs: durationMs }],
    };
    const edlJson = JSON.stringify(initialEdl, null, 2);
    await writeFile(projectJsonPath, edlJson, 'utf8');
    const edlHash = createHash('sha256').update(edlJson).digest('hex').slice(0, 16);

    const title = input.title?.trim() || defaultRecordingTitle(now, options?.recovered);

    return this.db.insertRecording({
      id: safeId,
      title,
      createdAt: now,
      updatedAt: now,
      durationMs,
      width,
      height,
      fps,
      sizeBytes: concatRes.sizeBytes,
      localDir: sessionDir,
      mediaPath: masterPath,
      thumbnailPath: hasThumb ? thumbnailPath : null,
      hasTranscript: false,
      edlHash,
    });
  }

  async discardSession(sessionId: string): Promise<void> {
    const { sessionDir } = this.getSessionPaths(sessionId);
    await rm(sessionDir, { recursive: true, force: true });
  }

  async deleteRecording(id: string): Promise<boolean> {
    const deleted = this.db.deleteRecording(id);
    if (!deleted) return false;
    await rm(deleted.localDir, { recursive: true, force: true });
    return true;
  }

  /**
   * Scans the local recordings directory for raw segment folders that were never
   * finalized into SQLite (e.g., due to an OS crash or forced quit mid-recording).
   */
  async listRecoverableSessions(): Promise<RecoverableSession[]> {
    let entries: string[];
    try {
      entries = await readdir(this.recordingsRoot);
    } catch {
      return [];
    }

    const recoverable: RecoverableSession[] = [];
    for (const dirName of entries) {
      if (this.db.hasRecording(dirName)) continue;
      const rawDir = path.join(this.recordingsRoot, dirName, 'raw');
      const segs = await this.listRawSegmentFiles(rawDir);
      if (segs.length === 0) continue;

      let totalSizeBytes = 0;
      let startedAt = Number.MAX_SAFE_INTEGER;
      for (const seg of segs) {
        const info = await stat(seg);
        totalSizeBytes += info.size;
        startedAt = Math.min(startedAt, Math.round(info.birthtimeMs || info.mtimeMs));
      }

      recoverable.push({
        sessionId: dirName,
        segmentCount: segs.length,
        totalSizeBytes,
        startedAt: startedAt === Number.MAX_SAFE_INTEGER ? Date.now() : startedAt,
      });
    }

    return recoverable.sort((a, b) => b.startedAt - a.startedAt);
  }

  async recoverSession(sessionId: string): Promise<LocalRecording> {
    return this.finalizeRecording(
      {
        sessionId,
        durationMs: 1000,
        width: 1280,
        height: 720,
        fps: 30,
      },
      { recovered: true }
    );
  }
}
