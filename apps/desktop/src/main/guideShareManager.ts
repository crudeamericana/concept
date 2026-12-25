import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  countVisibleSteps,
  type GuideDocument,
  type GuideShareInfo,
  type GuideStep,
  type LocalGuideSummary,
} from '@yarn/shared';
import type { DeviceAuthStore } from './deviceAuth.js';
import { prepareExportImages } from './guideExport.js';
import type { GuideManager } from './guideManager.js';
import type { LibraryDatabase } from './libraryDb.js';

export interface GuideShareResult {
  shareId: string;
  shareUrl: string;
  expiresAt: number | null;
  redactionsApplied: number;
  guide: LocalGuideSummary;
}

async function readApiError(res: Response): Promise<string> {
  const raw = await res.text().catch(() => res.statusText);
  try {
    const parsed = JSON.parse(raw) as { error?: string; message?: string };
    if (typeof parsed.error === 'string' && parsed.error.trim()) return parsed.error.trim();
    if (typeof parsed.message === 'string' && parsed.message.trim()) return parsed.message.trim();
  } catch {
    // Plain text fallback
  }
  return raw.trim() || res.statusText;
}

function sanitizeAssetName(filename: string, fallbackIndex: number): string {
  const base = path.basename(filename).toLowerCase();
  if (/^[a-z0-9._-]{1,64}$/.test(base) && !base.includes('..')) {
    return base;
  }
  const ext = path.extname(base);
  const safeExt = ['.png', '.webp', '.jpg', '.jpeg'].includes(ext) ? ext : '.png';
  return `step-${String(fallbackIndex).padStart(4, '0')}${safeExt}`;
}

/**
 * Publishes and unpublishes Guide Mode documents to Yarn's Cloudflare Worker API.
 * Strictly fail-closed: destructively redacted screenshots are generated locally
 * first, and raw OCR nearbyText + hidden low-confidence steps are stripped from
 * the uploaded manifest.json.
 */
export class GuideShareManager {
  constructor(
    private readonly libraryDb: LibraryDatabase,
    private readonly guideManager: GuideManager,
    private readonly deviceAuth: DeviceAuthStore,
    private readonly resourcesRoot?: string,
    private readonly fetchFn: typeof fetch = fetch
  ) {}

  async shareGuide(
    guideId: string,
    storageTier: 'free' | 'paid' = 'free'
  ): Promise<GuideShareResult> {
    const guide = await this.guideManager.get(guideId);
    if (!guide) {
      throw new Error(`Guide not found: ${guideId}`);
    }

    const guideDir = this.guideManager.getGuideDir(guideId);
    // 1. Destructively bake redactions/highlights/crops before any network call
    const { filePathMap, redactionsApplied } = await prepareExportImages(
      guide,
      guideDir,
      this.resourcesRoot
    );

    const [settings, deviceSecret, sessionToken] = await Promise.all([
      this.deviceAuth.getSettings(),
      this.deviceAuth.getDeviceHash(),
      this.deviceAuth.getSessionToken(),
    ]);
    const apiBase = settings.apiBaseUrl.replace(/\/+$/, '');
    const authHeaders: Record<string, string> = {
      'x-yarn-device-secret': deviceSecret,
      ...(sessionToken ? { authorization: `Bearer ${sessionToken}` } : {}),
    };

    const previousShareId = this.libraryDb.getGuideById(guideId)?.share?.shareId ?? null;

    // 2. Initialize hosted guide share
    const initRes = await this.fetchFn(`${apiBase}/api/v1/guides/init`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify({
        title: guide.title.trim() || 'Untitled Guide',
        summary: guide.summary.trim() || undefined,
        stepCount: countVisibleSteps(guide),
        storageTier,
      }),
    });

    if (!initRes.ok) {
      throw new Error(`Guide share init failed (${initRes.status}): ${await readApiError(initRes)}`);
    }

    const initData = (await initRes.json()) as {
      id: string;
      shareUrl: string;
      manifestUrl: string;
      uploadBaseUrl: string;
      expiresAt: number | null;
    };

    // 3. Upload each redacted screenshot asset
    const uploadedUrlByStepId: Record<string, string> = {};
    let thumbnailName: string | undefined;
    let imgIdx = 0;

