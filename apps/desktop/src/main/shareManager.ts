import { randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import QRCode from 'qrcode';
import {
  remapTranscriptToEditedTimeline,
  type InitVideoResponse,
  type LocalRecording,
  type ShareProgressEvent,
  type ShareRecordingResult,
  type StorageTier,
  type UploadTarget,
} from '@yarn/shared';
import type { AiModelManager } from './aiModelManager.js';
import { readTranscript } from './aiRunner.js';
import { ByoS3Client } from './byoClient.js';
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

async function extractErrorText(res: Response): Promise<string> {
  const raw = await res.text().catch(() => res.statusText);
  try {
    const parsed = JSON.parse(raw) as { error?: string; message?: string };
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
  } catch {
    // Plain text error
  }
  return raw.trim() || res.statusText;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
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
        headers: {
          ...target.headers,
          'content-length': String(body.byteLength),
        },
        body: Buffer.from(body),
      });
      if (res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return;
      }
      const errText = await extractErrorText(res);
      lastErr = new Error(`Upload failed (${res.status}): ${errText}`);
      if (!isRetryableStatus(res.status)) break;
    } catch (err) {
      lastErr = err;
    }
    if (attempt < maxAttempts) {
      await new Promise((r) => setTimeout(r, 300 * attempt));
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('Upload failed after retries');
}

