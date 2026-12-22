import { shell, systemPreferences } from 'electron';
import type { MediaPermissionsStatus, PermissionState } from '@yarn/shared';

export type MediaPermissionKind = 'screen' | 'camera' | 'microphone';

function normalizeStatus(raw: string): PermissionState {
  if (
    raw === 'granted' ||
    raw === 'denied' ||
    raw === 'not-determined' ||
    raw === 'restricted'
  ) {
    return raw;
  }
  return 'unknown';
}

/**
 * Returns the OS System Settings deep link for a given capture permission.
 */
export function getPermissionDeepLinkUrl(
  kind: MediaPermissionKind,
  platform: NodeJS.Platform = process.platform
): string | null {
  if (platform === 'darwin') {
    switch (kind) {
      case 'screen':
        return 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture';
      case 'camera':
        return 'x-apple.systempreferences:com.apple.preference.security?Privacy_Camera';
      case 'microphone':
        return 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone';
    }
  }

  if (platform === 'win32') {
    switch (kind) {
      case 'camera':
        return 'ms-settings:privacy-webcam';
      case 'microphone':
        return 'ms-settings:privacy-microphone';
      case 'screen':
        return null;
    }
  }

  return null;
}

export function getMediaPermissionsStatus(): MediaPermissionsStatus {
  if (process.platform === 'darwin') {
    const screen = normalizeStatus(systemPreferences.getMediaAccessStatus('screen'));
    const camera = normalizeStatus(systemPreferences.getMediaAccessStatus('camera'));
    const microphone = normalizeStatus(systemPreferences.getMediaAccessStatus('microphone'));
    return {
      platform: process.platform,
      screen,
      camera,
      microphone,
      allGranted: screen === 'granted' && camera === 'granted' && microphone === 'granted',
    };
  }

  if (process.platform === 'win32') {
    const camera = normalizeStatus(systemPreferences.getMediaAccessStatus('camera'));
    const microphone = normalizeStatus(systemPreferences.getMediaAccessStatus('microphone'));
    return {
      platform: process.platform,
      screen: 'granted',
      camera,
      microphone,
      allGranted: camera === 'granted' && microphone === 'granted',
    };
  }

  // Linux grants capture permissions dynamically on getDisplayMedia / getUserMedia.
  return {
    platform: process.platform,
    screen: 'granted',
    camera: 'granted',
    microphone: 'granted',
    allGranted: true,
  };
}

export async function requestMediaPermission(kind: 'camera' | 'microphone'): Promise<boolean> {
  if (process.platform === 'darwin') {
    return systemPreferences.askForMediaAccess(kind);
  }
  return true;
}

export async function openPermissionSettings(kind: MediaPermissionKind): Promise<void> {
  const url = getPermissionDeepLinkUrl(kind, process.platform);
  if (url) {
    await shell.openExternal(url);
  }
}
