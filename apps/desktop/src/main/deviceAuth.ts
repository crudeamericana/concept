import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  ByoConfigInputSchema,
  type ByoConfigInput,
  type ByoPublicConfig,
  type DesktopSettings,
} from '@yarn/shared';

export interface SafeStorageAdapter {
  isEncryptionAvailable: () => boolean;
  encryptString: (plainText: string) => Buffer;
  decryptString: (encrypted: Buffer) => string;
}

const DEFAULT_API_BASE_URL =
  process.env.YARN_API_BASE_URL?.trim() || 'https://yarn-api.inkandinvite-co.workers.dev';

const EMPTY_BYO_PUBLIC_CONFIG: ByoPublicConfig = {
  configured: false,
  provider: 'r2',
  endpointUrl: '',
  bucketName: '',
  region: 'auto',
  accessKeyIdPreview: '',
  hasSecretKey: false,
  publicBaseUrl: '',
  keyPrefix: 'yarn',
};

export function redactByoConfig(config: ByoConfigInput | null): ByoPublicConfig {
  if (!config) return { ...EMPTY_BYO_PUBLIC_CONFIG };
  const preview =
    config.accessKeyId.length <= 6
      ? '••••••'
      : `${config.accessKeyId.slice(0, 4)}••••${config.accessKeyId.slice(-4)}`;
  return {
    configured: true,
    provider: config.provider,
    endpointUrl: config.endpointUrl,
    bucketName: config.bucketName,
    region: config.region,
    accessKeyIdPreview: preview,
    hasSecretKey: config.secretAccessKey.length > 0,
    publicBaseUrl: config.publicBaseUrl,
    keyPrefix: config.keyPrefix,
  };
}

const ENC_PREFIX = Buffer.from('enc:v1:', 'utf8');
const PLAIN_PREFIX = Buffer.from('plain:v1:', 'utf8');

function normalizeApiBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('API Base URL must be a valid https:// URL (or http://localhost for local dev).');
  }

  const isLocalhost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost)) {
    throw new Error('API Base URL must use https:// (http:// is only allowed for localhost).');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('API Base URL must not include credentials, query strings, or fragments.');
  }

  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Manages OS-keychain-encrypted local secrets (via Electron safeStorage):
 * - 256-bit anonymous device secret (for free-tier delete/restore without an account)
 * - BYO S3/R2/B2 bucket credentials (strictly local, NEVER sent to our backend)
 * - Optional account session bearer token (for $10/mo Paid Hosting)
 */
export class DeviceAuthStore {
  private readonly secretFilePath: string;
  private readonly byoFilePath: string;
  private readonly sessionFilePath: string;
  private readonly settingsFilePath: string;
  private cachedDeviceHash: string | null = null;
  private deviceHashPromise: Promise<string> | null = null;

  constructor(
    private readonly userDataDir: string,
    private readonly safeStorage?: SafeStorageAdapter
  ) {
    this.secretFilePath = path.join(userDataDir, 'device-secret.bin');
    this.byoFilePath = path.join(userDataDir, 'byo-credentials.bin');
    this.sessionFilePath = path.join(userDataDir, 'account-session.bin');
    this.settingsFilePath = path.join(userDataDir, 'settings.json');
  }

  private async writeEncryptedString(filePath: string, plainText: string): Promise<void> {
    await mkdir(this.userDataDir, { recursive: true });
    const data = this.safeStorage?.isEncryptionAvailable()
      ? Buffer.concat([ENC_PREFIX, this.safeStorage.encryptString(plainText)])
      : Buffer.concat([PLAIN_PREFIX, Buffer.from(plainText, 'utf8')]);
    await writeFile(filePath, data, { mode: 0o600 });
    await chmod(filePath, 0o600).catch(() => undefined);
  }

