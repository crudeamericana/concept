import { useRef, useState, type PointerEvent } from 'react';
import { clampNormRect, type GuideRedaction, type GuideScreenshot, type NormRect } from '@yarn/shared';

interface GuideStepCanvasProps {
  guideDir: string;
  screenshot: GuideScreenshot;
  drawMode: 'none' | 'redact' | 'highlight';
  onAddRedaction: (rect: NormRect) => void;
  onToggleRedaction: (redactionId: string) => void;
  onRemoveRedaction: (redactionId: string) => void;
  onSetHighlight: (rect: NormRect | undefined) => void;
}

function toRectStyle(rect: NormRect) {
  return {
    left: `${rect.x * 100}%`,
    top: `${rect.y * 100}%`,
    width: `${rect.w * 100}%`,
    height: `${rect.h * 100}%`,
  };
}

export function GuideStepCanvas({
  guideDir,
  screenshot,
  drawMode,
  onAddRedaction,
  onToggleRedaction,
  onRemoveRedaction,
  onSetHighlight,
}: GuideStepCanvasProps) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
  const [draftRect, setDraftRect] = useState<NormRect | null>(null);

  const imgSrc = window.yarn ? window.yarn.toMediaUrl(`${guideDir}/${screenshot.localPath}`) : '';

  function getNormalizedPoint(evt: PointerEvent<HTMLDivElement>): { x: number; y: number } | null {
    const el = stageRef.current;
    if (!el) return null;
    const bounds = el.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return null;
    return {
      x: Math.max(0, Math.min(1, (evt.clientX - bounds.left) / bounds.width)),
      y: Math.max(0, Math.min(1, (evt.clientY - bounds.top) / bounds.height)),
    };
  }

  function handlePointerDown(evt: PointerEvent<HTMLDivElement>) {
    if (drawMode === 'none') return;
    const pt = getNormalizedPoint(evt);
    if (!pt) return;
    evt.currentTarget.setPointerCapture(evt.pointerId);
    setDragStart(pt);
    setDraftRect({ x: pt.x, y: pt.y, w: 0.01, h: 0.01 });
  }

  function handlePointerMove(evt: PointerEvent<HTMLDivElement>) {
    if (!dragStart || drawMode === 'none') return;
    const pt = getNormalizedPoint(evt);
    if (!pt) return;
    const rect = clampNormRect({
      x: Math.min(dragStart.x, pt.x),
      y: Math.min(dragStart.y, pt.y),
      w: Math.abs(pt.x - dragStart.x),
      h: Math.abs(pt.y - dragStart.y),
    });
    setDraftRect(rect);
  }

  function handlePointerUp() {
    if (!dragStart || !draftRect) {
      setDragStart(null);
      setDraftRect(null);
      return;
    }
    if (draftRect.w >= 0.02 && draftRect.h >= 0.02) {
      if (drawMode === 'redact') {
        onAddRedaction(draftRect);
      } else if (drawMode === 'highlight') {
        onSetHighlight(draftRect);
      }
    }
    setDragStart(null);
    setDraftRect(null);
  }

  return (
    <div style={{ marginTop: 12 }}>
      <div
        ref={stageRef}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerUp}
        style={{
          position: 'relative',
          width: '100%',
          overflow: 'hidden',
          borderRadius: 8,
          border: '1px solid var(--border)',
          background: 'var(--bg-subtle)',
          cursor: drawMode === 'none' ? 'default' : 'crosshair',
          userSelect: 'none',
          touchAction: 'none',
        }}
      >
        <img
          src={imgSrc}
          alt="Step screenshot"
          draggable={false}
          style={{ display: 'block', width: '100%', height: 'auto' }}
        />

        {screenshot.highlight && (
          <div
            aria-label="Target highlight"
            style={{
              position: 'absolute',
              ...toRectStyle(screenshot.highlight),
              border: '3px solid var(--accent-solid)',
              borderRadius: 6,
              boxShadow: '0 0 0 1px rgba(28, 28, 30, 0.25)',
              pointerEvents: 'none',
            }}
          />
        )}

        {screenshot.redactions.map((r: GuideRedaction) => (
          <div
            key={r.id}
            title={`${r.reason} (${r.source})${r.enabled ? ' — active' : ' — disabled'}`}
            style={{
              position: 'absolute',
              ...toRectStyle(r.rect),
              background: r.enabled ? 'rgba(28, 28, 30, 0.88)' : 'transparent',
              border: r.enabled ? '1px solid rgba(255, 255, 255, 0.35)' : '1.5px dashed var(--accent-solid)',
              borderRadius: 4,
              pointerEvents: 'none',
            }}
          />
        ))}

        {draftRect && (
          <div
            style={{
              position: 'absolute',
              ...toRectStyle(draftRect),
              border: drawMode === 'redact' ? '2px dashed var(--danger)' : '2px dashed var(--accent-solid)',
              background: drawMode === 'redact' ? 'rgba(198, 40, 40, 0.18)' : 'rgba(200, 138, 22, 0.16)',
              borderRadius: 4,
              pointerEvents: 'none',
            }}
          />
        )}
      </div>

      {screenshot.redactions.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
          {screenshot.redactions.map((r) => (
            <span
              key={r.id}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '2px 8px',
                borderRadius: 999,
                fontSize: 12,
                border: `1px solid ${r.enabled ? 'var(--accent-border)' : 'var(--border)'}`,
                background: r.enabled ? 'var(--accent-soft)' : 'var(--bg-subtle)',
                color: r.enabled ? 'var(--accent)' : 'var(--ink-muted)',
              }}
            >
              <button
                type="button"
                onClick={() => onToggleRedaction(r.id)}
                style={{
                  border: 'none',
                  background: 'transparent',
                  padding: 0,
                  color: 'inherit',
                  fontSize: 12,
                  cursor: 'pointer',
                }}
              >
                {r.enabled ? '●' : '○'} Blur: {r.reason}
              </button>
              <button
                type="button"
                aria-label={`Remove ${r.reason} redaction`}
                onClick={() => onRemoveRedaction(r.id)}
                style={{
                  border: 'none',
                  background: 'transparent',
                  padding: 0,
                  color: 'var(--ink-muted)',
                  fontSize: 12,
                  cursor: 'pointer',
                }}
              >
                ×
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
