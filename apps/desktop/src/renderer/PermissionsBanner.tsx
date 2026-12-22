import { useCallback, useEffect, useState } from 'react';
import type { MediaPermissionsStatus, PermissionState } from '@yarn/shared';

function statusBadge(state: PermissionState): { bg: string; fg: string; label: string } {
  if (state === 'granted') return { bg: 'var(--success-soft)', fg: 'var(--success)', label: 'Granted' };
  if (state === 'denied' || state === 'restricted') {
    return { bg: 'var(--danger-soft)', fg: 'var(--danger)', label: 'Blocked' };
  }
  return { bg: 'var(--accent-soft)', fg: 'var(--accent)', label: 'Needed' };
}

/**
 * Guided first-run OS permissions onboarding card (macOS Screen Recording, Camera, Mic; Windows Camera/Mic)
 * with direct System Settings deep links. Automatically hides once all permissions are granted.
 */
export function PermissionsBanner() {
  const api = window.yarn;
  const [status, setStatus] = useState<MediaPermissionsStatus | null>(null);
  const [dismissed, setDismissed] = useState(false);

  const refresh = useCallback(async () => {
    if (!api) return;
    setStatus(await api.getPermissionsStatus());
  }, [api]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (!status || status.allGranted || dismissed) {
    return null;
  }

  const allItems: {
    kind: 'screen' | 'camera' | 'microphone';
    title: string;
    state: PermissionState;
    canPrompt: boolean;
    hint: string;
    show: boolean;
  }[] = [
    {
      kind: 'screen',
      title: 'Screen Recording',
      state: status.screen,
      canPrompt: false,
      hint: 'Enable Yarn in System Settings → Privacy & Security → Screen Recording, then restart.',
      show: status.platform === 'darwin',
    },
    {
      kind: 'camera',
      title: 'Camera (Bubble)',
      state: status.camera,
      canPrompt: status.platform === 'darwin',
      hint: 'Optional — needed only when using the floating camera bubble.',
      show: true,
    },
    {
      kind: 'microphone',
      title: 'Microphone',
      state: status.microphone,
      canPrompt: status.platform === 'darwin',
      hint: 'Needed to narrate your screen recordings.',
      show: true,
    },
  ];
  const items = allItems.filter((item) => item.show);

  return (
    <section
      style={{
        background: 'var(--accent-soft)',
        border: '1px solid var(--accent-border)',
        borderRadius: 12,
        padding: 14,
        fontSize: 13,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
        <strong style={{ color: 'var(--ink)' }}>Permissions Setup ({status.platform})</strong>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            onClick={() => void refresh()}
            className="yarn-chip-btn"
          >
            Re-check
          </button>
          <button
            type="button"
            onClick={() => setDismissed(true)}
            style={{ padding: '4px 8px', borderRadius: 6, border: 'none', background: 'transparent', color: 'var(--ink-muted)', fontSize: 12, cursor: 'pointer' }}
          >
            Dismiss
          </button>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))`, gap: 10 }}>
        {items.map((item) => {
          const badge = statusBadge(item.state);
          return (
            <div
              key={item.kind}
              style={{
                background: 'var(--bg-surface)',
                border: '1px solid var(--border)',
                borderRadius: 8,
                padding: 10,
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong>{item.title}</strong>
                <span style={{ fontSize: 11, padding: '2px 7px', borderRadius: 999, background: badge.bg, color: badge.fg, fontWeight: 600 }}>
                  {badge.label}
                </span>
              </div>
              <p style={{ margin: 0, fontSize: 11, color: 'var(--ink-secondary)' }}>{item.hint}</p>
              {item.state !== 'granted' && (
                <div style={{ display: 'flex', gap: 6, marginTop: 'auto' }}>
                  {item.canPrompt && (
                    <button
                      type="button"
                      onClick={async () => {
                        await api?.requestMediaPermission(item.kind as 'camera' | 'microphone');
                        await refresh();
                      }}
                      style={{ padding: '4px 8px', borderRadius: 6, border: 'none', background: 'var(--ink)', color: 'var(--bg-surface)', fontSize: 11, fontWeight: 600, cursor: 'pointer' }}
                    >
                      Allow
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void api?.openPermissionSettings(item.kind)}
                    style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid var(--border-strong)', background: 'var(--bg-surface)', color: 'var(--ink)', fontSize: 11, cursor: 'pointer' }}
                  >
                    Open Settings
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