    for (const [stepId, absPath] of Object.entries(filePathMap)) {
      imgIdx += 1;
      const assetName = sanitizeAssetName(absPath, imgIdx);
      const bytes = await readFile(absPath);

      const putRes = await this.fetchFn(`${initData.uploadBaseUrl}/${assetName}`, {
        method: 'PUT',
        headers: authHeaders,
        body: bytes,
      });

      if (!putRes.ok) {
        throw new Error(
          `Asset upload failed for ${assetName} (${putRes.status}): ${await readApiError(putRes)}`
        );
      }

      const uploaded = (await putRes.json()) as { url: string };
      uploadedUrlByStepId[stepId] = uploaded.url;
      if (!thumbnailName) {
        thumbnailName = assetName;
      }
    }

    // 4. Build privacy-sanitized manifest (no hidden steps, no raw nearbyText, no local file paths)
    const sanitizedSteps: GuideStep[] = guide.steps
      .filter((s) => !s.hiddenAsLowConfidence)
      .map((s) => {
        const remoteUrl = uploadedUrlByStepId[s.id];
        return {
          ...s,
          screenshot: s.screenshot && remoteUrl
            ? {
                ...s.screenshot,
                localPath: 'remote',
                afterLocalPath: undefined,
                remoteUrl,
                // Redactions are already destructively baked into the remote image
                redactions: [],
              }
            : undefined,
          evidence: {
            timestampMs: s.evidence.timestampMs,
            nearbyText: [],
            templateInstruction: s.evidence.templateInstruction,
          },
        };
      });

    const publicManifest: GuideDocument = {
      ...guide,
      id: initData.id,
      title: guide.title.trim() || 'Untitled Guide',
      redactionReviewCompleted: true,
      steps: sanitizedSteps,
    };

    const manifestRes = await this.fetchFn(`${initData.uploadBaseUrl}/manifest.json`, {
      method: 'PUT',
      headers: {
        'content-type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify(publicManifest),
    });

    if (!manifestRes.ok) {
      throw new Error(
        `Manifest upload failed (${manifestRes.status}): ${await readApiError(manifestRes)}`
      );
    }

    // 5. Finalize share
    const completeRes = await this.fetchFn(
      `${apiBase}/api/v1/guides/${encodeURIComponent(initData.id)}/complete`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...authHeaders,
        },
        body: JSON.stringify({ thumbnailName }),
      }
    );

    if (!completeRes.ok) {
      throw new Error(
        `Guide share finalize failed (${completeRes.status}): ${await readApiError(completeRes)}`
      );
    }

    const now = Date.now();
    const shareInfo: GuideShareInfo = {
      shareId: initData.id,
      storageTier,
      status: 'active',
      shareUrl: initData.shareUrl,
      expiresAt: initData.expiresAt,
      uploadedAt: now,
    };

    const updated = this.libraryDb.upsertGuideShare(guideId, {
      ...shareInfo,
      remotePrefix: `guides/${initData.id}`,
    });

    if (!updated) {
      throw new Error(`Failed to persist share metadata for guide ${guideId}`);
    }

    // Best-effort cleanup of superseded remote share after the new share is active and persisted
    if (previousShareId && previousShareId !== initData.id) {
      await this.fetchFn(
        `${apiBase}/api/v1/guides/${encodeURIComponent(previousShareId)}`,
        {
          method: 'DELETE',
          headers: authHeaders,
        }
      )
        .then((res) => res.body?.cancel().catch(() => undefined))
        .catch(() => undefined);
    }

    return {
      shareId: initData.id,
      shareUrl: initData.shareUrl,
      expiresAt: initData.expiresAt,
      redactionsApplied,
      guide: updated,
    };
  }

  async unpublishGuide(guideId: string): Promise<LocalGuideSummary | null> {
    const existing = this.libraryDb.getGuideById(guideId);
    if (!existing) return null;

    if (existing.share?.shareId) {
      const [settings, deviceSecret, sessionToken] = await Promise.all([
        this.deviceAuth.getSettings(),
        this.deviceAuth.getDeviceHash(),
        this.deviceAuth.getSessionToken(),
      ]);
      const apiBase = settings.apiBaseUrl.replace(/\/+$/, '');
      const delHeaders: Record<string, string> = {
        'x-yarn-device-secret': deviceSecret,
        ...(sessionToken ? { authorization: `Bearer ${sessionToken}` } : {}),
      };

      const delRes = await this.fetchFn(
        `${apiBase}/api/v1/guides/${encodeURIComponent(existing.share.shareId)}`,
        {
          method: 'DELETE',
          headers: delHeaders,
        }
      );

      if (!delRes.ok && delRes.status !== 404) {
        throw new Error(`Unpublish failed (${delRes.status}): ${await readApiError(delRes)}`);
      }
    }

    return this.libraryDb.deleteGuideShare(guideId);
  }
}
