import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  AI_MODEL_CATALOG,
  type AiModelCatalogEntry,
  type AiModelDownloadProgress,
  type AiModelKind,
  type AiModelStatus,
  type InstalledAiModel,
} from '@yarn/shared';
import type { LibraryDatabase } from './libraryDb.js';

type FetchLike = typeof fetch;

/**
 * Manages opt-in downloads, SHA-256 verification, cancellation, and removal of
 * free/open on-device AI models under `<userData>/models/`.
 */
export class AiModelManager {
  private readonly activeDownloads = new Map<string, AbortController>();

  constructor(
    private readonly modelsRoot: string,
    private readonly db: LibraryDatabase,
    private readonly catalog: readonly AiModelCatalogEntry[] = AI_MODEL_CATALOG,
    private readonly fetchImpl: FetchLike = fetch
  ) {}

  listModels(): AiModelStatus[] {
    const installedById = new Map<string, InstalledAiModel>();
    for (const row of this.db.listInstalledAiModels()) {
      if (existsSync(row.localPath)) {
        installedById.set(row.modelId, row);
      }
    }

    return this.catalog.map((entry) => {
      const info = installedById.get(entry.id) ?? null;
      return {
        ...entry,
        installed: info !== null,
        installedInfo: info,
      };
    });
  }

  getInstalledPath(modelId: string): string | null {
    const row = this.db.getInstalledAiModel(modelId);
    if (!row || !existsSync(row.localPath)) return null;
    return row.localPath;
  }

  getFirstInstalledByKind(kind: AiModelKind): InstalledAiModel | null {
    for (const row of this.db.listInstalledAiModels()) {
      if (row.kind === kind && existsSync(row.localPath)) {
        return row;
      }
    }
    return null;
  }

  cancelDownload(modelId: string): void {
    const controller = this.activeDownloads.get(modelId);
    if (controller) {
      controller.abort();
      this.activeDownloads.delete(modelId);
    }
  }

  abortAllDownloads(): void {
    for (const controller of this.activeDownloads.values()) {
      controller.abort();
    }
    this.activeDownloads.clear();
  }

  async downloadModel(
    modelId: string,
    onProgress?: (event: AiModelDownloadProgress) => void
  ): Promise<AiModelStatus> {
    const entry = this.catalog.find((m) => m.id === modelId);
    if (!entry) {
      throw new Error(`Unknown AI model: ${modelId}`);
    }

    if (this.activeDownloads.has(modelId)) {
      throw new Error(`Download already in progress for ${modelId}`);
    }

    await mkdir(this.modelsRoot, { recursive: true });
    const finalPath = path.join(this.modelsRoot, entry.filename);
    const partPath = `${finalPath}.${randomBytes(4).toString('hex')}.part`;

    const controller = new AbortController();
    this.activeDownloads.set(modelId, controller);

    const emit = (evt: Omit<AiModelDownloadProgress, 'modelId'>) => {
      onProgress?.({ modelId, ...evt });
    };

    try {
      emit({
        stage: 'downloading',
        downloadedBytes: 0,
        totalBytes: entry.approxSizeBytes,
        percent: 0,
        message: `Downloading ${entry.name}…`,
      });

      const res = await this.fetchImpl(entry.downloadUrl, {
        method: 'GET',
        signal: controller.signal,
      });

      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new Error(`Model download failed (${res.status} ${res.statusText})`);
      }

      const contentEncoding = res.headers.get('content-encoding');
      const contentLen = Number(res.headers.get('content-length'));
      const expectedExactBytes =
        !contentEncoding && Number.isFinite(contentLen) && contentLen > 0 ? contentLen : null;
      const totalBytes = expectedExactBytes ?? entry.approxSizeBytes;
      const hash = createHash('sha256');
      let downloadedBytes = 0;
      let lastEmitAt = 0;

      if (res.body) {
        const meter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            if (chunk.byteLength > 0) {
              hash.update(chunk);
              downloadedBytes += chunk.byteLength;
              const now = Date.now();
              if (now - lastEmitAt >= 100) {
                lastEmitAt = now;
                const denom = Math.max(totalBytes, downloadedBytes);
                emit({
                  stage: 'downloading',
                  downloadedBytes,
                  totalBytes: denom,
                  percent: Math.min(98, Math.round((downloadedBytes / denom) * 100)),
                });
              }
            }
            callback(null, chunk);
          },
        });

        await pipeline(
          Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream),
          meter,
          createWriteStream(partPath),
          { signal: controller.signal }
        );
      } else {
        const buf = new Uint8Array(await res.arrayBuffer());
        hash.update(buf);
        downloadedBytes = buf.byteLength;
        await writeFile(partPath, buf);
      }

      if (downloadedBytes <= 0) {
        throw new Error(`Downloaded model file for ${entry.id} was empty`);
      }
      if (expectedExactBytes !== null && downloadedBytes !== expectedExactBytes) {
        throw new Error(
          `Incomplete download for ${entry.id}: expected ${expectedExactBytes} bytes, got ${downloadedBytes}`
        );
      }

      emit({
        stage: 'verifying',
        downloadedBytes,
        totalBytes: downloadedBytes,
        percent: 99,
        message: 'Verifying SHA-256 checksum…',
      });

      const digest = hash.digest('hex');
      if (entry.expectedSha256 && entry.expectedSha256.toLowerCase() !== digest.toLowerCase()) {
        await rm(partPath, { force: true });
        throw new Error(
          `SHA-256 checksum mismatch for ${entry.id}: expected ${entry.expectedSha256}, got ${digest}`
        );
      }

      await rename(partPath, finalPath);
      const info = await stat(finalPath);
      const installedRecord = this.db.upsertAiModel({
        modelId: entry.id,
        kind: entry.kind,
        version: entry.version,
        sha256: digest,
        localPath: finalPath,
        sizeBytes: info.size,
        installedAt: Date.now(),
      });

      emit({
        stage: 'done',
        downloadedBytes: info.size,
        totalBytes: info.size,
        percent: 100,
        message: `${entry.name} ready offline.`,
      });

      return {
        ...entry,
        installed: true,
        installedInfo: installedRecord,
      };
    } catch (err) {
      await rm(partPath, { force: true }).catch(() => undefined);
      const isAbort =
        controller.signal.aborted || (err instanceof Error && err.name === 'AbortError');
      emit({
        stage: isAbort ? 'canceled' : 'error',
        downloadedBytes: 0,
        totalBytes: entry.approxSizeBytes,
        percent: 0,
        message: isAbort
          ? 'Download canceled.'
          : err instanceof Error
            ? err.message
            : String(err),
      });
      throw err;
    } finally {
      if (this.activeDownloads.get(modelId) === controller) {
        this.activeDownloads.delete(modelId);
      }
    }
  }

  async uninstallModel(modelId: string): Promise<boolean> {
    this.cancelDownload(modelId);
    const installed = this.db.getInstalledAiModel(modelId);
    if (!installed) return false;
    await rm(installed.localPath, { force: true }).catch(() => undefined);
    return this.db.deleteAiModel(modelId);
  }
}
