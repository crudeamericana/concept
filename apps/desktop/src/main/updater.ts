import type { UpdateCheckResult } from '@yarn/shared';

type FetchLike = typeof fetch;

const DEFAULT_RELEASE_REPO =
  process.env.YARN_RELEASE_REPO?.trim() || 'crudeamericana/concept';

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(version: string): ParsedSemver {
  const withoutBuild = version.trim().replace(/^v/i, '').split('+')[0] ?? '0.0.0';
  const dashIdx = withoutBuild.indexOf('-');
  const core = dashIdx === -1 ? withoutBuild : withoutBuild.slice(0, dashIdx);
  const preStr = dashIdx === -1 ? '' : withoutBuild.slice(dashIdx + 1);
  const [major = 0, minor = 0, patch = 0] = core.split('.').map((n) => {
    const parsed = Number(n);
    return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : 0;
  });
  const prerelease = preStr ? preStr.split('.').filter(Boolean) : [];
  return { major, minor, patch, prerelease };
}

/**
 * Returns >0 if `a > b`, 0 if equal, <0 if `a < b` (SemVer 2.0.0 including prerelease precedence).
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;

  // Release without prerelease takes precedence over prerelease (1.0.0 > 1.0.0-beta.1)
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;

  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const idA = pa.prerelease[i];
    const idB = pb.prerelease[i];
    if (idA === undefined) return -1;
    if (idB === undefined) return 1;
    if (idA === idB) continue;

    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) return Number(idA) - Number(idB);
    if (numA) return -1;
    if (numB) return 1;
    return idA < idB ? -1 : 1;
  }
  return 0;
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
        'User-Agent': `YarnDesktop/${currentVersion}`,
      },
      signal: AbortSignal.timeout(10_000),
    });

    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      return {
        currentVersion,
        latestVersion: currentVersion,
        updateAvailable: false,
        releaseUrl: `https://github.com/${repoSlug}/releases`,
        checkedAt,
      };
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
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
