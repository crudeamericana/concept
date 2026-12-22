import { createHash } from 'node:crypto';
import { appendFile, mkdir, readdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type {
  FinalizeRecordingInput,
  LocalRecording,
  ProjectEdl,
  RecoverableSession,
} from '@yarn/shared';
import { concatenateSegmentsToMasterMp4, extractThumbnailJpg } from './ffmpeg.js';
import type { LibraryDatabase } from './libraryDb.js';

function sanitizeSessionId(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(trimmed)) {
    throw new Error('Invalid recording sessionId');
  }
  return trimmed;
}

function defaultRecordingTitle(timestampMs: number, recovered = false): string {
  const d = new Date(timestampMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return recovered ? `Recovered Recording — ${stamp}` : `Recording — ${stamp}`;
}

function segmentOrderKey(fileName: string): number {
  const match = /^segment-(\d+)\./i.exec(fileName);
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER;
}

export class RecordingManager {
  private readonly writeQueues = new Map<string, Promise<void>>();
  private readonly activeSessions = new Set<string>();
  private readonly finalizingSessions = new Map<string, Promise<LocalRecording>>();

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

  private async drainSessionWrites(safeId: string): Promise<void> {
    const pending = this.writeQueues.get(safeId);
    if (pending) {
      await pending.catch(() => undefined);
    }
  }

  /**
   * Appends a chunk to a specific recording segment file (`raw/segment-000.webm`, etc.).
   * Serialized per session to preserve exact WebM cluster byte ordering across concurrent IPC calls.
   */
  async appendSegmentChunk(
    sessionId: string,
    segmentIndex: number,
    data: Uint8Array,
    extension: 'webm' | 'mkv' = 'webm'
  ): Promise<string> {
    if (!Number.isInteger(segmentIndex) || segmentIndex < 0) {
      throw new Error('Invalid segmentIndex');
    }
    const { safeId, rawDir } = this.getSessionPaths(sessionId);
    const padded = String(segmentIndex).padStart(3, '0');
    const segPath = path.join(rawDir, `segment-${padded}.${extension}`);
    const payload = Buffer.from(data);

    if (payload.byteLength > 0) {
      this.activeSessions.add(safeId);
    }
    const prev = this.writeQueues.get(safeId) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(async () => {
        await mkdir(rawDir, { recursive: true });
        await appendFile(segPath, payload);
      });

    this.writeQueues.set(safeId, run);
    try {
      await run;
      return segPath;
    } finally {
      if (this.writeQueues.get(safeId) === run) {
        this.writeQueues.delete(safeId);
      }
    }
  }

  clearActiveSessions(): void {
    this.activeSessions.clear();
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
      .sort((a, b) => {
        const diff = segmentOrderKey(a) - segmentOrderKey(b);
        return diff !== 0 ? diff : a.localeCompare(b);
      });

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

    const inFlight = this.finalizingSessions.get(safeId);
    if (inFlight) return inFlight;

    const work = (async () => {
      await this.drainSessionWrites(safeId);

      const segments = await this.listRawSegmentFiles(rawDir);
      if (segments.length === 0) {
        throw new Error(`No recorded segments found for session ${safeId}`);
      }

      let concatRes;
      try {
        concatRes = await concatenateSegmentsToMasterMp4(
          segments,
          masterPath,
          this.resourcesRoot
        );
      } catch (err) {
        // On crash recovery, if the trailing segment was truncated mid-write, salvage intact earlier segments
        if (options?.recovered && segments.length > 1) {
          concatRes = await concatenateSegmentsToMasterMp4(
            segments.slice(0, -1),
            masterPath,
            this.resourcesRoot
          );
        } else {
          throw err;
        }
      }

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

      const title = input.title?.trim().slice(0, 160) || defaultRecordingTitle(now, options?.recovered);

      const saved = this.db.insertRecording({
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

      // Reclaim raw segment storage now that master.mp4 is finalized and persisted in SQLite
      await rm(rawDir, { recursive: true, force: true }).catch(() => undefined);
      return saved;
    })();

    this.finalizingSessions.set(safeId, work);
    try {
      return await work;
    } finally {
      this.finalizingSessions.delete(safeId);
      this.activeSessions.delete(safeId);
    }
  }

  async discardSession(sessionId: string): Promise<void> {
    const { safeId, sessionDir } = this.getSessionPaths(sessionId);
    this.activeSessions.delete(safeId);
    await this.drainSessionWrites(safeId);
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
      if (
        this.activeSessions.has(dirName) ||
        this.finalizingSessions.has(dirName) ||
        this.db.hasRecording(dirName)
      ) {
        continue;
      }
      const rawDir = path.join(this.recordingsRoot, dirName, 'raw');
      const segs = await this.listRawSegmentFiles(rawDir);
      if (segs.length === 0) continue;

      let totalSizeBytes = 0;
      let startedAt = Number.MAX_SAFE_INTEGER;
      let validCount = 0;
      for (const seg of segs) {
        try {
          const info = await stat(seg);
          totalSizeBytes += info.size;
          startedAt = Math.min(startedAt, Math.round(info.birthtimeMs || info.mtimeMs));
          validCount++;
        } catch {
          // Segment disappeared while scanning
        }
      }
      if (validCount === 0) continue;

      recoverable.push({
        sessionId: dirName,
        segmentCount: validCount,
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
