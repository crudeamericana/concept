import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import QRCode from 'qrcode';
import {
  remapTranscriptToEditedTimeline,
  type InitVideoResponse,
  type LocalRecording,
  type ShareProgressEvent,
  type ShareRecordingResult,
  type StorageTier,
  type UploadTarget,
} from '@freeloom/shared';
import type { AiModelManager } from './aiModelManager.js';
import { readTranscript } from './aiRunner.js';
import type { DeviceAuthStore } from './deviceAuth.js';
import { exportEdlToFaststartMp4, readProjectEdl } from './edlExport.js';
import type { LibraryDatabase } from './libraryDb.js';

type FetchLike = typeof fetch;

export async function generateQrSvg(url: string): Promise<string> {
  return QRCode.toString(url, {
    type: 'svg',
    margin: 1,
    width: 220,
    color: { dark: '#111827', light: '#ffffff' },
  });
}

async function putWithRetry(
  fetchImpl: FetchLike,
  target: UploadTarget,
  body: Uint8Array,
  maxAttempts = 3
): Promise<void> {
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const res = await fetchImpl(target.url, {
        method: target.method,
        headers: target.headers,
        body: Buffer.from(body),
      });
      if (res.ok) return;
      const errText = await res.text().catch(() => '');
      lastErr = new Error(`Upload failed (${res.status}): ${errText}`);
      // Do not retry 4xx client/cap errors
      if (res.status >= 400 && res.status < 500) break;
    } catch (err) {
      lastErr = err;
    }
    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, 300 * attempt));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Upload failed after retries');
}

export class ShareManager {
  constructor(
    private readonly db: LibraryDatabase,
    private readonly auth: DeviceAuthStore,
    private readonly resourcesRoot?: string,
    private readonly fetchImpl: FetchLike = fetch,
    private readonly aiModels?: AiModelManager
  ) {}

  async shareRecording(
    recordingId: string,
    storageTier: StorageTier,
    onProgress?: (evt: ShareProgressEvent) => void
  ): Promise<ShareRecordingResult> {
    if (storageTier === 'byo') {
      throw new Error('BYO S3/R2 direct upload arrives in Phase 5');
    }

    const rec = this.db.getRecordingById(recordingId);
    if (!rec) {
      throw new Error(`Recording ${recordingId} not found in local library`);
    }

    const emit = (evt: Omit<ShareProgressEvent, 'recordingId'>) => {
      onProgress?.({ recordingId, ...evt });
    };

    try {
      // 1. Apply non-destructive project.json EDL (trim, cuts, speed, audio cleanup) and export faststart MP4
      emit({ stage: 'exporting', percent: 10, message: `Exporting edited ${storageTier} faststart MP4…` });
      const edl = await readProjectEdl(rec.localDir, rec.durationMs);
      const rawTranscript = await readTranscript(rec.localDir);
      const editedTranscript = rawTranscript
        ? remapTranscriptToEditedTimeline(rawTranscript, edl)
        : null;
      const rnnoiseModelPath = this.aiModels?.getFirstInstalledByKind('denoise')?.localPath ?? null;

      const exportPath = path.join(rec.localDir, 'export.mp4');
      const exported = await exportEdlToFaststartMp4({
        inputPath: rec.mediaPath,
        outputPath: exportPath,
        edl,
        storageTier,
        fps: rec.fps,
        resourcesRoot: this.resourcesRoot,
        rnnoiseModelPath,
      });

      // 2. Call POST /api/v1/videos/init (reuses existing shareId when restoring expired links)
      emit({ stage: 'initializing', percent: 30, message: 'Creating instant share link…' });
      const [deviceHash, settings] = await Promise.all([
        this.auth.getDeviceHash(),
        this.auth.getSettings(),
      ]);

      const existingVideoId =
        rec.share && (rec.share.status === 'expired' || rec.share.status === 'active')
          ? rec.share.shareId
          : undefined;

      const initRes = await this.fetchImpl(`${settings.apiBaseUrl}/api/v1/videos/init`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-device-hash': deviceHash,
        },
        body: JSON.stringify({
          title: rec.title,
          durationMs: exported.durationMs || rec.durationMs,
          width: rec.width,
          height: storageTier === 'free' ? Math.min(rec.height, 1080) : Math.min(rec.height, 1440),
          sizeBytes: exported.sizeBytes,
          storageTier,
          hasTranscript: editedTranscript !== null && editedTranscript.words.length > 0,
          existingVideoId,
        }),
      });

      if (!initRes.ok) {
        const msg = await initRes.text().catch(() => initRes.statusText);
        throw new Error(`Share init failed (${initRes.status}): ${msg}`);
      }

