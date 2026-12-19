import { useEffect, useState } from 'react';
import type { HudAction, RecorderHudState } from '@freeloom/shared';

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function HudView() {
  const [hud, setHud] = useState<RecorderHudState>({
    phase: 'recording',
    elapsedMs: 0,
    countdownRemaining: 0,
    segmentCount: 1,
    muted: false,
  });

  useEffect(() => {
    document.body.style.margin = '0';
    document.body.style.background = 'transparent';
    document.body.style.overflow = 'hidden';

    void window.freeloom?.getHudState().then(setHud);
    const unsub = window.freeloom?.onHudStateChanged(setHud);
    return () => unsub?.();
  }, []);

  function trigger(action: HudAction) {
    void window.freeloom?.sendHudAction(action);
  }

  const noDragStyle = { WebkitAppRegion: 'no-drag' } as React.CSSProperties;

  return (
    <div
      style={{
        width: '100vw',
        height: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        padding: '0 14px',
        gap: 8,
        borderRadius: 999,
        background: 'rgba(17, 24, 39, 0.94)',
        color: '#fff',
        fontFamily: 'system-ui, sans-serif',
        fontSize: 13,
        boxSizing: 'border-box',
        border: '1px solid rgba(255, 255, 255, 0.16)',
        WebkitAppRegion: 'drag',
      } as React.CSSProperties}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 92 }}>
        <span
          style={{
            width: 10,
            height: 10,
            borderRadius: '50%',
            background:
              hud.phase === 'paused'
                ? '#f59e0b'
                : hud.phase === 'countdown'
                  ? '#38bdf8'
                  : '#ef4444',
            display: 'inline-block',
          }}
        />
        <strong style={{ fontVariantNumeric: 'tabular-nums' }}>
          {hud.phase === 'countdown'
            ? `Starting in ${hud.countdownRemaining}…`
            : hud.phase === 'paused'
              ? `Paused ${formatElapsed(hud.elapsedMs)}`
              : formatElapsed(hud.elapsedMs)}
        </strong>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, ...noDragStyle }}>
        <button
          type="button"
          onClick={() => trigger('toggle-mute')}
          title={hud.muted ? 'Unmute mic' : 'Mute mic'}
          style={{
            background: hud.muted ? '#b91c1c' : 'rgba(255,255,255,0.12)',
            color: '#fff',
            border: 'none',
            borderRadius: 6,
            padding: '5px 8px',
            fontSize: 12,
            cursor: 'pointer',
          }}
        >
          {hud.muted ? 'Muted' : 'Mic'}
        </button>

        {hud.phase === 'recording' ? (
          <button
            type="button"
            onClick={() => trigger('pause')}
            style={{
              background: 'rgba(255,255,255,0.14)',
              color: '#fff',
              border: 'none',
              borderRadius: 6,
              padding: '5px 10px',
              fontSize: 12,
              cursor: 'pointer',
            }}
          >
            Pause
          </button>
        ) : hud.phase === 'paused' ? (
          <button
            type="button"
            onClick={() => trigger('resume')}
            style={{
              background: '#2563eb',
              color: '#fff',
              border: 'none',
              borderRadius: 6,
              padding: '5px 10px',
              fontSize: 12,
              cursor: 'pointer',
            }}
          >
            Resume
          </button>
        ) : null}

        <button
          type="button"
          onClick={() => trigger('restart')}
          style={{
            background: 'rgba(255,255,255,0.12)',
            color: '#fff',
            border: 'none',
            borderRadius: 6,
            padding: '5px 8px',
            fontSize: 12,
            cursor: 'pointer',
          }}
        >
          Restart
        </button>

        <button
          type="button"
          onClick={() => trigger('stop')}
          style={{
            background: '#dc2626',
            color: '#fff',
            border: 'none',
            borderRadius: 6,
            padding: '5px 12px',
            fontWeight: 600,
            fontSize: 12,
            cursor: 'pointer',
          }}
        >
          Stop
        </button>

        <button
          type="button"
          onClick={() => trigger('cancel')}
          title="Discard recording"
          style={{
            background: 'transparent',
            color: '#9ca3af',
            border: 'none',
            padding: '5px 6px',
            fontSize: 12,
            cursor: 'pointer',
          }}
        >
          ✕
        </button>
      </div>
    </div>
  );
}
