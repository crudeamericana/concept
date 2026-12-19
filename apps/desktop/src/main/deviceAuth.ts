import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DesktopSettings } from '@freeloom/shared';

export interface SafeStorageAdapter {
  isEncryptionAvailable: () => boolean;
  encryptString: (plainText: string) => Buffer;
  decryptString: (encrypted: Buffer) => string;
}

const DEFAULT_API_BASE_URL =
  process.env.FREELOOM_API_BASE_URL?.trim() || 'http://localhost:8787';

/**
 * Manages the per-install 256-bit anonymous device secret (encrypted via OS keychain
 * when available) so free-tier creators can delete, unpublish, restore, or moderate
 * their shared videos without requiring an account.
 */
export class DeviceAuthStore {
  private readonly secretFilePath: string;
  private readonly settingsFilePath: string;
  private cachedDeviceHash: string | null = null;

  constructor(
    private readonly userDataDir: string,
    private readonly safeStorage?: SafeStorageAdapter
  ) {
    this.secretFilePath = path.join(userDataDir, 'device-secret.bin');
    this.settingsFilePath = path.join(userDataDir, 'settings.json');
  }

  async getDeviceHash(): Promise<string> {
    if (this.cachedDeviceHash) return this.cachedDeviceHash;

    await mkdir(this.userDataDir, { recursive: true });
    let secretHex: string | null = null;

    try {
      const raw = await readFile(this.secretFilePath);
      if (raw.length > 0) {
        if (this.safeStorage?.isEncryptionAvailable()) {
          try {
            secretHex = this.safeStorage.decryptString(raw);
          } catch {
            // Fall back if file was written before keychain became available
            secretHex = raw.toString('utf8').trim();
          }
        } else {
          secretHex = raw.toString('utf8').trim();
        }
      }
    } catch {
      // First launch — generate a fresh 256-bit secret
    }

    if (!secretHex || secretHex.length < 32) {
      secretHex = randomBytes(32).toString('hex');
      const toWrite = this.safeStorage?.isEncryptionAvailable()
        ? this.safeStorage.encryptString(secretHex)
        : Buffer.from(secretHex, 'utf8');
      await writeFile(this.secretFilePath, toWrite);
      await chmod(this.secretFilePath, 0o600).catch(() => undefined);
    }

    this.cachedDeviceHash = createHash('sha256').update(secretHex).digest('hex');
    return this.cachedDeviceHash;
  }

  async getSettings(): Promise<DesktopSettings> {
    try {
      const raw = JSON.parse(await readFile(this.settingsFilePath, 'utf8')) as Partial<DesktopSettings>;
      return {
        apiBaseUrl: raw.apiBaseUrl?.trim() || DEFAULT_API_BASE_URL,
      };
    } catch {
      return { apiBaseUrl: DEFAULT_API_BASE_URL };
    }
  }

  async updateSettings(patch: Partial<DesktopSettings>): Promise<DesktopSettings> {
    const current = await this.getSettings();
    const next: DesktopSettings = {
      apiBaseUrl: patch.apiBaseUrl?.trim()
        ? patch.apiBaseUrl.trim().replace(/\/$/, '')
        : current.apiBaseUrl,
    };
    await mkdir(this.userDataDir, { recursive: true });
    await writeFile(this.settingsFilePath, JSON.stringify(next, null, 2), 'utf8');
    return next;
  }
}