      const initData = (await initRes.json()) as InitVideoResponse;

      // Persist uploading status immediately so instant link is visible right away
      this.db.upsertShare(rec.id, {
        shareId: initData.id,
        storageTier,
        status: 'uploading',
        shareUrl: initData.shareUrl,
        mediaUrl: initData.mediaUrl,
        expiresAt: initData.expiresAt,
        uploadedAt: Date.now(),
        remoteKey: initData.objectKey,
      });

      // 3. Upload thumbnail first for fast Slack/Discord/GitHub unfurls
      let uploadedThumb = false;
      if (rec.thumbnailPath) {
        emit({
          stage: 'uploading_thumbnail',
          percent: 42,
          shareUrl: initData.shareUrl,
          message: 'Uploading preview thumbnail…',
        });
        try {
          const thumbBytes = await readFile(rec.thumbnailPath);
          if (thumbBytes.byteLength > 0) {
            await putWithRetry(this.fetchImpl, initData.uploadTargets.thumbnail, thumbBytes);
            uploadedThumb = true;
          }
        } catch {
          // Non-fatal: proceed with video upload even if thumbnail fails
        }
      }

      // 3b. Upload EDL-remapped transcript.json if present
      let uploadedTranscript = false;
      if (editedTranscript && editedTranscript.words.length > 0 && initData.uploadTargets.transcript) {
        try {
          const transcriptBytes = Buffer.from(JSON.stringify(editedTranscript), 'utf8');
          await putWithRetry(this.fetchImpl, initData.uploadTargets.transcript, transcriptBytes);
          uploadedTranscript = true;
        } catch {
          // Non-fatal: video remains shareable even if transcript upload fails
        }
      }

      // 4. Upload video MP4
      emit({
        stage: 'uploading_video',
        percent: 55,
        shareUrl: initData.shareUrl,
        message: 'Uploading video…',
      });
      const videoBytes = await readFile(exported.outputPath);
      await putWithRetry(this.fetchImpl, initData.uploadTargets.video, videoBytes);

      // 5. Finalize on backend (triggers server-side R2 HEAD size check)
      emit({
        stage: 'completing',
        percent: 90,
        shareUrl: initData.shareUrl,
        message: 'Verifying upload…',
      });
      const completeRes = await this.fetchImpl(
        `${settings.apiBaseUrl}/api/v1/videos/${initData.id}/complete`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-device-hash': deviceHash,
          },
          body: JSON.stringify({
            actualSizeBytes: (await stat(exported.outputPath)).size,
            hasThumbnail: uploadedThumb,
            hasTranscript: uploadedTranscript,
          }),
        }
      );

      if (!completeRes.ok) {
        const msg = await completeRes.text().catch(() => completeRes.statusText);
        throw new Error(`Share completion failed (${completeRes.status}): ${msg}`);
      }

      const updated = this.db.upsertShare(rec.id, {
        shareId: initData.id,
        storageTier,
        status: 'active',
        shareUrl: initData.shareUrl,
        mediaUrl: initData.mediaUrl,
        expiresAt: initData.expiresAt,
        uploadedAt: Date.now(),
        remoteKey: initData.objectKey,
      });

      const qrSvg = await generateQrSvg(initData.shareUrl);
      emit({
        stage: 'done',
        percent: 100,
        shareUrl: initData.shareUrl,
        message: 'Link live and ready to share!',
      });

      return {
        recording: updated ?? rec,
        shareUrl: initData.shareUrl,
        qrSvg,
      };
    } catch (err) {
      emit({
        stage: 'error',
        percent: 0,
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }
  }

  async unpublishRecording(recordingId: string): Promise<LocalRecording | null> {
    const rec = this.db.getRecordingById(recordingId);
    if (!rec || !rec.share) return rec;

    const [deviceHash, settings] = await Promise.all([
      this.auth.getDeviceHash(),
      this.auth.getSettings(),
    ]);

    const res = await this.fetchImpl(
      `${settings.apiBaseUrl}/api/v1/videos/${encodeURIComponent(rec.share.shareId)}`,
      {
        method: 'DELETE',
        headers: { 'x-device-hash': deviceHash },
      }
    );

    // Treat 404 as already removed remotely
    if (!res.ok && res.status !== 404) {
      const msg = await res.text().catch(() => res.statusText);
      throw new Error(`Unpublish failed (${res.status}): ${msg}`);
    }

    return this.db.upsertShare(rec.id, {
      ...rec.share,
      status: 'deleted',
    });
  }
}
