import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  countEnabledRedactions,
  type GuideDocument,
  type GuideExportFormat,
  type GuideStep,
  type GuideStepKind,
  type NormRect,
} from '@yarn/shared';
import { GuideStepCanvas } from './GuideStepCanvas.js';

interface GuideEditorViewProps {
  initialGuide: GuideDocument;
  guideDir: string;
  onBack: () => void;
  onSaved?: (doc: GuideDocument) => void;
}

function makeClientStepId(): string {
  return `step_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

export function GuideEditorView({
  initialGuide,
  guideDir,
  onBack,
  onSaved,
}: GuideEditorViewProps) {
  const api = window.yarn!.guides;
  const [doc, setDoc] = useState<GuideDocument>(initialGuide);
  const [past, setPast] = useState<GuideDocument[]>([]);
  const [future, setFuture] = useState<GuideDocument[]>([]);
  const [saveStatus, setSaveStatus] = useState<'saved' | 'saving' | 'error'>('saved');
  const [exportStatus, setExportStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [drawModeByStep, setDrawModeByStep] = useState<Record<string, 'none' | 'redact' | 'highlight'>>({});
  const [showPossibleExtra, setShowPossibleExtra] = useState(false);

  const isFirstRender = useRef(true);

  const applyChange = useCallback((updater: (prev: GuideDocument) => GuideDocument) => {
    setDoc((prev) => {
      const next = updater(prev);
      setPast((p) => [...p.slice(-39), prev]);
      setFuture([]);
      return next;
    });
  }, []);

  const undo = useCallback(() => {
    setPast((prevPast) => {
      const previous = prevPast[prevPast.length - 1];
      if (!previous) return prevPast;
      setFuture((f) => [doc, ...f.slice(0, 39)]);
      setDoc(previous);
      return prevPast.slice(0, -1);
    });
  }, [doc]);

  const redo = useCallback(() => {
    setFuture((prevFuture) => {
      const next = prevFuture[0];
      if (!next) return prevFuture;
      setPast((p) => [...p.slice(-39), doc]);
      setDoc(next);
      return prevFuture.slice(1);
    });
  }, [doc]);

  // Keyboard undo/redo
  useEffect(() => {
    function onKeyDown(evt: KeyboardEvent) {
      const mod = evt.metaKey || evt.ctrlKey;
      if (!mod || evt.key.toLowerCase() !== 'z') return;
      const target = evt.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      evt.preventDefault();
      if (evt.shiftKey) {
        redo();
      } else {
        undo();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [redo, undo]);

  // Debounced autosave
  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      return;
    }
    setSaveStatus('saving');
    const timer = window.setTimeout(() => {
      void api
        .save(doc)
        .then(() => {
          setSaveStatus('saved');
          onSaved?.(doc);
        })
        .catch((err) => {
          setSaveStatus('error');
          setError(err instanceof Error ? err.message : 'Autosave failed.');
        });
    }, 350);
    return () => window.clearTimeout(timer);
  }, [api, doc, onSaved]);

  const visibleSteps = useMemo(
    () => doc.steps.filter((s) => !s.hiddenAsLowConfidence),
    [doc.steps]
  );
  const lowConfSteps = useMemo(
    () => doc.steps.filter((s) => s.hiddenAsLowConfidence),
    [doc.steps]
  );
  const redactionCount = useMemo(() => countEnabledRedactions(doc), [doc]);

  function updateStep(stepId: string, updater: (step: GuideStep) => GuideStep) {
    applyChange((prev) => ({
      ...prev,
      steps: prev.steps.map((s) => (s.id === stepId ? updater(s) : s)),
    }));
  }

  function moveStep(stepId: string, direction: -1 | 1) {
    applyChange((prev) => {
      const idx = prev.steps.findIndex((s) => s.id === stepId);
      if (idx === -1) return prev;
      const targetIdx = idx + direction;
      if (targetIdx < 0 || targetIdx >= prev.steps.length) return prev;
      const nextSteps = [...prev.steps];
      const moved = nextSteps.splice(idx, 1)[0];
      if (!moved) return prev;
      nextSteps.splice(targetIdx, 0, moved);
      return { ...prev, steps: nextSteps };
    });
  }

  function duplicateStep(stepId: string) {
    applyChange((prev) => {
      const idx = prev.steps.findIndex((s) => s.id === stepId);
      const original = prev.steps[idx];
      if (idx === -1 || !original) return prev;
      const copy: GuideStep = {
        ...original,
        id: makeClientStepId(),
      };
      const nextSteps = [...prev.steps];
      nextSteps.splice(idx + 1, 0, copy);
      return { ...prev, steps: nextSteps };
    });
  }

  function deleteStep(stepId: string) {
    applyChange((prev) => ({
      ...prev,
      steps: prev.steps.filter((s) => s.id !== stepId),
    }));
  }

  function addStep(kind: GuideStepKind) {
    const defaultText =
      kind === 'heading'
        ? 'New section'
        : kind === 'note'
          ? 'Helpful tip for readers.'
          : kind === 'checkpoint'
            ? 'You should now see the updated screen.'
            : 'Describe this step.';

    const step: GuideStep = {
      id: makeClientStepId(),
      kind,
      instruction: defaultText,
      evidence: {
        timestampMs: Date.now() - doc.createdAt,
        nearbyText: [],
        templateInstruction: defaultText,
      },
    };
    applyChange((prev) => ({ ...prev, steps: [...prev.steps, step] }));
  }

  function addManualRedaction(stepId: string, rect: NormRect) {
    updateStep(stepId, (s) => {
      if (!s.screenshot) return s;
      return {
        ...s,
        screenshot: {
          ...s.screenshot,
          redactions: [
            ...s.screenshot.redactions,
            {
              id: `red_${Date.now().toString(36)}`,
              rect,
              reason: 'manual',
              source: 'manual',
              enabled: true,
            },
          ],
        },
      };
    });
    setDrawModeByStep((prev) => ({ ...prev, [stepId]: 'none' }));
  }

  async function handleExport(format: GuideExportFormat) {
    setError(null);
    setExportStatus(`Exporting ${format.toUpperCase()}…`);
    try {
      await api.save(doc);
      const res = await api.export(doc.id, format);
      setExportStatus(
        `Saved ${format.toUpperCase()} (${Math.max(1, Math.round(res.sizeBytes / 1024))} KB` +
          (res.redactionsApplied > 0 ? `, ${res.redactionsApplied} redaction${res.redactionsApplied === 1 ? '' : 's'} baked` : '') +
          `).`
      );
    } catch (err) {
      setExportStatus(null);
      setError(err instanceof Error ? err.message : `Failed to export ${format.toUpperCase()}.`);
    }
  }

  let visibleStepNum = 0;

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
      <section className="yarn-card" style={{ padding: 18 }}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            flexWrap: 'wrap',
            marginBottom: 14,
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="yarn-btn" onClick={onBack}>
              ← Guides
            </button>
            <button type="button" className="yarn-btn" disabled={past.length === 0} onClick={undo}>
              Undo
            </button>
            <button type="button" className="yarn-btn" disabled={future.length === 0} onClick={redo}>
              Redo
            </button>
            <span style={{ fontSize: 12, color: 'var(--ink-muted)' }}>
              {saveStatus === 'saving'
                ? 'Saving…'
                : saveStatus === 'error'
                  ? 'Save error'
                  : 'Saved locally'}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            {redactionCount > 0 && (
              <span
                style={{
                  padding: '3px 9px',
                  borderRadius: 999,
                  fontSize: 12,
                  background: 'var(--accent-soft)',
                  border: '1px solid var(--accent-border)',
                  color: 'var(--accent)',
                  fontWeight: 600,
                }}
              >
                Privacy: {redactionCount} blur{redactionCount === 1 ? '' : 's'}
              </span>
            )}
            <button
              type="button"
              className="yarn-btn"
              onClick={() => void handleExport('markdown')}
            >
              Export MD
            </button>
            <button
              type="button"
              className="yarn-btn"
              onClick={() => void handleExport('html')}
            >
              Export HTML
            </button>
            <button
              type="button"
              className="yarn-btn yarn-btn-primary"
              onClick={() => void handleExport('pdf')}
            >
              Export PDF
            </button>
            <button
              type="button"
              className="yarn-btn"
              onClick={() => void api.reveal(doc.id)}
            >
              Reveal
            </button>
          </div>
        </div>

        <input
          type="text"
          aria-label="Guide title"
          value={doc.title}
          onChange={(e) => applyChange((prev) => ({ ...prev, title: e.target.value }))}
          placeholder="Guide title"
          style={{
            width: '100%',
            fontSize: 22,
            fontWeight: 700,
            letterSpacing: '-0.02em',
            padding: '6px 8px',
            borderRadius: 7,
            border: '1px solid transparent',
            background: 'transparent',
            color: 'var(--ink)',
          }}
        />
        <input
          type="text"
          aria-label="Guide summary"
          value={doc.summary}
          onChange={(e) => applyChange((prev) => ({ ...prev, summary: e.target.value }))}
          placeholder="Add a one-line summary for readers…"
          style={{
            width: '100%',
            fontSize: 14,
            marginTop: 4,
            padding: '4px 8px',
            borderRadius: 7,
            border: '1px solid transparent',
            background: 'transparent',
            color: 'var(--ink-secondary)',
          }}
        />

        {exportStatus && (
          <div
            role="status"
            style={{
              marginTop: 10,
              padding: '8px 12px',
              borderRadius: 8,
              background: 'var(--success-soft)',
              border: '1px solid var(--success-border)',
              color: 'var(--success)',
              fontSize: 13,
            }}
          >
            {exportStatus}
          </div>
        )}
        {error && (
          <div
            role="alert"
            style={{
              marginTop: 10,
              padding: '8px 12px',
              borderRadius: 8,
              background: 'var(--danger-soft)',
              border: '1px solid var(--danger-border)',
              color: 'var(--danger)',
              fontSize: 13,
            }}
          >
            {error}
          </div>
        )}
      </section>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {visibleSteps.map((step, idx) => {
          const isHeading = step.kind === 'heading';
          if (!isHeading) visibleStepNum += 1;
          const displayNum = visibleStepNum;
          const drawMode = drawModeByStep[step.id] ?? 'none';

          return (
            <article
              key={step.id}
              className="yarn-card"
              style={{
                padding: 16,
                borderLeft: step.kind === 'checkpoint' ? '3px solid var(--success)' : undefined,
              }}
            >
              <div style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
                {!isHeading && (
                  <span
                    style={{
                      flex: '0 0 28px',
                      height: 28,
                      borderRadius: '50%',
                      background: 'var(--accent-soft)',
                      border: '1px solid var(--accent-border)',
                      color: 'var(--accent)',
                      fontWeight: 700,
                      fontSize: 13,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                    }}
                  >
                    {displayNum}
                  </span>
                )}

                <div style={{ flex: 1, minWidth: 0 }}>
                  <textarea
                    aria-label={isHeading ? 'Section heading' : `Step ${displayNum} instruction`}
                    rows={1}
                    value={step.instruction}
                    onChange={(e) =>
                      updateStep(step.id, (s) => ({ ...s, instruction: e.target.value }))
                    }
                    style={{
                      width: '100%',
                      resize: 'vertical',
                      fontSize: isHeading ? 18 : 15,
                      fontWeight: isHeading ? 700 : 500,
                      padding: '6px 8px',
                      borderRadius: 7,
                      border: '1px solid var(--border)',
                      background: 'var(--bg-surface)',
                      color: 'var(--ink)',
                      fontFamily: 'inherit',
                    }}
                  />

                  <div style={{ display: 'flex', gap: 6, marginTop: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                    {step.screenshot && (
                      <>
                        <button
                          type="button"
                          className={drawMode === 'redact' ? 'yarn-btn yarn-btn-primary' : 'yarn-btn'}
                          onClick={() =>
                            setDrawModeByStep((prev) => ({
                              ...prev,
                              [step.id]: drawMode === 'redact' ? 'none' : 'redact',
                            }))
                          }
                        >
                          {drawMode === 'redact' ? 'Drag to blur…' : 'Blur region'}
                        </button>
                        <button
                          type="button"
                          className={drawMode === 'highlight' ? 'yarn-btn yarn-btn-primary' : 'yarn-btn'}
                          onClick={() =>
                            setDrawModeByStep((prev) => ({
                              ...prev,
                              [step.id]: drawMode === 'highlight' ? 'none' : 'highlight',
                            }))
                          }
                        >
                          {drawMode === 'highlight' ? 'Drag highlight…' : 'Highlight'}
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      className="yarn-btn"
                      onClick={() => moveStep(step.id, -1)}
                      disabled={idx === 0}
                      aria-label="Move step up"
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="yarn-btn"
                      onClick={() => moveStep(step.id, 1)}
                      disabled={idx === visibleSteps.length - 1}
                      aria-label="Move step down"
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="yarn-btn"
                      onClick={() => duplicateStep(step.id)}
                    >
                      Duplicate
                    </button>
                    <button
                      type="button"
                      className="yarn-btn"
                      onClick={() => updateStep(step.id, (s) => ({ ...s, optional: !s.optional }))}
                    >
                      {step.optional ? 'Mark required' : 'Mark optional'}
                    </button>
                    <button
                      type="button"
                      className="yarn-btn yarn-btn-danger"
                      onClick={() => deleteStep(step.id)}
                    >
                      Delete
                    </button>
                  </div>

                  {step.screenshot && (
                    <GuideStepCanvas
                      guideDir={guideDir}
                      screenshot={step.screenshot}
                      drawMode={drawMode}
                      onAddRedaction={(rect) => addManualRedaction(step.id, rect)}
                      onToggleRedaction={(redactionId) =>
                        updateStep(step.id, (s) =>
                          s.screenshot
                            ? {
                                ...s,
                                screenshot: {
                                  ...s.screenshot,
                                  redactions: s.screenshot.redactions.map((r) =>
                                    r.id === redactionId ? { ...r, enabled: !r.enabled } : r
                                  ),
                                },
                              }
                            : s
                        )
                      }
                      onRemoveRedaction={(redactionId) =>
                        updateStep(step.id, (s) =>
                          s.screenshot
                            ? {
                                ...s,
                                screenshot: {
                                  ...s.screenshot,
                                  redactions: s.screenshot.redactions.filter(
                                    (r) => r.id !== redactionId
                                  ),
                                },
                              }
                            : s
                        )
                      }
                      onSetHighlight={(rect) => {
                        updateStep(step.id, (s) =>
                          s.screenshot
                            ? { ...s, screenshot: { ...s.screenshot, highlight: rect } }
                            : s
                        );
                        setDrawModeByStep((prev) => ({ ...prev, [step.id]: 'none' }));
                      }}
                    />
                  )}

                  {!isHeading && (
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 10 }}>
                      <input
                        type="text"
                        aria-label={`Step ${displayNum} note`}
                        placeholder="Optional note or warning…"
                        value={step.note ?? ''}
                        onChange={(e) =>
                          updateStep(step.id, (s) => ({
                            ...s,
                            note: e.target.value || undefined,
                          }))
                        }
                        style={{
                          padding: '6px 8px',
                          borderRadius: 6,
                          border: '1px solid var(--border)',
                          background: 'var(--bg-subtle)',
                          color: 'var(--ink)',
                          fontSize: 13,
                        }}
                      />
                      <input
                        type="text"
                        aria-label={`Step ${displayNum} expected result`}
                        placeholder="Expected result: You should now see…"
                        value={step.expectedResult ?? ''}
                        onChange={(e) =>
                          updateStep(step.id, (s) => ({
                            ...s,
                            expectedResult: e.target.value || undefined,
                          }))
                        }
                        style={{
                          padding: '6px 8px',
                          borderRadius: 6,
                          border: '1px solid var(--border)',
                          background: 'var(--bg-subtle)',
                          color: 'var(--ink)',
                          fontSize: 13,
                        }}
                      />
                    </div>
                  )}
                </div>
              </div>
            </article>
          );
        })}
      </div>

      <section className="yarn-card" style={{ padding: 14, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <button type="button" className="yarn-btn" onClick={() => addStep('manual')}>
          + Step
        </button>
        <button type="button" className="yarn-btn" onClick={() => addStep('heading')}>
          + Section heading
        </button>
        <button type="button" className="yarn-btn" onClick={() => addStep('note')}>
          + Note
        </button>
        <button type="button" className="yarn-btn" onClick={() => addStep('checkpoint')}>
          + Checkpoint
        </button>
      </section>

      {lowConfSteps.length > 0 && (
        <section className="yarn-card" style={{ padding: 14 }}>
          <button
            type="button"
            className="yarn-btn"
            onClick={() => setShowPossibleExtra((v) => !v)}
          >
            {showPossibleExtra ? 'Hide' : 'Show'} possible extra steps ({lowConfSteps.length})
          </button>
          {showPossibleExtra && (
            <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
              {lowConfSteps.map((s) => (
                <div
                  key={s.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    padding: '8px 10px',
                    borderRadius: 8,
                    background: 'var(--bg-subtle)',
                    fontSize: 13,
                  }}
                >
                  <span>{s.instruction}</span>
                  <div style={{ display: 'flex', gap: 6 }}>
                    <button
                      type="button"
                      className="yarn-btn"
                      onClick={() =>
                        updateStep(s.id, (prev) => ({ ...prev, hiddenAsLowConfidence: false }))
                      }
                    >
                      Include
                    </button>
                    <button
                      type="button"
                      className="yarn-btn yarn-btn-danger"
                      onClick={() => deleteStep(s.id)}
                    >
                      Discard
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
