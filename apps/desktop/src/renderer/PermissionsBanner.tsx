import { useCallback, useEffect, useState } from 'react';
import type { MediaPermissionsStatus, PermissionState } from '@freeloom/shared';

function statusBadge(state: PermissionState): { bg: string; fg: string; label: string } {
  if (state === 'granted') return { bg: '#dcfce7', fg: '#166534', label: 'Granted' };
  if (state === 'denied' || state === 'restricted') {
    return { bg: '#fee2e2', fg: '#991b1b', label: 'Blocked' };
  }
  return { bg: '#fef3c7', fg: '#92400e', label: 'Needed' };
}

/**
 * Guided first-run OS permissions onboarding card (macOS Screen Recording, Camera, Mic)
 * with direct System Settings deep links. Automatically hides once all permissions are granted.
 */
export function PermissionsBanner() {
  const api = window.freeloom;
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

  const items: {
    kind: 'screen' | 'camera' | 'microphone';
    title: string;
    state: PermissionState;
    canPrompt: boolean;
    hint: string;
  }[] = [
    {
      kind: 'screen',
      title: 'Screen Recording',
      state: status.screen,
      canPrompt: false,
      hint: 'Enable Free Loom in System Settings → Privacy & Security → Screen Recording, then restart.',
    },
    {
      kind: 'camera',
      title: 'Camera (Bubble)',
      state: status.camera,
      canPrompt: true,
      hint: 'Optional — needed only when using the floating camera bubble.',
    },
    {
      kind: 'microphone',
      title: 'Microphone',
      state: status.microphone,
      canPrompt: true,
      hint: 'Needed to narrate your screen recordings.',
    },
  ];

  return (
    <section
      style={{
        background: '#eff6ff',
        border: '1px solid #bfdbfe',
        borderRadius: 12,
        padding: 14,
        fontSize: 13,
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
        <strong style={{ color: '#1e3a8a' }}>Permissions Setup ({status.platform})</strong>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            onClick={() => void refresh()}
            style={{ padding: '4px 10px', borderRadius: 6, border: '1px solid #93c5fd', background: '#fff', fontSize: 12, cursor: 'pointer' }}
          >
            Re-check
          </button>
          <button
            type="button"
            onClick={() => setDismissed(true)}
            style={{ padding: '4px 8px', borderRadius: 6, border: 'none', background: 'transparent', color: '#6b7280', fontSize: 12, cursor: 'pointer' }}
          >
            Dismiss
          </button>
        </div>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(3, 1fr)', gap: 10 }}>
        {items.map((item) => {
          const badge = statusBadge(item.state);
          return (
            <div
              key={item.kind}
              style={{
                background: '#fff',
                border: '1px solid #dbeafe',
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
              <p style={{ margin: 0, fontSize: 11, color: '#4b5563' }}>{item.hint}</p>
              {item.state !== 'granted' && (
                <div style={{ display: 'flex', gap: 6, marginTop: 'auto' }}>
                  {item.canPrompt && (
                    <button
                      type="button"
                      onClick={async () => {
                        await api?.requestMediaPermission(item.kind as 'camera' | 'microphone');
                        await refresh();
                      }}
                      style={{ padding: '4px 8px', borderRadius: 6, border: 'none', background: '#2563eb', color: '#fff', fontSize: 11, cursor: 'pointer' }}
                    >
                      Allow
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void api?.openPermissionSettings(item.kind)}
                    style={{ padding: '4px 8px', borderRadius: 6, border: '1px solid #d1d5db', background: '#fff', fontSize: 11, cursor: 'pointer' }}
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
