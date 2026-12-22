import { describe, expect, it } from 'vitest';
import { getPermissionDeepLinkUrl } from '../permissions.js';
import { checkForAppUpdate, compareSemver } from '../updater.js';

describe('Permissions deep links', () => {
  it('returns exact macOS System Settings and Windows Privacy URLs', () => {
    expect(getPermissionDeepLinkUrl('screen', 'darwin')).toBe(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'
    );
    expect(getPermissionDeepLinkUrl('camera', 'darwin')).toBe(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera'
    );
    expect(getPermissionDeepLinkUrl('microphone', 'darwin')).toBe(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone'
    );
    expect(getPermissionDeepLinkUrl('camera', 'win32')).toBe('ms-settings:privacy-webcam');
    expect(getPermissionDeepLinkUrl('microphone', 'win32')).toBe('ms-settings:privacy-microphone');
    expect(getPermissionDeepLinkUrl('screen', 'win32')).toBeNull();
  });
});

describe('SemVer auto-update checker', () => {
  it('compares semantic versions accurately', () => {
    expect(compareSemver('0.2.0', '0.1.9')).toBeGreaterThan(0);
    expect(compareSemver('v1.0.0', '1.0.0')).toBe(0);
    expect(compareSemver('0.1.2', '0.1.10')).toBeLessThan(0);
    expect(compareSemver('1.0.0', '1.0.0-beta.1')).toBeGreaterThan(0);
    expect(compareSemver('1.0.0-beta.1', '1.0.0-alpha.2')).toBeGreaterThan(0);
    expect(compareSemver('1.0.0-alpha.10', '1.0.0-alpha.2')).toBeGreaterThan(0);
  });

  it('detects newer GitHub releases and handles 404 / offline states gracefully', async () => {
    const mockNewer = (async () =>
      new Response(
        JSON.stringify({
          tag_name: 'v0.2.0',
          html_url: 'https://github.com/crudeamericana/concept/releases/tag/v0.2.0',
          draft: false,
          prerelease: false,
        }),
        { status: 200 }
      )) as unknown as typeof fetch;

    const newer = await checkForAppUpdate('0.1.0', 'crudeamericana/concept', mockNewer);
    expect(newer.updateAvailable).toBe(true);
    expect(newer.latestVersion).toBe('0.2.0');
    expect(newer.releaseUrl).toContain('/releases/tag/v0.2.0');

    const mockNoRelease = (async () => new Response('Not Found', { status: 404 })) as unknown as typeof fetch;
    const noRel = await checkForAppUpdate('0.1.0', 'crudeamericana/concept', mockNoRelease);
    expect(noRel.updateAvailable).toBe(false);
    expect(noRel.error).toBeUndefined();

    const mockOffline = (async () => {
      throw new Error('offline');
    }) as unknown as typeof fetch;
    const offline = await checkForAppUpdate('0.1.0', 'crudeamericana/concept', mockOffline);
    expect(offline.updateAvailable).toBe(false);
    expect(offline.error).toBe('offline');
  });
});
