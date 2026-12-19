import type { UpdateCheckResult } from '@freeloom/shared';

type FetchLike = typeof fetch;

const DEFAULT_RELEASE_REPO =
  process.env.FREELOOM_RELEASE_REPO?.trim() || 'crudeamericana/concept';

function parseSemver(version: string): [number, number, number] {
  const clean = version.trim().replace(/^v/i, '').split('-')[0] ?? '0.0.0';
  const [major = 0, minor = 0, patch = 0] = clean.split('.').map((n) => {
    const parsed = Number(n);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
  });
  return [major, minor, patch];
}

/**
 * Returns >0 if `a > b`, 0 if equal, <0 if `a < b`.
 */
export function compareSemver(a: string, b: string): number {
  const [aMaj, aMin, aPat] = parseSemver(a);
  const [bMaj, bMin, bPat] = parseSemver(b);
  if (aMaj !== bMaj) return aMaj - bMaj;
  if (aMin !== bMin) return aMin - bMin;
  return aPat - bPat;
}

interface GitHubLatestRelease {
  tag_name?: string;
  html_url?: string;
  draft?: boolean;
  prerelease?: boolean;
}

/**
 * Lightweight, privacy-friendly update checker against GitHub Releases.
 * Never transmits user telemetry; degrades gracefully when offline or before first release tag.
 */
export async function checkForAppUpdate(
  currentVersion: string,
  repoSlug: string = DEFAULT_RELEASE_REPO,
  fetchImpl: FetchLike = fetch
): Promise<UpdateCheckResult> {
  const checkedAt = Date.now();
  try {
    const res = await fetchImpl(`https://api.github.com/repos/${repoSlug}/releases/latest`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `FreeLoomDesktop/${currentVersion}`,
      },
    });

    if (res.status === 404) {
      return {
        currentVersion,
        latestVersion: currentVersion,
        updateAvailable: false,
        releaseUrl: `https://github.com/${repoSlug}/releases`,
        checkedAt,
      };
    }

    if (!res.ok) {
      return {
        currentVersion,
        latestVersion: null,
        updateAvailable: false,
        releaseUrl: null,
        checkedAt,
        error: `Update check failed (${res.status})`,
      };
    }

    const data = (await res.json()) as GitHubLatestRelease;
    if (data.draft || data.prerelease || !data.tag_name) {
      return {
        currentVersion,
        latestVersion: currentVersion,
        updateAvailable: false,
        releaseUrl: data.html_url ?? null,
        checkedAt,
      };
    }

    const latestVersion = data.tag_name.replace(/^v/i, '');
    return {
      currentVersion,
      latestVersion,
      updateAvailable: compareSemver(latestVersion, currentVersion) > 0,
      releaseUrl: data.html_url ?? `https://github.com/${repoSlug}/releases/tag/${data.tag_name}`,
      checkedAt,
    };
  } catch (err) {
    return {
      currentVersion,
      latestVersion: null,
      updateAvailable: false,
      releaseUrl: null,
      checkedAt,
      error: err instanceof Error ? err.message : 'Unable to check for updates',
    };
  }
}
