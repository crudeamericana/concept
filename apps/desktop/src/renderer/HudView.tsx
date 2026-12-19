import { useEffect } from 'react';

export function HudView() {
  useEffect(() => {
    document.body.style.margin = '0';
    document.body.style.background = 'transparent';
    document.body.style.overflow = 'hidden';
  }, []);

  return (
    <div
      style={{
        width: '100vw',
        height: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 12,
        borderRadius: 999,
        background: 'rgba(17, 24, 39, 0.92)',
        color: '#fff',
        fontFamily: 'system-ui, sans-serif',
        fontSize: 13,
        boxSizing: 'border-box',
        border: '1px solid rgba(255, 255, 255, 0.16)',
        WebkitAppRegion: 'drag',
      } as React.CSSProperties}
    >
      <span
        style={{
          width: 10,
          height: 10,
          borderRadius: '50%',
          background: '#ef4444',
          display: 'inline-block',
        }}
      />
      <span>Recording (HUD isolated from capture)</span>
    </div>
  );
}
