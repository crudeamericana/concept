import { useEffect, useState } from 'react';
import type { CaptureRegion } from '@freeloom/shared';

interface Point {
  x: number;
  y: number;
}

export function RegionSelectorView() {
  const [start, setStart] = useState<Point | null>(null);
  const [current, setCurrent] = useState<Point | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    document.body.style.margin = '0';
    document.body.style.background = 'transparent';
    document.body.style.overflow = 'hidden';

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        void window.freeloom?.submitRegionSelection(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  const rect =
    start && current
      ? {
          left: Math.min(start.x, current.x),
          top: Math.min(start.y, current.y),
          width: Math.abs(current.x - start.x),
          height: Math.abs(current.y - start.y),
        }
      : null;

  function confirmSelection() {
    if (!rect || rect.width < 40 || rect.height < 40) return;
    const region: CaptureRegion = {
      x: Math.max(0, Math.min(1, rect.left / window.innerWidth)),
      y: Math.max(0, Math.min(1, rect.top / window.innerHeight)),
      width: Math.max(0.05, Math.min(1, rect.width / window.innerWidth)),
      height: Math.max(0.05, Math.min(1, rect.height / window.innerHeight)),
    };
    void window.freeloom?.submitRegionSelection(region);
  }

  return (
    <div
      onMouseDown={(e) => {
        if ((e.target as HTMLElement).dataset.regionAction) return;
        setStart({ x: e.clientX, y: e.clientY });
        setCurrent({ x: e.clientX, y: e.clientY });
        setDragging(true);
      }}
      onMouseMove={(e) => {
        if (!dragging) return;
        setCurrent({ x: e.clientX, y: e.clientY });
      }}
      onMouseUp={() => setDragging(false)}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(15, 23, 42, 0.35)',
        cursor: 'crosshair',
        userSelect: 'none',
        fontFamily: 'system-ui, sans-serif',
      }}
    >
      <div
        style={{
          position: 'fixed',
          top: 20,
          left: '50%',
          transform: 'translateX(-50%)',
          background: 'rgba(17, 24, 39, 0.92)',
          color: '#fff',
          padding: '8px 16px',
          borderRadius: 999,
          fontSize: 13,
          display: 'flex',
          gap: 12,
          alignItems: 'center',
        }}
      >
        <span>Drag to select capture region (Esc to cancel)</span>
        <button
          type="button"
          data-region-action="cancel"
          onClick={() => void window.freeloom?.submitRegionSelection(null)}
          style={{
            background: 'rgba(255,255,255,0.16)',
            color: '#fff',
            border: 'none',
            borderRadius: 6,
            padding: '4px 10px',
            cursor: 'pointer',
          }}
        >
          Cancel
        </button>
      </div>

      {rect && rect.width > 4 && rect.height > 4 && (
        <div
          style={{
            position: 'fixed',
            left: rect.left,
            top: rect.top,
            width: rect.width,
            height: rect.height,
            border: '2px solid #38bdf8',
            background: 'rgba(56, 189, 248, 0.12)',
            boxSizing: 'border-box',
          }}
        >
          <div
            style={{
              position: 'absolute',
              bottom: -40,
              left: 0,
              display: 'flex',
              gap: 8,
              alignItems: 'center',
              background: 'rgba(17, 24, 39, 0.95)',
              color: '#fff',
              padding: '5px 10px',
              borderRadius: 8,
              fontSize: 12,
              whiteSpace: 'nowrap',
            }}
          >
            <span>
              {Math.round(rect.width)} × {Math.round(rect.height)} px
            </span>
            {!dragging && rect.width >= 40 && rect.height >= 40 && (
              <button
                type="button"
                data-region-action="confirm"
                onClick={confirmSelection}
                style={{
                  background: '#2563eb',
                  color: '#fff',
                  border: 'none',
                  borderRadius: 6,
                  padding: '4px 10px',
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                Use Region
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
