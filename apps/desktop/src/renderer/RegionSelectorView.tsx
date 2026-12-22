import { useCallback, useEffect, useState } from 'react';
import type { CaptureRegion } from '@yarn/shared';

interface Point {
  x: number;
  y: number;
}

export function RegionSelectorView() {
  const [start, setStart] = useState<Point | null>(null);
  const [current, setCurrent] = useState<Point | null>(null);
  const [dragging, setDragging] = useState(false);

  const rect =
    start && current
      ? {
          left: Math.min(start.x, current.x),
          top: Math.min(start.y, current.y),
          width: Math.abs(current.x - start.x),
          height: Math.abs(current.y - start.y),
        }
      : null;

  const confirmSelection = useCallback(() => {
    if (!rect || rect.width < 40 || rect.height < 40) return;
    const region: CaptureRegion = {
      x: Math.max(0, Math.min(1, rect.left / window.innerWidth)),
      y: Math.max(0, Math.min(1, rect.top / window.innerHeight)),
      width: Math.max(0.05, Math.min(1, rect.width / window.innerWidth)),
      height: Math.max(0.05, Math.min(1, rect.height / window.innerHeight)),
    };
    void window.yarn?.submitRegionSelection(region);
  }, [rect]);

  useEffect(() => {
    document.body.style.margin = '0';
    document.body.style.background = 'transparent';
    document.body.style.overflow = 'hidden';

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        void window.yarn?.submitRegionSelection(null);
      } else if (e.key === 'Enter' && !dragging) {
        confirmSelection();
      }
    };
    const onMouseUp = () => setDragging(false);

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mouseup', onMouseUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mouseup', onMouseUp);
    };
  }, [confirmSelection, dragging]);

  const placeBarInside = rect ? rect.top + rect.height > window.innerHeight - 56 : false;

  return (
    <div
      onMouseDown={(e) => {
        if ((e.target as HTMLElement).closest('[data-region-ui]')) return;
        setStart({ x: e.clientX, y: e.clientY });
        setCurrent({ x: e.clientX, y: e.clientY });
        setDragging(true);
      }}
      onMouseMove={(e) => {
        if (!dragging) return;
        setCurrent({ x: e.clientX, y: e.clientY });
      }}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(28, 28, 30, 0.36)',
        cursor: 'crosshair',
        userSelect: 'none',
        fontFamily: 'var(--font-sans)',
      }}
    >
      <div
        data-region-ui="toolbar"
        style={{
          position: 'fixed',
          top: 20,
          left: '50%',
          transform: 'translateX(-50%)',
          background: 'rgba(28, 28, 30, 0.94)',
          color: '#F4F3EF',
          padding: '8px 16px',
          borderRadius: 999,
          fontSize: 13,
          display: 'flex',
          gap: 12,
          alignItems: 'center',
          border: '1px solid rgba(255,255,255,0.14)',
        }}
      >
        <span>Drag to select capture region (Enter to confirm, Esc to cancel)</span>
        <button
          type="button"
          data-region-ui="cancel"
          onClick={() => void window.yarn?.submitRegionSelection(null)}
          style={{
            background: 'rgba(255,255,255,0.16)',
            color: '#FFFFFF',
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
            border: '2px solid #E0A422',
            background: 'rgba(224, 164, 34, 0.14)',
            boxSizing: 'border-box',
          }}
        >
          <div
            data-region-ui="confirm-bar"
            style={{
              position: 'absolute',
              bottom: placeBarInside ? 8 : -44,
              left: placeBarInside ? 8 : 0,
              display: 'flex',
              gap: 8,
              alignItems: 'center',
              background: 'rgba(28, 28, 30, 0.96)',
              color: '#F4F3EF',
              padding: '5px 10px',
              borderRadius: 8,
              fontSize: 12,
              whiteSpace: 'nowrap',
              border: '1px solid rgba(255,255,255,0.14)',
            }}
          >
            <span>
              {Math.round(rect.width)} × {Math.round(rect.height)} px
            </span>
            {!dragging && rect.width >= 40 && rect.height >= 40 && (
              <button
                type="button"
                data-region-ui="confirm"
                onClick={confirmSelection}
                style={{
                  background: '#E0A422',
                  color: '#1C1C1E',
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
