import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BYO_PROVIDER_PRESETS,
  BYO_RECOMMENDED_CORS_JSON,
  type ByoConfigInput,
  type ByoConnectionTestResult,
  type ByoProviderPreset,
  type ByoPublicConfig,
  type UserAccountInfo,
} from '@yarn/shared';

interface StorageBillingViewProps {
  onStatusChanged: () => Promise<void>;
}

interface NoticeMessage {
  kind: 'ok' | 'error';
  text: string;
}

function formatGb(bytes: number): string {
  if (bytes < 1024 * 1024 * 1024) {
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function StorageBillingView({ onStatusChanged }: StorageBillingViewProps) {
  const api = window.yarn;

  // BYO state
  const [byoPublic, setByoPublic] = useState<ByoPublicConfig | null>(null);
  const [provider, setProvider] = useState<ByoProviderPreset>('r2');
  const [endpointUrl, setEndpointUrl] = useState('');
  const [bucketName, setBucketName] = useState('');
  const [region, setRegion] = useState('auto');
  const [accessKeyId, setAccessKeyId] = useState('');
  const [secretAccessKey, setSecretAccessKey] = useState('');
  const [publicBaseUrl, setPublicBaseUrl] = useState('');
  const [keyPrefix, setKeyPrefix] = useState('yarn');
  const [byoSaving, setByoSaving] = useState(false);
  const [byoTesting, setByoTesting] = useState(false);
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [byoMessage, setByoMessage] = useState<NoticeMessage | null>(null);
  const [testResult, setTestResult] = useState<ByoConnectionTestResult | null>(null);
  const [copiedCors, setCopiedCors] = useState(false);
  const confirmTimerRef = useRef<number | null>(null);

  // Account & Paid Hosting ($10/mo) state
  const [account, setAccount] = useState<UserAccountInfo | null>(null);
  const [email, setEmail] = useState('');
  const [magicToken, setMagicToken] = useState('');
  const [magicSent, setMagicSent] = useState(false);
  const [authBusy, setAuthBusy] = useState(false);
  const [billingAction, setBillingAction] = useState<'checkout' | 'portal' | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [authMessage, setAuthMessage] = useState<NoticeMessage | null>(null);
  const copiedCorsTimerRef = useRef<number | null>(null);
  const lastRefreshRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!api) return;
    lastRefreshRef.current = Date.now();
    setRefreshing(true);
    try {
      const [byo, acc] = await Promise.all([api.getByoConfig(), api.getAccountInfo()]);
      setByoPublic(byo);
      setAccount(acc);
      if (byo.configured) {
        setProvider(byo.provider);
        setEndpointUrl(byo.endpointUrl);
        setBucketName(byo.bucketName);
        setRegion(byo.region);
        setPublicBaseUrl(byo.publicBaseUrl);
        setKeyPrefix(byo.keyPrefix);
      }
      await onStatusChanged();
    } catch (err) {
      setAuthMessage({ kind: 'error', text: err instanceof Error ? err.message : 'Could not refresh account status.' });
    } finally {
      setRefreshing(false);
    }
  }, [api, onStatusChanged]);

  useEffect(() => {
    void refresh();
    const onFocus = () => {
      if (Date.now() - lastRefreshRef.current >= 3000) {
        void refresh();
      }
    };
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
      if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
      if (copiedCorsTimerRef.current !== null) window.clearTimeout(copiedCorsTimerRef.current);
    };
  }, [refresh]);

  const activePreset =
    BYO_PROVIDER_PRESETS.find((p) => p.id === provider) ?? BYO_PROVIDER_PRESETS[0]!;
  const byoBusy = byoSaving || byoTesting;

  function buildFormInput(): ByoConfigInput {
    return {
      provider,
      endpointUrl: endpointUrl.trim(),
      bucketName: bucketName.trim(),
      region: region.trim() || 'auto',
      accessKeyId: accessKeyId.trim(),
      secretAccessKey: secretAccessKey.trim(),
      publicBaseUrl: publicBaseUrl.trim(),
      keyPrefix: keyPrefix.trim() || 'yarn',
    };
  }

  async function handleSaveByo(e: React.FormEvent) {
    e.preventDefault();
    if (!api || byoBusy) return;
    setByoSaving(true);
    setByoMessage(null);
    try {
      const saved = await api.saveByoConfig(buildFormInput());
      setByoPublic(saved);
      setSecretAccessKey('');
      setByoMessage({ kind: 'ok', text: 'BYO credentials encrypted and saved in your OS Keychain.' });
      await onStatusChanged();
    } catch (err) {
      setByoMessage({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setByoSaving(false);
    }
  }

  async function handleTestByo() {
    if (!api || byoBusy) return;
    setByoTesting(true);
    setTestResult(null);
    setByoMessage(null);
    try {
      const hasInlineSecrets = accessKeyId.trim().length > 0 && secretAccessKey.trim().length > 0;
      const res = await api.testByoConnection(hasInlineSecrets ? buildFormInput() : undefined);
      setTestResult(res);
    } catch (err) {
      setByoMessage({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setByoTesting(false);
    }
  }

  async function handleDisconnectByo() {
    if (!api || byoBusy) return;
    setConfirmDisconnect(false);
    setByoSaving(true);
    try {
      const cleared = await api.clearByoConfig();
      setByoPublic(cleared);
      setEndpointUrl('');
      setBucketName('');
      setRegion(activePreset.defaultRegion);
      setAccessKeyId('');
      setSecretAccessKey('');
      setPublicBaseUrl('');
      setKeyPrefix('yarn');
      setTestResult(null);
      setByoMessage({ kind: 'ok', text: 'BYO credentials removed from OS Keychain.' });
      await onStatusChanged();
    } catch (err) {
      setByoMessage({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setByoSaving(false);
    }
  }

  async function handleRequestMagicLink(e: React.FormEvent) {
    e.preventDefault();
    if (!api || authBusy) return;
    setAuthBusy(true);
    setAuthMessage(null);
    try {
      const res = await api.requestMagicLink(email.trim());
      setMagicSent(true);
      if (res.devToken) {
        setMagicToken(res.devToken);
        setAuthMessage({
          kind: 'ok',
          text: 'Dev mode: verification code auto-filled below. Click Verify & Sign In.',
        });
      } else {
        setAuthMessage({
          kind: 'ok',
          text: 'Check your email for your one-time sign-in code.',
        });
      }
    } catch (err) {
      setAuthMessage({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setAuthBusy(false);
    }
  }

  async function handleVerifyMagicLink(e: React.FormEvent) {
    e.preventDefault();
    if (!api || authBusy) return;
    setAuthBusy(true);
    setAuthMessage(null);
    try {
      const user = await api.verifyMagicLink(magicToken.trim());
      setAccount(user);
      setMagicToken('');
      setMagicSent(false);
      setAuthMessage({ kind: 'ok', text: `Signed in as ${user.email}.` });
      await onStatusChanged();
    } catch (err) {
      setAuthMessage({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
    } finally {
      setAuthBusy(false);
    }
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
      {/* Tier Comparison Strip */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
        <div style={{ border: '1px solid var(--border)', borderRadius: 10, padding: 14, background: 'var(--bg-surface)' }}>
          <div style={{ fontSize: 12, color: 'var(--ink-secondary)', fontWeight: 700 }}>FREE HOSTED · $0</div>
          <div style={{ fontSize: 15, fontWeight: 700, marginTop: 4 }}>Instant 45-day Links</div>
          <p style={{ fontSize: 12, color: 'var(--ink-secondary)', margin: '6px 0 0' }}>
            Up to 1080p, no account required. Restore expired links anytime from your local library.
          </p>
        </div>
        <div style={{ border: '1px solid var(--success-border)', borderRadius: 10, padding: 14, background: 'var(--success-soft)' }}>
          <div style={{ fontSize: 12, color: 'var(--success)', fontWeight: 700 }}>BYO STORAGE · $0</div>
          <div style={{ fontSize: 15, fontWeight: 700, marginTop: 4 }}>Permanent Links Forever</div>
          <p style={{ fontSize: 12, color: 'var(--ink-secondary)', margin: '6px 0 0' }}>
            Connect your own Cloudflare R2, S3, or B2 bucket. Uncapped quality (incl. 4K), $0 to us.
          </p>
        </div>
        <div style={{ border: '1px solid var(--accent-border)', borderRadius: 10, padding: 14, background: 'var(--accent-soft)' }}>
          <div style={{ fontSize: 12, color: 'var(--accent)', fontWeight: 700 }}>PAID HOSTING · $10/mo</div>
          <div style={{ fontSize: 15, fontWeight: 700, marginTop: 4 }}>Permanent 2K · Zero Setup</div>
          <p style={{ fontSize: 12, color: 'var(--ink-secondary)', margin: '6px 0 0' }}>
            No expiry, up to 2K (1440p), 250 GB fair-use, 30-day grace + BYO migration on cancel.
          </p>
        </div>
      </div>

      {/* Section 1: BYO Storage Wizard */}
      <section className="yarn-panel" style={{ padding: 18 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10, gap: 10, flexWrap: 'wrap' }}>
          <div>
            <h2 style={{ margin: 0, fontSize: 17 }}>BYO Storage (Own Cloudflare R2 / S3 / B2)</h2>
            <p style={{ margin: '4px 0 0', fontSize: 12, color: 'var(--ink-secondary)' }}>
              Credentials stay strictly encrypted in your OS Keychain — video bytes upload directly
              from your computer to your bucket.
            </p>
          </div>
          {byoPublic?.configured && (
            <span style={{ fontSize: 12, padding: '4px 10px', borderRadius: 999, background: 'var(--success-soft)', border: '1px solid var(--success-border)', color: 'var(--success)', fontWeight: 600 }}>
              Connected ({byoPublic.bucketName} · {byoPublic.accessKeyIdPreview})
            </span>
          )}
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 12 }}>
          {BYO_PROVIDER_PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              onClick={() => {
                setProvider(preset.id);
                setRegion(preset.defaultRegion);
              }}
              style={{
                padding: '6px 12px',
                borderRadius: 8,
                border: '1px solid var(--border-strong)',
                background: provider === preset.id ? 'var(--ink)' : 'var(--bg-surface)',
                color: provider === preset.id ? 'var(--bg-surface)' : 'var(--ink)',
                fontSize: 12,
                fontWeight: provider === preset.id ? 600 : 400,
                cursor: 'pointer',
              }}
            >
              {preset.name}
            </button>
          ))}
        </div>

        <p style={{ fontSize: 12, color: 'var(--ink-muted)', marginTop: 0 }}>{activePreset.notes}</p>

        <form onSubmit={(e) => void handleSaveByo(e)} style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: 10, fontSize: 13 }}>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
            <span>S3 Endpoint URL (HTTPS)</span>
            <input
              required
              type="url"
              value={endpointUrl}
              onChange={(e) => setEndpointUrl(e.target.value)}
              placeholder={activePreset.endpointPlaceholder}
              style={{ width: '100%', minWidth: 0, padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
            <span>Public Base URL (HTTPS)</span>
            <input
              required
              type="url"
              value={publicBaseUrl}
              onChange={(e) => setPublicBaseUrl(e.target.value)}
              placeholder={activePreset.publicBaseUrlPlaceholder}
              style={{ width: '100%', minWidth: 0, padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
            <span>Bucket Name</span>
            <input
              required
              value={bucketName}
              onChange={(e) => setBucketName(e.target.value)}
              placeholder="my-yarn-videos"
              style={{ width: '100%', minWidth: 0, padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
            />
          </label>
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: 8, minWidth: 0 }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
              <span>Region</span>
              <input
                required
                value={region}
                onChange={(e) => setRegion(e.target.value)}
                placeholder="auto"
                style={{ width: '100%', minWidth: 0, padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
              />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
              <span>Key Prefix</span>
              <input
                value={keyPrefix}
                onChange={(e) => setKeyPrefix(e.target.value)}
                placeholder="yarn"
                style={{ width: '100%', minWidth: 0, padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
              />
            </label>
          </div>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
            <span>Access Key ID</span>
            <input
              required
              value={accessKeyId}
              onChange={(e) => setAccessKeyId(e.target.value)}
              placeholder={byoPublic?.configured ? byoPublic.accessKeyIdPreview : 'Access key ID'}
              style={{ width: '100%', minWidth: 0, padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
            <span>Secret Access Key</span>
            <input
              required
              type="password"
              value={secretAccessKey}
              onChange={(e) => setSecretAccessKey(e.target.value)}
              placeholder={byoPublic?.hasSecretKey ? '•••••••• (enter to update)' : 'Secret access key'}
              style={{ width: '100%', minWidth: 0, padding: '7px 10px', borderRadius: 6, border: '1px solid var(--border-strong)' }}
            />
          </label>

          <div style={{ gridColumn: '1 / -1', display: 'flex', gap: 8, marginTop: 4, flexWrap: 'wrap' }}>
            <button
              type="submit"
              disabled={byoBusy}
              style={{
                padding: '8px 14px',
                borderRadius: 8,
                border: 'none',
                background: 'var(--ink)',
                color: 'var(--bg-surface)',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {byoSaving ? 'Saving…' : 'Save in OS Keychain'}
            </button>
            <button
              type="button"
              disabled={byoBusy}
              onClick={() => void handleTestByo()}
              style={{
                padding: '8px 14px',
                borderRadius: 8,
                border: '1px solid var(--border-strong)',
                background: 'var(--bg-surface)',
                color: 'var(--ink)',
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              {byoTesting ? 'Testing…' : 'Test Connection'}
            </button>
            {byoPublic?.configured &&
              (confirmDisconnect ? (
                <button
                  type="button"
                  disabled={byoBusy}
                  onClick={() => void handleDisconnectByo()}
                  style={{
                    padding: '8px 12px',
                    borderRadius: 8,
                    border: 'none',
                    background: 'var(--danger-solid)',
                    color: '#FFFFFF',
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  Confirm Disconnect
                </button>
              ) : (
                <button
                  type="button"
                  disabled={byoBusy}
                  onClick={() => {
                    setConfirmDisconnect(true);
                    if (confirmTimerRef.current !== null) window.clearTimeout(confirmTimerRef.current);
                    confirmTimerRef.current = window.setTimeout(() => setConfirmDisconnect(false), 4000);
                  }}
                  style={{
                    padding: '8px 12px',
                    borderRadius: 8,
                    border: '1px solid var(--danger-border)',
                    background: 'var(--bg-surface)',
                    color: 'var(--danger)',
                    cursor: 'pointer',
                  }}
                >
                  Disconnect BYO
                </button>
              ))}
          </div>
        </form>

        {byoMessage && (
          <p
            role={byoMessage.kind === 'error' ? 'alert' : 'status'}
            style={{
              fontSize: 13,
              color: byoMessage.kind === 'error' ? 'var(--danger)' : 'var(--success)',
              margin: '10px 0 0',
            }}
          >
            {byoMessage.text}
          </p>
        )}

        {testResult && (
          <div
            role={testResult.ok ? 'status' : 'alert'}
            style={{
              marginTop: 12,
              padding: 12,
              borderRadius: 8,
              background: testResult.ok ? 'var(--success-soft)' : 'var(--danger-soft)',
              border: `1px solid ${testResult.ok ? 'var(--success-border)' : 'var(--danger-border)'}`,
              color: testResult.ok ? 'var(--success)' : 'var(--danger)',
              fontSize: 12,
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: 6 }}>{testResult.message}</div>
            <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', color: 'var(--ink)' }}>
              <span>Write: {testResult.canWrite ? 'PASS' : 'FAIL'}</span>
              <span>Public HEAD: {testResult.publicHeadOk ? 'PASS' : 'FAIL'}</span>
              <span>Range 206: {testResult.range206Ok ? 'PASS' : 'FAIL'}</span>
              <span>CORS: {testResult.corsOk ? 'PASS' : 'FAIL'}</span>
              <span>Cleanup: {testResult.cleanedUp ? 'PASS' : 'WARN'}</span>
            </div>
          </div>
        )}

        <details style={{ marginTop: 14, fontSize: 12 }}>
          <summary style={{ cursor: 'pointer', fontWeight: 600, color: 'var(--ink-secondary)' }}>
            Recommended R2 / S3 CORS Policy (for transcript captions &amp; range playback)
          </summary>
          <div style={{ position: 'relative', marginTop: 8 }}>
            <pre style={{ background: 'var(--bg-subtle)', border: '1px solid var(--border)', borderRadius: 8, padding: 10, overflowX: 'auto', margin: 0, color: 'var(--ink)' }}>
              {BYO_RECOMMENDED_CORS_JSON}
            </pre>
            <button
              type="button"
              onClick={async () => {
                await api?.copyToClipboard(BYO_RECOMMENDED_CORS_JSON);
                setCopiedCors(true);
                if (copiedCorsTimerRef.current !== null) window.clearTimeout(copiedCorsTimerRef.current);
                copiedCorsTimerRef.current = window.setTimeout(() => setCopiedCors(false), 1800);
              }}
              style={{
                position: 'absolute',
                top: 8,
                right: 8,
                padding: '4px 10px',
                borderRadius: 6,
                border: '1px solid var(--border-strong)',
                background: 'var(--bg-surface)',
                color: 'var(--ink)',
                cursor: 'pointer',
                fontSize: 11,
              }}
            >
              {copiedCors ? 'Copied!' : 'Copy JSON'}
            </button>
          </div>
        </details>
      </section>

      {/* Section 2: Optional Account & $10/mo Paid Hosting */}
      <section className="yarn-panel" style={{ padding: 18 }}>
        <h2 style={{ margin: '0 0 6px', fontSize: 17 }}>Account &amp; Paid Hosting ($10/month)</h2>
        <p style={{ margin: '0 0 14px', fontSize: 12, color: 'var(--ink-secondary)' }}>
          Optional for Free and BYO users. Sign in to unlock permanent 2K hosting with zero bucket
          setup ($10/month).
        </p>

        {!account ? (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, maxWidth: 460 }}>
            <form onSubmit={(e) => void handleRequestMagicLink(e)} style={{ display: 'flex', gap: 8 }}>
              <input
                required
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                style={{ flex: 1, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--border-strong)', fontSize: 13 }}
              />
              <button
                type="submit"
                disabled={authBusy}
                style={{
                  padding: '8px 14px',
                  borderRadius: 8,
                  border: 'none',
                  background: 'var(--ink)',
                  color: 'var(--bg-surface)',
                  fontWeight: 600,
                  cursor: 'pointer',
                  fontSize: 13,
                }}
              >
                {authBusy ? 'Sending…' : 'Send Sign-In Code'}
              </button>
            </form>

            {magicSent && (
              <form onSubmit={(e) => void handleVerifyMagicLink(e)} style={{ display: 'flex', gap: 8 }}>
                <input
                  required
                  value={magicToken}
                  onChange={(e) => setMagicToken(e.target.value)}
                  placeholder="Paste one-time sign-in token"
                  style={{ flex: 1, padding: '8px 10px', borderRadius: 8, border: '1px solid var(--border-strong)', fontSize: 13 }}
                />
                <button
                  type="submit"
                  disabled={authBusy}
                  style={{
                    padding: '8px 14px',
                    borderRadius: 8,
                    border: 'none',
                    background: 'var(--ink)',
                    color: 'var(--bg-surface)',
                    fontWeight: 600,
                    cursor: 'pointer',
                    fontSize: 13,
                  }}
                >
                  Verify &amp; Sign In
                </button>
              </form>
            )}
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
              <div>
                <strong>{account.email}</strong>
                <span
                  style={{
                    marginLeft: 8,
                    fontSize: 12,
                    padding: '2px 10px',
                    borderRadius: 999,
                    background:
                      account.plan === 'paid' || account.plan === 'grace'
                        ? 'var(--accent-soft)'
                        : 'var(--bg-chrome)',
                    color:
                      account.plan === 'paid' || account.plan === 'grace'
                        ? 'var(--accent)'
                        : 'var(--ink-secondary)',
                    fontWeight: 600,
                  }}
                >
                  {account.plan === 'paid'
                    ? 'Paid Hosting · 2K Permanent ($10/mo)'
                    : account.plan === 'grace'
                      ? `30-Day Grace Period (until ${account.planExpiresAt ? new Date(account.planExpiresAt).toLocaleDateString() : 'soon'})`
                      : 'Free Plan'}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  disabled={refreshing}
                  onClick={() => void refresh()}
                  className="yarn-chip-btn"
                >
                  {refreshing ? 'Refreshing…' : 'Refresh'}
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    await api?.signOutAccount();
                    setAccount(null);
                    setAuthMessage({ kind: 'ok', text: 'Signed out.' });
                    await onStatusChanged();
                  }}
                  className="yarn-chip-btn"
                >
                  Sign Out
                </button>
              </div>
            </div>

            {account.plan === 'grace' && (
              <div style={{ background: 'var(--accent-soft)', border: '1px solid var(--accent-border)', borderRadius: 8, padding: 10, fontSize: 12, color: 'var(--ink)' }}>
                Your Paid Hosting subscription ended. Your hosted videos remain live during the
                30-day grace period — resubscribe below or migrate existing links to BYO storage in
                your Library without breaking any shared URLs.
              </div>
            )}

            <div style={{ fontSize: 12, color: 'var(--ink-secondary)' }}>
              Paid hosted storage used: <strong>{formatGb(account.storageUsedBytes)}</strong> /{' '}
              {formatGb(account.storageSoftCapBytes)} fair-use soft cap
              <div style={{ height: 6, background: 'var(--bg-chrome)', borderRadius: 999, marginTop: 4, overflow: 'hidden' }}>
                <div
                  style={{
                    width: `${Math.min(100, Math.round((account.storageUsedBytes / Math.max(1, account.storageSoftCapBytes)) * 100))}%`,
                    height: '100%',
                    background: 'var(--accent-solid)',
                  }}
                />
              </div>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              {account.plan !== 'paid' && (
                <button
                  type="button"
                  disabled={billingAction !== null}
                  onClick={async () => {
                    setAuthMessage(null);
                    setBillingAction('checkout');
                    try {
                      await api?.startPaidCheckout();
                    } catch (err) {
                      setAuthMessage({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
                    } finally {
                      setBillingAction(null);
                    }
                  }}
                  style={{
                    padding: '8px 16px',
                    borderRadius: 8,
                    border: 'none',
                    background: 'var(--ink)',
                    color: 'var(--bg-surface)',
                    fontWeight: 600,
                    cursor: 'pointer',
                    fontSize: 13,
                  }}
                >
                  {billingAction === 'checkout'
                    ? 'Opening Checkout…'
                    : 'Upgrade to Paid Hosting ($10/month · 2K Permanent)'}
                </button>
              )}
              {(account.plan === 'paid' || account.plan === 'grace') &&
                account.hasBillingProfile === true && (
                <button
                  type="button"
                  disabled={billingAction !== null}
                  onClick={async () => {
                    setAuthMessage(null);
                    setBillingAction('portal');
                    try {
                      await api?.openBillingPortal();
                    } catch (err) {
                      setAuthMessage({ kind: 'error', text: err instanceof Error ? err.message : String(err) });
                    } finally {
                      setBillingAction(null);
                    }
                  }}
                  style={{
                    padding: '8px 14px',
                    borderRadius: 8,
                    border: '1px solid var(--border-strong)',
                    background: 'var(--bg-surface)',
                    color: 'var(--ink)',
                    fontWeight: 600,
                    cursor: 'pointer',
                    fontSize: 13,
                  }}
                >
                  {billingAction === 'portal'
                    ? 'Opening Portal…'
                    : account.plan === 'grace'
                      ? 'Manage Billing / Invoices (Stripe Portal)'
                      : 'Manage Subscription (Stripe Portal)'}
                </button>
              )}
            </div>
          </div>
        )}

        {authMessage && (
          <p
            role={authMessage.kind === 'error' ? 'alert' : 'status'}
            style={{
              fontSize: 13,
              color: authMessage.kind === 'error' ? 'var(--danger)' : 'var(--success)',
              margin: '10px 0 0',
            }}
          >
            {authMessage.text}
          </p>
        )}
      </section>
    </div>
  );
}