  private async readEncryptedString(filePath: string): Promise<string | null> {
    try {
      const raw = await readFile(filePath);
      if (raw.length === 0) return null;

      if (raw.subarray(0, ENC_PREFIX.length).equals(ENC_PREFIX)) {
        if (!this.safeStorage?.isEncryptionAvailable()) {
          // Never interpret encrypted ciphertext bytes as plaintext when OS keychain is locked/unavailable
          return null;
        }
        try {
          return this.safeStorage.decryptString(raw.subarray(ENC_PREFIX.length));
        } catch {
          return null;
        }
      }

      if (raw.subarray(0, PLAIN_PREFIX.length).equals(PLAIN_PREFIX)) {
        return raw.subarray(PLAIN_PREFIX.length).toString('utf8').trim();
      }

      // Legacy unprefixed file compatibility
      if (this.safeStorage?.isEncryptionAvailable()) {
        try {
          return this.safeStorage.decryptString(raw);
        } catch {
          // Fall through only if the legacy file looks like printable UTF-8 (not binary ciphertext)
          const text = raw.toString('utf8').trim();
          if (/^[\x20-\x7E\r\n\t]+$/.test(text)) {
            return text;
          }
          return null;
        }
      }
      const text = raw.toString('utf8').trim();
      return /^[\x20-\x7E\r\n\t]+$/.test(text) ? text : null;
    } catch {
      return null;
    }
  }

  async getDeviceHash(): Promise<string> {
    if (this.cachedDeviceHash) return this.cachedDeviceHash;
    if (this.deviceHashPromise) return this.deviceHashPromise;

    this.deviceHashPromise = (async () => {
      let secretHex = await this.readEncryptedString(this.secretFilePath);
      if (!secretHex || !/^[a-f0-9]{64}$/i.test(secretHex)) {
        secretHex = randomBytes(32).toString('hex');
        await this.writeEncryptedString(this.secretFilePath, secretHex);
      }

      this.cachedDeviceHash = createHash('sha256').update(secretHex).digest('hex');
      return this.cachedDeviceHash;
    })();

    try {
      return await this.deviceHashPromise;
    } finally {
      this.deviceHashPromise = null;
    }
  }

  // --- BYO Credentials (strictly local OS keychain) ---

  async getByoCredentials(): Promise<ByoConfigInput | null> {
    const raw = await this.readEncryptedString(this.byoFilePath);
    if (!raw) return null;
    try {
      return ByoConfigInputSchema.parse(JSON.parse(raw));
    } catch {
      return null;
    }
  }

  async getByoPublicConfig(): Promise<ByoPublicConfig> {
    return redactByoConfig(await this.getByoCredentials());
  }

  async saveByoCredentials(input: ByoConfigInput): Promise<ByoPublicConfig> {
    const validated = ByoConfigInputSchema.parse(input);
    await this.writeEncryptedString(this.byoFilePath, JSON.stringify(validated));
    return redactByoConfig(validated);
  }

  async clearByoCredentials(): Promise<ByoPublicConfig> {
    await rm(this.byoFilePath, { force: true }).catch(() => undefined);
    return { ...EMPTY_BYO_PUBLIC_CONFIG };
  }

  // --- Optional Account Session Token (for $10/mo Paid Hosting) ---

  async getSessionToken(): Promise<string | null> {
    const token = await this.readEncryptedString(this.sessionFilePath);
    return token && token.length >= 16 ? token : null;
  }

  async saveSessionToken(token: string): Promise<void> {
    await this.writeEncryptedString(this.sessionFilePath, token.trim());
  }

  async clearSessionToken(): Promise<void> {
    await rm(this.sessionFilePath, { force: true }).catch(() => undefined);
  }

  // --- Non-secret settings ---

  async getSettings(): Promise<DesktopSettings> {
    try {
      const raw = JSON.parse(await readFile(this.settingsFilePath, 'utf8')) as Partial<DesktopSettings>;
      if (raw.apiBaseUrl?.trim()) {
        return { apiBaseUrl: normalizeApiBaseUrl(raw.apiBaseUrl) };
      }
      return { apiBaseUrl: DEFAULT_API_BASE_URL.replace(/\/+$/, '') };
    } catch {
      return { apiBaseUrl: DEFAULT_API_BASE_URL.replace(/\/+$/, '') };
    }
  }

  async updateSettings(patch: Partial<DesktopSettings>): Promise<DesktopSettings> {
    const current = await this.getSettings();
    const next: DesktopSettings = {
      apiBaseUrl:
        patch.apiBaseUrl !== undefined
          ? normalizeApiBaseUrl(patch.apiBaseUrl)
          : current.apiBaseUrl,
    };
    await mkdir(this.userDataDir, { recursive: true });
    await writeFile(this.settingsFilePath, JSON.stringify(next, null, 2), 'utf8');
    return next;
  }
}
