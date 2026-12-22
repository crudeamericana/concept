import { useEffect, useState } from 'react';
import type { HudAction, RecorderHudState } from '@yarn/shared';

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function HudView() {
  const [hud, setHud] = useState<RecorderHudState>({
    phase: 'idle',
    elapsedMs: 0,
    countdownRemaining: 0,
    segmentCount: 0,
    muted: false,
  });

  useEffect(() => {
    document.body.style.margin = '0';
    document.body.style.background = 'transparent';
    document.body.style.overflow = 'hidden';

    void window.yarn?.getHudState().then(setHud);
    const unsub = window.yarn?.onHudStateChanged(setHud);
    return () => unsub?.();
  }, []);

  function trigger(action: HudAction) {
    void window.yarn?.sendHudAction(action);
  }

  const noDragStyle = { WebkitAppRegion: 'no-drag' } as React.CSSProperties;
  const isLive = hud.phase === 'recording' || hud.phase === 'paused';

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
        background: 'rgba(28, 28, 30, 0.95)',
        color: '#F4F3EF',
        fontFamily: 'var(--font-sans)',
        fontSize: 13,
        boxSizing: 'border-box',
        border: '1px solid rgba(255, 255, 255, 0.14)',
        WebkitAppRegion: 'drag',
      } as React.CSSProperties}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 108 }}>
        <span
          style={{
            width: 10,
            height: 10,
            borderRadius: '50%',
            flexShrink: 0,
            background:
              hud.phase === 'paused'
                ? '#E0A422'
                : hud.phase === 'countdown'
                  ? '#F0BA49'
                  : '#EF4444',
            display: 'inline-block',
          }}
        />
        <strong style={{ fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }}>
          {hud.phase === 'countdown'
            ? `Starting in ${hud.countdownRemaining}…`
            : hud.phase === 'paused'
              ? `Paused ${formatElapsed(hud.elapsedMs)}`
              : formatElapsed(hud.elapsedMs)}
        </strong>
      </div>

      <div style={{ display: 'flex', alignItems: 'center', gap: 6, ...noDragStyle }}>
        {isLive && (
          <button
            type="button"
            onClick={() => trigger('toggle-mute')}
            title={hud.muted ? 'Unmute mic' : 'Mute mic'}
            style={{
              background: hud.muted ? '#C62828' : 'rgba(255,255,255,0.12)',
              color: '#FFFFFF',
              border: 'none',
              borderRadius: 6,
              padding: '5px 8px',
              fontSize: 12,
              cursor: 'pointer',
            }}
          >
            {hud.muted ? 'Muted' : 'Mic'}
          </button>
        )}

        {hud.phase === 'recording' ? (
          <button
            type="button"
            onClick={() => trigger('pause')}
            style={{
              background: 'rgba(255,255,255,0.14)',
              color: '#FFFFFF',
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
              background: '#E0A422',
              color: '#1C1C1E',
              border: 'none',
              borderRadius: 6,
              padding: '5px 10px',
              fontWeight: 600,
              fontSize: 12,
              cursor: 'pointer',
            }}
          >
            Resume
          </button>
        ) : null}

        {isLive && (
          <>
            <button
              type="button"
              onClick={() => trigger('restart')}
              style={{
                background: 'rgba(255,255,255,0.12)',
                color: '#FFFFFF',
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
                background: '#C62828',
                color: '#FFFFFF',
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
          </>
        )}

        <button
          type="button"
          onClick={() => trigger('cancel')}
          aria-label={hud.phase === 'countdown' ? 'Cancel countdown' : 'Discard recording'}
          title={hud.phase === 'countdown' ? 'Cancel countdown' : 'Discard recording'}
          style={{
            background: hud.phase === 'countdown' ? 'rgba(255,255,255,0.14)' : 'transparent',
            color: hud.phase === 'countdown' ? '#FFFFFF' : '#B8B8BE',
            border: 'none',
            borderRadius: 6,
            padding: hud.phase === 'countdown' ? '5px 10px' : '5px 6px',
            fontSize: 12,
            cursor: 'pointer',
          }}
        >
          {hud.phase === 'countdown' ? 'Cancel' : '✕'}
        </button>
      </div>
    </div>
  );
}