async function putFileWithRetry(
  fetchImpl: FetchLike,
  target: UploadTarget,
  filePath: string,
  sizeBytes: number,
  maxAttempts = 3
): Promise<void> {
  // For custom mock fetchImpl in tests, fall back to buffer payload
  if (fetchImpl !== fetch) {
    const bytes = await readFile(filePath);
    await putWithRetry(fetchImpl, target, bytes, maxAttempts);
    return;
  }

  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const stream = Readable.toWeb(createReadStream(filePath)) as unknown as BodyInit;
      const init: RequestInit & { duplex: 'half' } = {
        method: target.method,
        headers: {
          ...target.headers,
          'content-length': String(sizeBytes),
        },
        body: stream,
        duplex: 'half',
      };
      const res = await fetchImpl(target.url, init);
      if (res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return;
      }
      const errText = await extractErrorText(res);
      lastErr = new Error(`Upload failed (${res.status}): ${errText}`);
      if (!isRetryableStatus(res.status)) break;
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
    const rec = this.db.getRecordingById(recordingId);
    if (!rec) {
      throw new Error(`Recording ${recordingId} not found in local library`);
    }

    const emit = (evt: Omit<ShareProgressEvent, 'recordingId'>) => {
      onProgress?.({ recordingId, ...evt });
    };

    const prevShare = rec.share;
    const prevRemoteKey = this.db.getShareRemoteKey(rec.id);
    const tempExportPath = path.join(rec.localDir, `export-${randomBytes(4).toString('hex')}.mp4`);
    let markedUploading = false;

    try {
      // 1. Apply non-destructive project.json EDL (trim, cuts, speed, audio cleanup) and export faststart MP4
      emit({ stage: 'exporting', percent: 10, message: `Exporting edited ${storageTier} faststart MP4…` });
      const edl = await readProjectEdl(rec.localDir, rec.durationMs);
      const rawTranscript = await readTranscript(rec.localDir);
      const editedTranscript = rawTranscript
        ? remapTranscriptToEditedTimeline(rawTranscript, edl)
        : null;
      const rnnoiseModelPath = this.aiModels?.getFirstInstalledByKind('denoise')?.localPath ?? null;

      const exported = await exportEdlToFaststartMp4({
        inputPath: rec.mediaPath,
        outputPath: tempExportPath,
        edl,
        storageTier,
        fps: rec.fps,
        resourcesRoot: this.resourcesRoot,
        rnnoiseModelPath,
      });

      const exportedSizeBytes = (await stat(exported.outputPath)).size;
      const exportedWidth = Math.max(160, exported.width ?? rec.width);
      const exportedHeight = Math.max(120, exported.height ?? rec.height);

      const [deviceHash, sessionToken, settings] = await Promise.all([
        this.auth.getDeviceHash(),
        this.auth.getSessionToken(),
        this.auth.getSettings(),
      ]);
      const apiBase = settings.apiBaseUrl.replace(/\/+$/, '');

      const existingVideoId =
        rec.share &&
        (rec.share.status === 'active' ||
          rec.share.status === 'expiring_soon' ||
          rec.share.status === 'expired' ||
          rec.share.status === 'uploading')
          ? rec.share.shareId
          : undefined;

      const authHeaders: Record<string, string> = {
        'content-type': 'application/json',
        'x-device-hash': deviceHash,
      };
      if (sessionToken) {
        authHeaders.authorization = `Bearer ${sessionToken}`;
      }

      // -----------------------------------------------------------------------
      // Path A: BYO Storage — bytes stream directly to user's S3/R2/B2 ($0 operator cost)
      // -----------------------------------------------------------------------
      if (storageTier === 'byo') {
        const byoConfig = await this.auth.getByoCredentials();
        if (!byoConfig) {
          throw new Error('BYO storage is not configured yet. Open Storage & Plan to connect your R2 or S3 bucket.');
        }

        const client = new ByoS3Client(byoConfig, this.fetchImpl);
        const token = randomBytes(8).toString('hex');
        const baseName = `${rec.id}-${token}`;

        let thumbnailUrl: string | undefined;
        if (rec.thumbnailPath) {
          emit({ stage: 'uploading_thumbnail', percent: 35, message: 'Uploading thumbnail to your BYO bucket…' });
          try {
            const thumbBytes = await readFile(rec.thumbnailPath);
            if (thumbBytes.byteLength > 0) {
              const res = await client.putObject(`${baseName}.jpg`, thumbBytes, 'image/jpeg');
              thumbnailUrl = res.publicUrl;
            }
          } catch {
            // Non-fatal thumbnail upload failure
          }
        }

        let transcriptUrl: string | undefined;
        if (editedTranscript && editedTranscript.words.length > 0) {
          try {
            const trBytes = Buffer.from(JSON.stringify(editedTranscript), 'utf8');
            const res = await client.putObject(`${baseName}.json`, trBytes, 'application/json');
            transcriptUrl = res.publicUrl;
          } catch {
            // Non-fatal transcript upload failure
          }
        }

        emit({ stage: 'uploading_video', percent: 55, message: 'Uploading video directly to your BYO bucket…' });
        const uploadedVideo = await client.putFile(`${baseName}.mp4`, exported.outputPath, 'video/mp4');

        emit({ stage: 'completing', percent: 90, message: 'Registering permanent BYO share link…' });
        const regRes = await this.fetchImpl(`${apiBase}/api/v1/videos/register-byo`, {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            title: rec.title,
            durationMs: exported.durationMs || rec.durationMs,
            width: exportedWidth,
            height: exportedHeight,
            sizeBytes: exportedSizeBytes,
            mediaUrl: uploadedVideo.publicUrl,
            thumbnailUrl,
            transcriptUrl,
            existingVideoId,
          }),
        });

        if (!regRes.ok) {
          const msg = await extractErrorText(regRes);
          throw new Error(`BYO link registration failed (${regRes.status}): ${msg}`);
        }

        const regData = (await regRes.json()) as { id: string; shareUrl: string };
        const updated = this.db.upsertShare(rec.id, {
          shareId: regData.id,
          storageTier: 'byo',
          status: 'active',
          shareUrl: regData.shareUrl,
          mediaUrl: uploadedVideo.publicUrl,
          expiresAt: null,
          uploadedAt: Date.now(),
          remoteKey: uploadedVideo.objectKey,
        });

        const qrSvg = await generateQrSvg(regData.shareUrl);
        emit({
          stage: 'done',
          percent: 100,
          shareUrl: regData.shareUrl,
          message: 'Permanent BYO link live!',
        });

        return {
          recording: updated ?? rec,
          shareUrl: regData.shareUrl,
          qrSvg,
        };
      }

      // -----------------------------------------------------------------------
      // Path B: Hosted Free (45d, 1080p) or Paid ($10/mo, Permanent 2K) on R2
      // -----------------------------------------------------------------------
      emit({ stage: 'initializing', percent: 30, message: 'Creating instant share link…' });
      const initRes = await this.fetchImpl(`${apiBase}/api/v1/videos/init`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          title: rec.title,
          durationMs: exported.durationMs || rec.durationMs,
          width: exportedWidth,
          height: exportedHeight,
          sizeBytes: exportedSizeBytes,
          storageTier,
          hasTranscript: editedTranscript !== null && editedTranscript.words.length > 0,
          existingVideoId,
        }),
      });

      if (!initRes.ok) {
        const msg = await extractErrorText(initRes);
        throw new Error(`Share init failed (${initRes.status}): ${msg}`);
      }

      const initData = (await initRes.json()) as InitVideoResponse;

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
      markedUploading = true;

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
          // Non-fatal
        }
      }

      let uploadedTranscript = false;
      if (editedTranscript && editedTranscript.words.length > 0 && initData.uploadTargets.transcript) {
        try {
          const transcriptBytes = Buffer.from(JSON.stringify(editedTranscript), 'utf8');
          await putWithRetry(this.fetchImpl, initData.uploadTargets.transcript, transcriptBytes);
          uploadedTranscript = true;
        } catch {
          // Non-fatal
        }
      }

      emit({
        stage: 'uploading_video',
        percent: 55,
        shareUrl: initData.shareUrl,
        message: 'Uploading video…',
      });
      await putFileWithRetry(
        this.fetchImpl,
        initData.uploadTargets.video,
        exported.outputPath,
        exportedSizeBytes
      );

      emit({
        stage: 'completing',
        percent: 90,
        shareUrl: initData.shareUrl,
        message: 'Verifying upload…',
      });
      const completeRes = await this.fetchImpl(
        `${apiBase}/api/v1/videos/${initData.id}/complete`,
        {
          method: 'POST',
          headers: authHeaders,
          body: JSON.stringify({
            actualSizeBytes: exportedSizeBytes,
            hasThumbnail: uploadedThumb,
            hasTranscript: uploadedTranscript,
          }),
        }
      );

      if (!completeRes.ok) {
        const msg = await extractErrorText(completeRes);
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
      markedUploading = false;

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
      // Never leave local DB stuck in 'uploading' after a failed share attempt
      if (markedUploading) {
        if (prevShare) {
          this.db.upsertShare(rec.id, { ...prevShare, remoteKey: prevRemoteKey });
        } else {
          this.db.deleteShare(rec.id);
        }
      }
      emit({
        stage: 'error',
        percent: 0,
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      await rm(tempExportPath, { force: true }).catch(() => undefined);
    }
  }

  async unpublishRecording(recordingId: string): Promise<LocalRecording | null> {
    const rec = this.db.getRecordingById(recordingId);
    if (!rec || !rec.share) return rec;

    const remoteKey = this.db.getShareRemoteKey(rec.id);
    const [deviceHash, sessionToken, settings] = await Promise.all([
      this.auth.getDeviceHash(),
      this.auth.getSessionToken(),
      this.auth.getSettings(),
    ]);
    const apiBase = settings.apiBaseUrl.replace(/\/+$/, '');

    const headers: Record<string, string> = { 'x-device-hash': deviceHash };
    if (sessionToken) headers.authorization = `Bearer ${sessionToken}`;

    const res = await this.fetchImpl(
      `${apiBase}/api/v1/videos/${encodeURIComponent(rec.share.shareId)}`,
      { method: 'DELETE', headers }
    );

    if (!res.ok && res.status !== 404) {
      const msg = await extractErrorText(res);
      throw new Error(`Unpublish failed (${res.status}): ${msg}`);
    }

    // Best-effort cleanup of user's BYO bucket objects when unpublishing a BYO share
    if (rec.share.storageTier === 'byo' && remoteKey) {
      try {
        const byoConfig = await this.auth.getByoCredentials();
        if (byoConfig) {
          const client = new ByoS3Client(byoConfig, this.fetchImpl);
          const keysToDelete = [remoteKey];
          if (remoteKey.endsWith('.mp4')) {
            const stem = remoteKey.slice(0, -4);
            keysToDelete.push(`${stem}.jpg`, `${stem}.json`);
          }
          await Promise.allSettled(keysToDelete.map((key) => client.deleteObject(key)));
        }
      } catch {
        // Non-fatal BYO object cleanup failure
      }
    }

    return this.db.upsertShare(rec.id, {
      ...rec.share,
      status: 'deleted',
    });
  }
}
